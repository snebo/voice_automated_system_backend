import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis, { Redis as RedisClient, RedisOptions } from 'ioredis';

// Removed automatic TLS detection based on port
// Let the protocol (redis:// vs rediss://) determine TLS usage

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly kvClient: RedisClient;
  private readonly pubClient: RedisClient;
  private readonly subClient: RedisClient;

  constructor(private readonly config: ConfigService) {
    const envUrl = this.config.get<string>('REDIS_URL');
    let redisConfig: RedisOptions;

    if (envUrl) {
      const url = new URL(envUrl);
      const host = url.hostname;
      const port = url.port ? parseInt(url.port, 10) : 6379;
      const scheme = url.protocol.replace(':', ''); // 'redis' | 'rediss'
      const isTLS = scheme === 'rediss';

      // Log the connection details for debugging
      this.logger.log(
        `Redis URL parsed - Protocol: ${scheme}, Host: ${host}, Port: ${port}, TLS: ${isTLS}`,
      );

      redisConfig = {
        host,
        port,
        username: url.username || undefined, // e.g. 'default' for Redis Cloud
        password: url.password || undefined,
        ...(isTLS
          ? {
              tls: {
                // SNI set to host avoids some provider proxy issues
                servername: host,
              },
            }
          : {}),
        retryStrategy: (times) => Math.min(times * 50, 2000),
      };

      this.logger.log(
        `Connecting to Redis ${isTLS ? '(TLS)' : '(plain)'} at ${host}:${port}` +
          (redisConfig.username ? ` as ${redisConfig.username}` : ''),
      );
    } else {
      // Local/dev fallback (plain TCP unless you set REDIS_URL)
      const host = this.config.get<string>('REDIS_HOST', 'localhost');
      const port = this.config.get<number>('REDIS_PORT', 6379);
      const password = this.config.get<string>('REDIS_PASSWORD') || undefined;

      redisConfig = {
        host,
        port,
        password,
        retryStrategy: (times) => Math.min(times * 50, 2000),
      };

      this.logger.log(`Connecting to local/dev Redis at ${host}:${port}`);
    }

    // Base + duplicates so options stay identical for pub/sub
    const base = new Redis(redisConfig);
    this.kvClient = base;
    this.pubClient = base.duplicate();
    this.subClient = base.duplicate();

    // Errors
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

  // --- helpers unchanged ---
  async set(key: string, value: string, expirySeconds?: number) {
    if (expirySeconds) await this.kvClient.set(key, value, 'EX', expirySeconds);
    else await this.kvClient.set(key, value);
  }
  async get(key: string) {
    return this.kvClient.get(key);
  }
  async del(key: string | string[]) {
    const keys = Array.isArray(key) ? key : [key];
    return keys.length ? this.kvClient.del(...keys) : 0;
  }
  async exists(key: string) {
    return (await this.kvClient.exists(key)) === 1;
  }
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
  async blpop(key: string, timeout: number) {
    return this.kvClient.blpop(key, timeout);
  }
  async setex(key: string, seconds: number, value: string) {
    await this.kvClient.setex(key, seconds, value);
  }
  async incr(key: string) {
    return this.kvClient.incr(key);
  }
  async expire(key: string, seconds: number) {
    return (await this.kvClient.expire(key, seconds)) === 1;
  }
  async setJson(key: string, value: any, expirySeconds?: number) {
    await this.set(key, JSON.stringify(value), expirySeconds);
  }
  async getJson<T = any>(key: string) {
    const value = await this.get(key);
    if (!value) return null;
    try {
      return JSON.parse(value) as T;
    } catch (e) {
      this.logger.error(`Failed to parse JSON for key ${key}:`, e);
      return null;
    }
  }
  
  // Sorted set operations for retry queue
  async zadd(key: string, score: number, member: string) {
    return this.kvClient.zadd(key, score, member);
  }
  
  async zrangebyscore(key: string, min: string, max: string) {
    return this.kvClient.zrangebyscore(key, min, max);
  }
  
  async zrem(key: string, member: string) {
    return this.kvClient.zrem(key, member);
  }
  
  async zcard(key: string) {
    return this.kvClient.zcard(key);
  }
}
