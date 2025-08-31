import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis, { Redis as RedisClient, RedisOptions } from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly kvClient: RedisClient;
  private readonly pubClient: RedisClient;
  private readonly subClient: RedisClient;

  constructor(private readonly configService: ConfigService) {
    const redisUrl = this.configService.get<string>('REDIS_URL');

    let redisConfig: RedisOptions;

    if (redisUrl) {
      const url = new URL(redisUrl);
      const isTLS = url.protocol === 'rediss:';

      // Build options from the URL
      redisConfig = {
        host: url.hostname,
        port: url.port ? parseInt(url.port, 10) : 6379,
        username: url.username || undefined, // Redis Cloud uses "default"
        password: url.password || undefined,
        // Enable TLS only for rediss://
        ...(isTLS
          ? {
              tls: {
                // Ensure SNI matches when providers front with a proxy
                servername: url.hostname,
              },
            }
          : {}),
        retryStrategy: (times) => Math.min(times * 50, 2000),
      };

      this.logger.log(
        `Connecting to Redis ${isTLS ? '(TLS)' : '(plain)'} at ${redisConfig.host}:${redisConfig.port}` +
          (redisConfig.username ? ` as ${redisConfig.username}` : ''),
      );
    } else {
      // Local/dev fallback via discrete vars
      const host = this.configService.get<string>('REDIS_HOST', 'localhost');
      const port = this.configService.get<number>('REDIS_PORT', 6379);
      const password =
        this.configService.get<string>('REDIS_PASSWORD') || undefined;

      redisConfig = {
        host,
        port,
        password,
        retryStrategy: (times) => Math.min(times * 50, 2000),
      };

      this.logger.log(`Connecting to local/dev Redis at ${host}:${port}`);
    }

    // Base connection + duplicates for pub/sub
    const base = new Redis(redisConfig);
    this.kvClient = base;
    this.pubClient = base.duplicate();
    this.subClient = base.duplicate();

    // Error handlers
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

  // --- Key-Value operations ---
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
    if (!keys.length) return 0;
    return this.kvClient.del(...keys);
  }

  async exists(key: string): Promise<boolean> {
    return (await this.kvClient.exists(key)) === 1;
  }

  // --- List operations (queue helpers) ---
  async lpush(key: string, ...values: string[]) {
    return this.kvClient.lpush(key, ...values);
  }
  async rpush(key: string, ...values: string[]) {
    return this.kvClient.rpush(key, ...values);
  }
  async lpop(key: string) {
    return this.kvClient.lpop(key);
  }
  async rpop(key: string) {
    return this.kvClient.rpop(key);
  }
  async llen(key: string) {
    return this.kvClient.llen(key);
  }
  async ltrim(key: string, start: number, stop: number) {
    await this.kvClient.ltrim(key, start, stop);
  }
  async lrange(key: string, start: number, stop: number) {
    return this.kvClient.lrange(key, start, stop);
  }

  // --- Pub/Sub ---
  async publish(channel: string, message: string) {
    return this.pubClient.publish(channel, message);
  }

  async subscribe(
    channel: string | string[],
    callback: (channel: string, message: string) => void,
  ) {
    const channels = Array.isArray(channel) ? channel : [channel];
    await this.subClient.subscribe(...channels);
    this.subClient.on('message', (ch, msg) => {
      if (channels.includes(ch)) callback(ch, msg);
    });
  }

  async unsubscribe(channel?: string | string[]) {
    if (channel) {
      const channels = Array.isArray(channel) ? channel : [channel];
      await this.subClient.unsubscribe(...channels);
    } else {
      await this.subClient.unsubscribe();
    }
  }

  // --- Blocking pop ---
  async blpop(key: string, timeout: number) {
    return this.kvClient.blpop(key, timeout);
  }

  // --- Other helpers ---
  async setex(key: string, seconds: number, value: string) {
    await this.kvClient.setex(key, seconds, value);
  }
  async incr(key: string) {
    return this.kvClient.incr(key);
  }
  async expire(key: string, seconds: number) {
    return (await this.kvClient.expire(key, seconds)) === 1;
  }

  // --- JSON helpers ---
  async setJson(key: string, value: any, expirySeconds?: number) {
    await this.set(key, JSON.stringify(value), expirySeconds);
  }
  async getJson<T = any>(key: string) {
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
