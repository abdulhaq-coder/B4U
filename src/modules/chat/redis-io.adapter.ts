import { INestApplicationContext, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import type { ServerOptions } from 'socket.io';

export class RedisIoAdapter extends IoAdapter {
  private readonly logger = new Logger(RedisIoAdapter.name);
  private adapterConstructor?: ReturnType<typeof createAdapter>;
  private pubClient?: Redis;
  private subClient?: Redis;

  constructor(app: INestApplicationContext) {
    super(app);
  }

  async connectToRedis(redisUrl: string): Promise<void> {
    const nodeEnv = process.env.NODE_ENV ?? 'development';
    const pubClient = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: null,
      connectTimeout: 3_000,
      retryStrategy: (times) => {
        if (nodeEnv === 'test') return null;
        if (nodeEnv === 'development' && times > 2) return null;
        return Math.min(times * 500, 10_000);
      },
    });
    const subClient = pubClient.duplicate();

    pubClient.on('error', (err) => {
      this.logger.error(`Socket.IO Redis pubClient error: ${err.message}`);
    });
    subClient.on('error', (err) => {
      this.logger.error(`Socket.IO Redis subClient error: ${err.message}`);
    });

    try {
      await Promise.all([pubClient.connect(), subClient.connect()]);
      this.pubClient = pubClient;
      this.subClient = subClient;
      this.adapterConstructor = createAdapter(pubClient, subClient);
      this.logger.log('Socket.IO Redis adapter connected');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Socket.IO Redis adapter unavailable (${msg}). Falling back to default in-memory adapter.`,
      );
      await this.disconnectClient(pubClient);
      await this.disconnectClient(subClient);
    }
  }

  override createIOServer(port: number, options?: ServerOptions) {
    const server = super.createIOServer(port, options);
    if (this.adapterConstructor) {
      server.adapter(this.adapterConstructor);
    }
    return server;
  }

  override async close(server?: Parameters<IoAdapter['close']>[0]): Promise<void> {
    if (server) {
      await super.close(server);
    }
    await this.closeRedisClients();
  }

  override async dispose(): Promise<void> {
    await this.closeRedisClients();
  }

  private async closeRedisClients(): Promise<void> {
    const pub = this.pubClient;
    const sub = this.subClient;
    this.pubClient = undefined;
    this.subClient = undefined;
    this.adapterConstructor = undefined;

    await Promise.all([this.disconnectClient(pub), this.disconnectClient(sub)]);
  }

  private async disconnectClient(client?: Redis): Promise<void> {
    if (!client) return;
    try {
      if (client.status !== 'end' && client.status !== 'wait') {
        await client.quit();
      } else {
        client.disconnect();
      }
    } catch {
      client.disconnect();
    }
  }
}
