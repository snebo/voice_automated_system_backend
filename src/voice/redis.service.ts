import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly kvClient: Redis;
  private readonly pubClient: Redis;
  private readonly subClient: Redis;

  constructor(private readonly configService: ConfigService) {
    // Check if REDIS_URL is provided (for production environments)
    const redisUrl = this.configService.get<string>('REDIS_URL');
    
    let redisConfig: any;
    
    if (redisUrl) {
      // Parse Redis URL for Redis Cloud compatibility
      try {
        const url = new URL(redisUrl);
        const isSecure = url.protocol === 'rediss:';
        
        redisConfig = {
          host: url.hostname,
          port: parseInt(url.port) || 6379,
          username: url.username || 'default',  // Redis Cloud requires username
          password: url.password,
          // Enable TLS for Redis Cloud (rediss:// or when using standard Redis Cloud port)
          ...(isSecure || url.port === '19232' ? {
            tls: {
              rejectUnauthorized: false  // Redis Cloud uses self-signed certificates
            }
          } : {}),
          retryStrategy: (times: number) => {
            const delay = Math.min(times * 50, 2000);
            return delay;
          },
        };
        this.logger.log(`Connecting to Redis at ${url.hostname}:${url.port} with username: ${url.username || 'default'}${isSecure || url.port === '19232' ? ' (TLS enabled)' : ''}`);
      } catch (error) {
        this.logger.error('Failed to parse REDIS_URL:', error);
        throw error;
      }
    } else {
      // Fall back to individual config (for local development)
      redisConfig = {
        host: this.configService.get<string>('REDIS_HOST', 'localhost'),
        port: this.configService.get<number>('REDIS_PORT', 6379),
        password: this.configService.get<string>('REDIS_PASSWORD'),
        retryStrategy: (times: number) => {
          const delay = Math.min(times * 50, 2000);
          return delay;
        },
      };
    }

    this.kvClient = new Redis(redisConfig);
    this.pubClient = new Redis(redisConfig);
    this.subClient = new Redis(redisConfig);

    // Set up error handlers
    this.kvClient.on('error', (err) =>
      this.logger.error('KV Redis error:', err),
    );
    this.pubClient.on('error', (err) =>
      this.logger.error('Pub Redis error:', err),
    );
    this.subClient.on('error', (err) =>
      this.logger.error('Sub Redis error:', err),
    );

    this.logger.log('Redis service initialized');
  }

  async onModuleDestroy() {
    await Promise.all([
      this.kvClient.quit(),
      this.pubClient.quit(),
      this.subClient.quit(),
    ]);
  }

  // Key-Value operations
  async set(key: string, value: string, expirySeconds?: number): Promise<void> {
    if (expirySeconds) {
      await this.kvClient.set(key, value, 'EX', expirySeconds);
    } else {
      await this.kvClient.set(key, value);
    }
  }

  async get(key: string): Promise<string | null> {
    return this.kvClient.get(key);
  }

  async del(key: string | string[]): Promise<number> {
    const keys = Array.isArray(key) ? key : [key];
    if (keys.length === 0) return 0;
    return this.kvClient.del(...keys);
  }

  async exists(key: string): Promise<boolean> {
    const result = await this.kvClient.exists(key);
    return result === 1;
  }

  // List operations for TTS queue
  async lpush(key: string, ...values: string[]): Promise<number> {
    return this.kvClient.lpush(key, ...values);
  }

  async rpush(key: string, ...values: string[]): Promise<number> {
    return this.kvClient.rpush(key, ...values);
  }

  async lpop(key: string): Promise<string | null> {
    return this.kvClient.lpop(key);
  }

  async rpop(key: string): Promise<string | null> {
    return this.kvClient.rpop(key);
  }

  async llen(key: string): Promise<number> {
    return this.kvClient.llen(key);
  }

  async ltrim(key: string, start: number, stop: number): Promise<void> {
    await this.kvClient.ltrim(key, start, stop);
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    return this.kvClient.lrange(key, start, stop);
  }

  // Pub/Sub operations
  async publish(channel: string, message: string): Promise<number> {
    return this.pubClient.publish(channel, message);
  }

  async subscribe(
    channel: string | string[],
    callback: (channel: string, message: string) => void,
  ): Promise<void> {
    const channels = Array.isArray(channel) ? channel : [channel];

    await this.subClient.subscribe(...channels);

    this.subClient.on('message', (ch, msg) => {
      if (channels.includes(ch)) {
        callback(ch, msg);
      }
    });
  }

  async unsubscribe(channel?: string | string[]): Promise<void> {
    if (channel) {
      const channels = Array.isArray(channel) ? channel : [channel];
      await this.subClient.unsubscribe(...channels);
    } else {
      await this.subClient.unsubscribe();
    }
  }

  // Blocking pop with timeout (useful for TTS queue)
  async blpop(key: string, timeout: number): Promise<[string, string] | null> {
    const result = await this.kvClient.blpop(key, timeout);
    return result;
  }

  // Set with expiry
  async setex(key: string, seconds: number, value: string): Promise<void> {
    await this.kvClient.setex(key, seconds, value);
  }

  // Increment counter
  async incr(key: string): Promise<number> {
    return this.kvClient.incr(key);
  }

  // Set expiry on existing key
  async expire(key: string, seconds: number): Promise<boolean> {
    const result = await this.kvClient.expire(key, seconds);
    return result === 1;
  }

  // JSON helpers
  async setJson(
    key: string,
    value: any,
    expirySeconds?: number,
  ): Promise<void> {
    await this.set(key, JSON.stringify(value), expirySeconds);
  }

  async getJson<T = any>(key: string): Promise<T | null> {
    const value = await this.get(key);
    if (!value) return null;
    try {
      return JSON.parse(value) as T;
    } catch (error) {
      this.logger.error(`Failed to parse JSON for key ${key}:`, error);
      return null;
    }
  }
}
