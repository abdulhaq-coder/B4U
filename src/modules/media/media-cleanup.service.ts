import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { MediaService } from './media.service';

const MEDIA_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MEDIA_CLEANUP_LOCK_KEY = 'b4u:lock:media-cleanup';
const MEDIA_CLEANUP_LOCK_TTL_MS = 300_000; // 5 minutes
const MEDIA_CLEANUP_BATCH_LIMIT = 500;
const DEFAULT_ORPHAN_AGE_HOURS = 24;

@Injectable()
export class MediaCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MediaCleanupService.name);
  private readonly nodeEnv: string;
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;

  constructor(
    config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly media: MediaService,
  ) {
    this.nodeEnv = config.get('NODE_ENV', { infer: true });
  }

  onModuleInit() {
    if (this.nodeEnv === 'test') {
      return;
    }

    this.timer = setInterval(() => {
      void this.runScheduledTick();
    }, MEDIA_CLEANUP_INTERVAL_MS);
    this.timer.unref?.();
    this.logger.log('Orphaned S3 media cleanup scheduler initialized (6-hour interval)');
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async cleanupOrphanedMedia(
    olderThanHours = DEFAULT_ORPHAN_AGE_HOURS,
  ): Promise<{ deletedCount: number }> {
    const safeHours = Number.isFinite(olderThanHours) && olderThanHours >= 0 ? olderThanHours : DEFAULT_ORPHAN_AGE_HOURS;
    const cutoff = new Date(Date.now() - safeHours * 3_600_000);

    const orphans = await this.prisma.mediaAsset.findMany({
      where: {
        usedBy: null,
        createdAt: { lt: cutoff },
      },
      orderBy: { createdAt: 'asc' },
      take: MEDIA_CLEANUP_BATCH_LIMIT,
      select: { id: true, key: true },
    });

    if (orphans.length === 0) {
      return { deletedCount: 0 };
    }

    const ids = orphans.map((asset) => asset.id);
    const keys = orphans.map((asset) => asset.key);

    await this.media.deleteKeys(keys);

    const deleted = await this.prisma.mediaAsset.deleteMany({
      where: {
        id: { in: ids },
        usedBy: null,
      },
    });

    return { deletedCount: deleted.count };
  }

  private async runScheduledTick(): Promise<void> {
    if (this.isRunning) {
      return;
    }

    const acquiredLock = await this.tryAcquireDistributedLock();
    if (!acquiredLock) {
      return;
    }

    this.isRunning = true;
    try {
      const { deletedCount } = await this.cleanupOrphanedMedia(DEFAULT_ORPHAN_AGE_HOURS);
      if (deletedCount > 0) {
        this.logger.log(`Cleaned up ${deletedCount} orphaned media asset(s) from S3 and DB`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Orphaned media cleanup tick failed: ${msg}`);
    } finally {
      this.isRunning = false;
    }
  }

  private async tryAcquireDistributedLock(): Promise<boolean> {
    if (!this.redis.isReady()) {
      return true;
    }

    try {
      const result = await this.redis
        .getClient()
        .set(MEDIA_CLEANUP_LOCK_KEY, '1', 'PX', MEDIA_CLEANUP_LOCK_TTL_MS, 'NX');
      return result === 'OK';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis lock check failed for media cleanup (${msg}); proceeding locally`);
      return true;
    }
  }
}
