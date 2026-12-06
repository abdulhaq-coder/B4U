import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { PrismaService } from '../../prisma/prisma.service';
import { formatBranchDisplayName } from '../staff/staff.mapper';
import { CreateClientDto } from './dto/create-client.dto';
import { ClientSortOption, ListClientsQueryDto } from './dto/list-clients-query.dto';
import { UpdateClientDto } from './dto/update-client.dto';

const ANONYMOUS_WALK_IN_NAMES = new Set(['walk-in client', 'walk-in customer', 'walk in client', 'walk in customer']);

const CLIENT_INCLUDE = {
  preferredStaff: {
    select: {
      id: true,
      fullName: true,
      title: true,
      branchId: true,
      deletedAt: true,
      avatar: { select: { key: true } },
    },
  },
} as const satisfies Prisma.SalonClientInclude;

type ClientWithPreferredStaff = Prisma.SalonClientGetPayload<{
  include: typeof CLIENT_INCLUDE;
}>;

@Injectable()
export class ClientsService {
  constructor(private readonly prisma: PrismaService) {}

  async listClients(ownerId: string, query: ListClientsQueryDto) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true },
    });

    if (!brand) {
      return {
        summary: {
          totalClients: 0,
          blockedCount: 0,
        },
        total: 0,
        page: query.page,
        limit: query.limit,
        totalPages: 0,
        data: [],
      };
    }

    const where: Prisma.SalonClientWhereInput = {
      brandId: brand.id,
      ...(query.tag ? { tags: { has: query.tag } } : {}),
      ...(query.isBlocked !== undefined ? { isBlocked: query.isBlocked } : {}),
      ...(query.search
        ? {
            OR: [
              { fullName: { contains: query.search, mode: 'insensitive' } },
              { phone: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const orderBy = this.buildOrderBy(query.sort);

    const [totalClients, blockedCount, total, rows] = await Promise.all([
      this.prisma.salonClient.count({ where: { brandId: brand.id } }),
      this.prisma.salonClient.count({ where: { brandId: brand.id, isBlocked: true } }),
      this.prisma.salonClient.count({ where }),
      this.prisma.salonClient.findMany({
        where,
        orderBy,
        skip: query.skip,
        take: query.limit,
        include: CLIENT_INCLUDE,
      }),
    ]);

    return {
      summary: {
        totalClients,
        blockedCount,
      },
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => this.mapClient(row)),
    };
  }

  async createClient(ownerId: string, dto: CreateClientDto) {
    const brand = await this.resolveOwnerBrand(ownerId);

    const normalizedPhone = dto.phone ? dto.phone.trim() : null;
    const normalizedEmail = dto.email ? dto.email.trim().toLowerCase() : null;

    if (dto.preferredStaffId) {
      await this.assertActiveBrandStaff(brand.id, dto.preferredStaffId);
    }

    if (normalizedPhone) {
      const existing = await this.prisma.salonClient.findUnique({
        where: { brandId_phone: { brandId: brand.id, phone: normalizedPhone } },
        select: { id: true },
      });
      if (existing) {
        throw new ConflictException({
          code: 'CLIENT_ALREADY_EXISTS',
          message: 'A client with this phone number already exists in your salon CRM',
        });
      }
    }

    try {
      const created = await this.prisma.salonClient.create({
        data: {
          brandId: brand.id,
          fullName: dto.fullName.trim(),
          phone: normalizedPhone,
          email: normalizedEmail,
          notes: dto.notes ?? null,
          formulas: dto.formulas ?? null,
          allergies: dto.allergies ?? null,
          tags: dto.tags ?? [],
          preferredStaffId: dto.preferredStaffId ?? null,
        },
        include: CLIENT_INCLUDE,
      });

      return this.mapClient(created);
    } catch (err) {
      if (this.isUniqueConstraintError(err)) {
        throw new ConflictException({
          code: 'CLIENT_ALREADY_EXISTS',
          message: 'A client with this phone number already exists in your salon CRM',
        });
      }
      throw err;
    }
  }

  async getClient(ownerId: string, clientId: string) {
    const brand = await this.resolveOwnerBrand(ownerId);

    const client = await this.prisma.salonClient.findFirst({
      where: { id: clientId, brandId: brand.id },
      include: CLIENT_INCLUDE,
    });

    if (!client) {
      throw new NotFoundException({
        code: 'CLIENT_NOT_FOUND',
        message: 'Client not found',
      });
    }

    const recentBookings = await this.prisma.booking.findMany({
      where: {
        brandId: brand.id,
        clientId: client.id,
      },
      orderBy: [{ startsAt: 'desc' }, { createdAt: 'desc' }],
      take: 20,
      select: {
        id: true,
        bookingCode: true,
        branchId: true,
        staffId: true,
        source: true,
        status: true,
        startsAt: true,
        endsAt: true,
        totalDurationMin: true,
        totalPrice: true,
        discountAmount: true,
        currency: true,
        paymentMethod: true,
        paymentStatus: true,
        paidAt: true,
        completedAt: true,
        cancelledAt: true,
        noShowAt: true,
        notes: true,
        createdAt: true,
        branch: {
          select: {
            id: true,
            name: true,
            brand: { select: { name: true } },
          },
        },
        staff: {
          select: {
            id: true,
            fullName: true,
            title: true,
          },
        },
        items: {
          orderBy: [{ sortOrder: 'asc' }],
          select: {
            id: true,
            serviceId: true,
            dealId: true,
            itemName: true,
            unitPrice: true,
            durationMin: true,
          },
        },
      },
    });

    return {
      ...this.mapClient(client),
      recentBookings: recentBookings.map((b) => ({
        id: b.id,
        bookingCode: b.bookingCode,
        branchId: b.branchId,
        branchName: formatBranchDisplayName(b.branch.brand.name, b.branch.name),
        staffId: b.staffId,
        staffName: b.staff.fullName,
        staffTitle: b.staff.title,
        source: b.source,
        status: b.status,
        startsAt: b.startsAt,
        endsAt: b.endsAt,
        totalDurationMin: b.totalDurationMin,
        totalPrice: b.totalPrice,
        discountAmount: Number(b.discountAmount),
        currency: b.currency,
        paymentMethod: b.paymentMethod,
        paymentStatus: b.paymentStatus,
        paidAt: b.paidAt,
        completedAt: b.completedAt,
        cancelledAt: b.cancelledAt,
        noShowAt: b.noShowAt,
        notes: b.notes,
        createdAt: b.createdAt,
        items: b.items,
      })),
    };
  }

  async updateClient(ownerId: string, clientId: string, dto: UpdateClientDto) {
    const brand = await this.resolveOwnerBrand(ownerId);

    const existing = await this.prisma.salonClient.findFirst({
      where: { id: clientId, brandId: brand.id },
      select: { id: true, phone: true },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'CLIENT_NOT_FOUND',
        message: 'Client not found',
      });
    }

    if (dto.preferredStaffId !== undefined && dto.preferredStaffId !== null) {
      await this.assertActiveBrandStaff(brand.id, dto.preferredStaffId);
    }

    if (dto.phone !== undefined && dto.phone !== null && dto.phone !== existing.phone) {
      const duplicate = await this.prisma.salonClient.findFirst({
        where: {
          brandId: brand.id,
          phone: dto.phone,
          id: { not: existing.id },
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new ConflictException({
          code: 'CLIENT_ALREADY_EXISTS',
          message: 'A client with this phone number already exists in your salon CRM',
        });
      }
    }

    const nextBlockReason =
      dto.blockReason !== undefined
        ? dto.blockReason
        : dto.isBlocked === false
          ? null
          : undefined;

    try {
      const updated = await this.prisma.salonClient.update({
        where: { id: existing.id },
        data: {
          ...(dto.fullName !== undefined ? { fullName: dto.fullName } : {}),
          ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
          ...(dto.email !== undefined ? { email: dto.email } : {}),
          ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
          ...(dto.formulas !== undefined ? { formulas: dto.formulas } : {}),
          ...(dto.allergies !== undefined ? { allergies: dto.allergies } : {}),
          ...(dto.tags !== undefined ? { tags: dto.tags } : {}),
          ...(dto.preferredStaffId !== undefined ? { preferredStaffId: dto.preferredStaffId } : {}),
          ...(dto.isBlocked !== undefined ? { isBlocked: dto.isBlocked } : {}),
          ...(nextBlockReason !== undefined ? { blockReason: nextBlockReason } : {}),
        },
        include: CLIENT_INCLUDE,
      });

      return this.mapClient(updated);
    } catch (err) {
      if (this.isUniqueConstraintError(err)) {
        throw new ConflictException({
          code: 'CLIENT_ALREADY_EXISTS',
          message: 'A client with this phone number already exists in your salon CRM',
        });
      }
      throw err;
    }
  }

  async deleteClient(ownerId: string, clientId: string) {
    const brand = await this.resolveOwnerBrand(ownerId);

    const existing = await this.prisma.salonClient.findFirst({
      where: { id: clientId, brandId: brand.id },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'CLIENT_NOT_FOUND',
        message: 'Client not found',
      });
    }

    await this.prisma.salonClient.delete({ where: { id: existing.id } });

    return { deleted: true, id: existing.id };
  }

  // ---------------------------------------------------------------------------
  // Booking Auto-Sync & Blocklist Helpers (Exported for BookingsService)
  // ---------------------------------------------------------------------------

  async isCustomerBlockedAtBrand(
    db: PrismaService | Prisma.TransactionClient,
    input: {
      brandId: string;
      customerId?: string | null;
      phone?: string | null;
    },
  ): Promise<boolean> {
    const normalizedPhone = input.phone?.trim() || null;
    const conditions: Prisma.SalonClientWhereInput[] = [];

    if (input.customerId) {
      conditions.push({ brandId: input.brandId, customerId: input.customerId, isBlocked: true });
    }
    if (normalizedPhone) {
      conditions.push({ brandId: input.brandId, phone: normalizedPhone, isBlocked: true });
    }

    if (conditions.length === 0) return false;

    const blocked = await db.salonClient.findFirst({
      where: { OR: conditions },
      select: { id: true },
    });

    return Boolean(blocked);
  }

  async upsertClientInTx(
    tx: Prisma.TransactionClient,
    input: {
      brandId: string;
      customerId?: string | null;
      fullName?: string | null;
      phone?: string | null;
      email?: string | null;
    },
  ): Promise<{ id: string; isBlocked: boolean } | null> {
    const customerId = input.customerId ?? null;
    const phone = input.phone?.trim() || null;
    const email = input.email?.trim().toLowerCase() || null;
    const fullName = input.fullName?.trim() || '';

    const isAnonymousWalkIn =
      !customerId &&
      !phone &&
      !email &&
      (!fullName || ANONYMOUS_WALK_IN_NAMES.has(fullName.toLowerCase()));

    if (isAnonymousWalkIn) {
      return null;
    }

    let existing = customerId
      ? await tx.salonClient.findUnique({
          where: { brandId_customerId: { brandId: input.brandId, customerId } },
          select: {
            id: true,
            customerId: true,
            fullName: true,
            phone: true,
            email: true,
            isBlocked: true,
          },
        })
      : null;

    if (!existing && phone) {
      existing = await tx.salonClient.findUnique({
        where: { brandId_phone: { brandId: input.brandId, phone } },
        select: {
          id: true,
          customerId: true,
          fullName: true,
          phone: true,
          email: true,
          isBlocked: true,
        },
      });
    }

    if (existing) {
      const enrichData: Prisma.SalonClientUpdateInput = {};

      if (!existing.customerId && customerId) {
        enrichData.customer = { connect: { id: customerId } };
      }
      if (!existing.phone && phone) {
        const phoneTaken = await tx.salonClient.findUnique({
          where: { brandId_phone: { brandId: input.brandId, phone } },
          select: { id: true },
        });
        if (!phoneTaken) {
          enrichData.phone = phone;
        }
      }
      if (!existing.email && email) {
        enrichData.email = email;
      }
      if (
        fullName &&
        !ANONYMOUS_WALK_IN_NAMES.has(fullName.toLowerCase()) &&
        (!existing.fullName || ANONYMOUS_WALK_IN_NAMES.has(existing.fullName.toLowerCase()))
      ) {
        enrichData.fullName = fullName;
      }

      if (Object.keys(enrichData).length > 0) {
        await tx.salonClient.update({
          where: { id: existing.id },
          data: enrichData,
        });
      }

      return { id: existing.id, isBlocked: existing.isBlocked };
    }

    const created = await tx.salonClient.create({
      data: {
        brandId: input.brandId,
        customerId,
        fullName: fullName || 'Guest Client',
        phone,
        email,
      },
      select: { id: true, isBlocked: true },
    });

    return created;
  }

  // ---------------------------------------------------------------------------
  // Private Helpers
  // ---------------------------------------------------------------------------

  private async resolveOwnerBrand(ownerId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true },
    });

    if (!brand) {
      throw new NotFoundException({
        code: 'BRAND_NOT_FOUND',
        message: 'Salon brand not found',
      });
    }

    return brand;
  }

  private async assertActiveBrandStaff(brandId: string, staffId: string) {
    const staff = await this.prisma.staff.findFirst({
      where: {
        id: staffId,
        brandId,
        deletedAt: null,
      },
      select: { id: true },
    });

    if (!staff) {
      throw new BadRequestException({
        code: 'INVALID_PREFERRED_STAFF',
        message: 'Selected preferred staff member does not belong to your salon brand or is inactive',
      });
    }
  }

  private buildOrderBy(sort: ClientSortOption): Prisma.SalonClientOrderByWithRelationInput[] {
    switch (sort) {
      case 'top_spent':
        return [{ totalSpent: 'desc' }, { totalVisits: 'desc' }, { createdAt: 'desc' }];
      case 'most_visits':
        return [{ totalVisits: 'desc' }, { totalSpent: 'desc' }, { createdAt: 'desc' }];
      case 'no_shows':
        return [
          { noShowCount: 'desc' },
          { lastVisitAt: { sort: 'desc', nulls: 'last' } },
          { createdAt: 'desc' },
        ];
      case 'recent':
      default:
        return [{ lastVisitAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }];
    }
  }

  private mapClient(client: ClientWithPreferredStaff) {
    return {
      id: client.id,
      brandId: client.brandId,
      customerId: client.customerId,
      fullName: client.fullName,
      phone: client.phone,
      email: client.email,
      notes: client.notes,
      formulas: client.formulas,
      allergies: client.allergies,
      tags: client.tags,
      preferredStaffId: client.preferredStaffId,
      preferredStaff: client.preferredStaff
        ? {
            id: client.preferredStaff.id,
            fullName: client.preferredStaff.fullName,
            title: client.preferredStaff.title,
            branchId: client.preferredStaff.branchId,
            isActive: client.preferredStaff.deletedAt === null,
            avatarUrl: client.preferredStaff.avatar
              ? mediaUrl(client.preferredStaff.avatar.key)
              : null,
          }
        : null,
      isBlocked: client.isBlocked,
      blockReason: client.blockReason,
      totalVisits: client.totalVisits,
      noShowCount: client.noShowCount,
      totalSpent: Number(client.totalSpent),
      lastVisitAt: client.lastVisitAt,
      createdAt: client.createdAt,
      updatedAt: client.updatedAt,
    };
  }

  private isUniqueConstraintError(err: unknown): boolean {
    return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
  }
}
