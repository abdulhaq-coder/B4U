import { Injectable, NotFoundException } from '@nestjs/common';
import {
  NotificationType,
  Prisma,
  SupportTicketPriority,
  SupportTicketStatus,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminAuditService } from '../admin/admin-audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateSupportTicketDto } from './dto/create-support-ticket.dto';
import { ListAdminTicketsQueryDto } from './dto/list-admin-tickets-query.dto';
import { ListMyTicketsQueryDto } from './dto/list-my-tickets-query.dto';
import { UpdateSupportTicketDto } from './dto/update-support-ticket.dto';

const TICKET_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const SUPPORT_TICKET_INCLUDE = {
  user: {
    select: {
      id: true,
      fullName: true,
      email: true,
      role: true,
      phone: true,
    },
  },
  branch: {
    select: {
      id: true,
      name: true,
      brand: { select: { id: true, name: true } },
    },
  },
  booking: {
    select: {
      id: true,
      bookingCode: true,
      status: true,
      startsAt: true,
    },
  },
  resolvedBy: {
    select: {
      id: true,
      fullName: true,
      email: true,
    },
  },
} as const satisfies Prisma.SupportTicketInclude;

type SupportTicketWithDetails = Prisma.SupportTicketGetPayload<{
  include: typeof SUPPORT_TICKET_INCLUDE;
}>;

@Injectable()
export class SupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly adminAudit: AdminAuditService,
  ) {}

  async createTicket(userId: string, dto: CreateSupportTicketDto) {
    let resolvedBranchId: string | null = dto.branchId ?? null;

    if (dto.branchId) {
      const branch = await this.prisma.branch.findUnique({
        where: { id: dto.branchId },
        select: { id: true },
      });
      if (!branch) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Referenced branch not found',
        });
      }
    }

    if (dto.bookingId) {
      const booking = await this.prisma.booking.findUnique({
        where: { id: dto.bookingId },
        select: {
          id: true,
          branchId: true,
          customerId: true,
          brand: { select: { ownerId: true } },
        },
      });

      const isAuthorized =
        booking && (booking.customerId === userId || booking.brand.ownerId === userId);
      if (!isAuthorized) {
        throw new NotFoundException({
          code: 'BOOKING_NOT_FOUND',
          message: 'Referenced booking not found',
        });
      }

      if (!resolvedBranchId) {
        resolvedBranchId = booking.branchId;
      }
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      const ticketCode = this.generateTicketCode();
      try {
        const created = await this.prisma.supportTicket.create({
          data: {
            ticketCode,
            userId,
            category: dto.category,
            priority: dto.priority ?? SupportTicketPriority.MEDIUM,
            subject: dto.subject,
            message: dto.message,
            branchId: resolvedBranchId,
            bookingId: dto.bookingId ?? null,
          },
          include: SUPPORT_TICKET_INCLUDE,
        });
        return this.mapTicket(created);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          continue;
        }
        throw err;
      }
    }

    throw new Error('Failed to generate unique support ticket code');
  }

  async listMyTickets(userId: string, query: ListMyTicketsQueryDto) {
    const where: Prisma.SupportTicketWhereInput = {
      userId,
      ...(query.status ? { status: query.status } : {}),
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.supportTicket.count({ where }),
      this.prisma.supportTicket.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: SUPPORT_TICKET_INCLUDE,
      }),
    ]);

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => this.mapTicket(row)),
    };
  }

  async getMyTicket(userId: string, ticketId: string) {
    const ticket = await this.prisma.supportTicket.findFirst({
      where: { id: ticketId, userId },
      include: SUPPORT_TICKET_INCLUDE,
    });

    if (!ticket) {
      throw new NotFoundException({
        code: 'SUPPORT_TICKET_NOT_FOUND',
        message: 'Support ticket not found',
      });
    }

    return this.mapTicket(ticket);
  }

  async listAdminTickets(query: ListAdminTicketsQueryDto) {
    const where: Prisma.SupportTicketWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.category ? { category: query.category } : {}),
      ...(query.priority ? { priority: query.priority } : {}),
      ...(query.search
        ? {
            OR: [
              { ticketCode: { contains: query.search, mode: 'insensitive' } },
              { subject: { contains: query.search, mode: 'insensitive' } },
              { message: { contains: query.search, mode: 'insensitive' } },
              { user: { fullName: { contains: query.search, mode: 'insensitive' } } },
              { user: { email: { contains: query.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const [total, rows, statusCounts] = await Promise.all([
      this.prisma.supportTicket.count({ where }),
      this.prisma.supportTicket.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: SUPPORT_TICKET_INCLUDE,
      }),
      this.prisma.supportTicket.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);

    const countByStatus = new Map(statusCounts.map((s) => [s.status, s._count._all]));

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      counts: {
        open: countByStatus.get(SupportTicketStatus.OPEN) ?? 0,
        inProgress: countByStatus.get(SupportTicketStatus.IN_PROGRESS) ?? 0,
        resolved: countByStatus.get(SupportTicketStatus.RESOLVED) ?? 0,
        closed: countByStatus.get(SupportTicketStatus.CLOSED) ?? 0,
      },
      data: rows.map((row) => this.mapTicket(row)),
    };
  }

  async updateTicketAsAdmin(ticketId: string, adminId: string, dto: UpdateSupportTicketDto) {
    const existing = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: { id: true, ticketCode: true, userId: true, status: true, priority: true },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'SUPPORT_TICKET_NOT_FOUND',
        message: 'Support ticket not found',
      });
    }

    const nextStatus = dto.status ?? existing.status;
    const isTerminal =
      nextStatus === SupportTicketStatus.RESOLVED || nextStatus === SupportTicketStatus.CLOSED;
    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      const ticket = await tx.supportTicket.update({
        where: { id: existing.id },
        data: {
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
          ...(dto.adminResponse !== undefined ? { adminResponse: dto.adminResponse } : {}),
          ...(dto.status !== undefined
            ? isTerminal
              ? { resolvedById: adminId, resolvedAt: now }
              : { resolvedById: null, resolvedAt: null }
            : {}),
        },
        include: SUPPORT_TICKET_INCLUDE,
      });

      await this.adminAudit.log(
        {
          actorId: adminId,
          action: 'SUPPORT_TICKET_UPDATED',
          targetType: 'SUPPORT_TICKET',
          targetId: ticket.id,
          reason: dto.adminResponse ?? null,
          metadata: {
            ticketCode: ticket.ticketCode,
            previousStatus: existing.status,
            status: ticket.status,
            priority: ticket.priority,
          },
        },
        tx,
      );

      return ticket;
    });

    await this.notifications.notify({
      userId: updated.userId,
      type: NotificationType.SUPPORT_TICKET_UPDATED,
      title: `Support ticket ${updated.ticketCode} updated`,
      body: updated.adminResponse
        ? `Status: ${updated.status}. Response: ${updated.adminResponse.slice(0, 140)}`
        : `Your support ticket status is now ${updated.status}.`,
      data: {
        ticketId: updated.id,
        ticketCode: updated.ticketCode,
        status: updated.status,
        priority: updated.priority,
      },
    });

    return this.mapTicket(updated);
  }

  private generateTicketCode(): string {
    const bytes = randomBytes(6);
    let suffix = '';
    for (let i = 0; i < 6; i++) {
      suffix += TICKET_CODE_ALPHABET[bytes[i] % TICKET_CODE_ALPHABET.length];
    }
    return `SUP-${suffix}`;
  }

  private mapTicket(ticket: SupportTicketWithDetails) {
    return {
      id: ticket.id,
      ticketCode: ticket.ticketCode,
      category: ticket.category,
      priority: ticket.priority,
      status: ticket.status,
      subject: ticket.subject,
      message: ticket.message,
      adminResponse: ticket.adminResponse,
      resolvedAt: ticket.resolvedAt,
      resolvedBy: ticket.resolvedBy,
      user: ticket.user,
      branch: ticket.branch
        ? {
            id: ticket.branch.id,
            name: ticket.branch.name,
            displayName: ticket.branch.name
              ? `${ticket.branch.brand.name} – ${ticket.branch.name}`
              : ticket.branch.brand.name,
            brandId: ticket.branch.brand.id,
            brandName: ticket.branch.brand.name,
          }
        : null,
      booking: ticket.booking,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
    };
  }
}
