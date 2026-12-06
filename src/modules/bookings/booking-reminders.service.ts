import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingStatus, NotificationType } from '@prisma/client';
import { getLocalPartsInTimezone } from '../../common/utils/time.util';
import { Env } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import { formatBranchDisplayName } from '../staff/staff.mapper';

const REMINDER_POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const REMINDER_LOCK_KEY = 'b4u:lock:booking-reminders';
const REMINDER_LOCK_TTL_MS = 240_000; // 4 minutes
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class BookingRemindersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BookingRemindersService.name);
  private readonly nodeEnv: string;
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;

  constructor(
    config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
  ) {
    this.nodeEnv = config.get('NODE_ENV', { infer: true });
  }

  onModuleInit() {
    if (this.nodeEnv === 'test') {
      return;
    }

    this.timer = setInterval(() => {
      void this.runScheduledTick();
    }, REMINDER_POLL_INTERVAL_MS);
    this.timer.unref?.();
    this.logger.log('Booking reminder scheduler initialized (5-minute interval)');
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async processDueReminders(now = new Date()): Promise<{ sent24h: number; sent2h: number }> {
    const plus2h = new Date(now.getTime() + TWO_HOURS_MS);
    const plus24h = new Date(now.getTime() + TWENTY_FOUR_HOURS_MS);

    const [due24h, due2h] = await Promise.all([
      this.prisma.booking.findMany({
        where: {
          status: BookingStatus.CONFIRMED,
          customerId: { not: null },
          startsAt: { gt: plus2h, lte: plus24h },
          reminder24hSentAt: null,
        },
        orderBy: { startsAt: 'asc' },
        take: 200,
        select: {
          id: true,
          bookingCode: true,
          customerId: true,
          branchId: true,
          startsAt: true,
          branch: {
            select: {
              name: true,
              timezone: true,
              brand: { select: { name: true } },
            },
          },
          staff: { select: { fullName: true } },
        },
      }),
      this.prisma.booking.findMany({
        where: {
          status: BookingStatus.CONFIRMED,
          customerId: { not: null },
          startsAt: { gt: now, lte: plus2h },
          reminder2hSentAt: null,
        },
        orderBy: { startsAt: 'asc' },
        take: 200,
        select: {
          id: true,
          bookingCode: true,
          customerId: true,
          branchId: true,
          startsAt: true,
          branch: {
            select: {
              name: true,
              timezone: true,
              brand: { select: { name: true } },
            },
          },
          staff: { select: { fullName: true } },
        },
      }),
    ]);

    let sent24h = 0;
    for (const booking of due24h) {
      if (!booking.customerId) continue;

      const claimed = await this.prisma.booking.updateMany({
        where: {
          id: booking.id,
          status: BookingStatus.CONFIRMED,
          reminder24hSentAt: null,
        },
        data: { reminder24hSentAt: now },
      });

      if (claimed.count === 1) {
        const local = getLocalPartsInTimezone(booking.startsAt, booking.branch.timezone);
        const salonName = formatBranchDisplayName(booking.branch.brand.name, booking.branch.name);
        await this.notifications.notify({
          userId: booking.customerId,
          type: NotificationType.BOOKING_REMINDER,
          title: 'Upcoming Appointment Tomorrow',
          body: `Reminder: Your appointment at ${salonName} with ${booking.staff.fullName} is scheduled for ${local.dateStr} at ${local.timeHHmm}.`,
          data: {
            bookingId: booking.id,
            bookingCode: booking.bookingCode,
            branchId: booking.branchId,
            reminderType: '24h',
            startsAt: booking.startsAt.toISOString(),
          },
        });
        sent24h += 1;
      }
    }

    let sent2h = 0;
    for (const booking of due2h) {
      if (!booking.customerId) continue;

      const claimed = await this.prisma.booking.updateMany({
        where: {
          id: booking.id,
          status: BookingStatus.CONFIRMED,
          reminder2hSentAt: null,
        },
        data: { reminder2hSentAt: now },
      });

      if (claimed.count === 1) {
        const local = getLocalPartsInTimezone(booking.startsAt, booking.branch.timezone);
        const salonName = formatBranchDisplayName(booking.branch.brand.name, booking.branch.name);
        await this.notifications.notify({
          userId: booking.customerId,
          type: NotificationType.BOOKING_REMINDER,
          title: 'Appointment Starting Soon',
          body: `Reminder: Your appointment at ${salonName} with ${booking.staff.fullName} starts soon at ${local.timeHHmm} (${local.dateStr}).`,
          data: {
            bookingId: booking.id,
            bookingCode: booking.bookingCode,
            branchId: booking.branchId,
            reminderType: '2h',
            startsAt: booking.startsAt.toISOString(),
          },
        });
        sent2h += 1;
      }
    }

    return { sent24h, sent2h };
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
      const { sent24h, sent2h } = await this.processDueReminders(new Date());
      if (sent24h > 0 || sent2h > 0) {
        this.logger.log(`Processed booking reminders: 24h=${sent24h}, 2h=${sent2h}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Booking reminder tick failed: ${msg}`);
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
        .set(REMINDER_LOCK_KEY, '1', 'PX', REMINDER_LOCK_TTL_MS, 'NX');
      return result === 'OK';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis lock check failed for booking reminders (${msg}); proceeding locally`);
      return true;
    }
  }
}
