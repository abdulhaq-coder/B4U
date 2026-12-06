import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DevicePlatform, Notification, NotificationType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ListNotificationsQueryDto } from './dto/list-notifications-query.dto';
import { RegisterDeviceTokenDto } from './dto/register-device-token.dto';
import { PushService } from './push.service';

const MAX_DEVICE_TOKENS_PER_USER = 10;

export interface NotifyInput {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  data?: Prisma.InputJsonValue;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
  ) {}

  async notify(input: NotifyInput) {
    try {
      const created = await this.prisma.notification.create({
        data: {
          userId: input.userId,
          type: input.type,
          title: input.title,
          body: input.body,
          ...(input.data !== undefined ? { data: input.data } : {}),
        },
      });
      void this.push.sendToUser(input.userId, {
        title: input.title,
        body: input.body,
        type: input.type,
        data: input.data,
      });
      return this.mapNotification(created);
    } catch (error) {
      this.logger.error(
        `Failed to persist notification (${input.type}) for user ${input.userId}`,
        error instanceof Error ? error.stack : String(error),
      );
      return null;
    }
  }

  async listForUser(userId: string, query: ListNotificationsQueryDto) {
    const where: Prisma.NotificationWhereInput = {
      userId,
      ...(query.unreadOnly ? { readAt: null } : {}),
    };

    const [unreadCount, total, rows] = await this.prisma.$transaction([
      this.prisma.notification.count({ where: { userId, readAt: null } }),
      this.prisma.notification.count({ where }),
      this.prisma.notification.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
      }),
    ]);

    return {
      unreadCount,
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => this.mapNotification(row)),
    };
  }

  async markRead(userId: string, id: string) {
    const existing = await this.prisma.notification.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'NOTIFICATION_NOT_FOUND',
        message: 'Notification not found',
      });
    }
    if (existing.userId !== userId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this notification',
      });
    }

    if (existing.readAt) {
      return this.mapNotification(existing);
    }

    const updated = await this.prisma.notification.update({
      where: { id },
      data: { readAt: new Date() },
    });

    return this.mapNotification(updated);
  }

  async markAllRead(userId: string) {
    const result = await this.prisma.notification.updateMany({
      where: { userId, readAt: null },
      data: { readAt: new Date() },
    });

    return { updatedCount: result.count };
  }

  async registerDeviceToken(
    userId: string,
    dto: Pick<RegisterDeviceTokenDto, 'token'> & { platform: DevicePlatform },
  ) {
    const record = await this.prisma.$transaction(async (tx) => {
      const upserted = await tx.deviceToken.upsert({
        where: { token: dto.token },
        create: {
          userId,
          token: dto.token,
          platform: dto.platform,
        },
        update: {
          userId,
          platform: dto.platform,
        },
      });

      const overflow = await tx.deviceToken.findMany({
        where: { userId },
        orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
        skip: MAX_DEVICE_TOKENS_PER_USER,
        select: { id: true },
      });

      if (overflow.length > 0) {
        await tx.deviceToken.deleteMany({
          where: { id: { in: overflow.map((row) => row.id) } },
        });
      }

      return upserted;
    });

    return {
      id: record.id,
      token: record.token,
      platform: record.platform,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  async removeDeviceToken(userId: string, token: string) {
    const result = await this.prisma.deviceToken.deleteMany({
      where: { userId, token },
    });

    return {
      removed: result.count > 0,
      count: result.count,
    };
  }

  private mapNotification(row: Notification) {
    return {
      id: row.id,
      type: row.type,
      title: row.title,
      body: row.body,
      data: row.data ?? null,
      isRead: row.readAt !== null,
      readAt: row.readAt,
      createdAt: row.createdAt,
    };
  }
}
