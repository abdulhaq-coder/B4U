import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { Env } from '../config/env.validation';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis;
  private readonly nodeEnv: string;

  constructor(config: ConfigService<Env, true>) {
    this.nodeEnv = config.get('NODE_ENV', { infer: true });
    const url = config.get('REDIS_URL', { infer: true });

    this.client = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2_000,
      retryStrategy: (times) => {
        if (this.nodeEnv === 'test') return null;
        if (this.nodeEnv === 'development' && times > 2) return null;
        return Math.min(times * 500, 10_000);
      },
    });

    this.client.on('error', (err) => {
      if (this.nodeEnv === 'production') {
        this.logger.error(`Redis error: ${err.message}`);
      }
    });
  }

  async onModuleInit() {
    if (this.nodeEnv === 'test') return;
    try {
      await this.client.connect();
      this.logger.log('Redis connected');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis unavailable (${msg}). Falling back to local mode where supported.`);
    }
  }

  async onModuleDestroy() {
    try {
      if (this.client.status !== 'end' && this.client.status !== 'wait') {
        await this.client.quit();
      } else {
        this.client.disconnect();
      }
    } catch {
      this.client.disconnect();
    }
  }

  isReady(): boolean {
    return this.client.status === 'ready';
  }

  getClient(): Redis {
    return this.client;
  }

  async ping(): Promise<boolean> {
    if (!this.isReady()) return false;
    try {
      return (await this.client.ping()) === 'PONG';
    } catch {
      return false;
    }
  }
}

