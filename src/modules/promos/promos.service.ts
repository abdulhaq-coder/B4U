import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BookingStatus,
  BranchStatus,
  Prisma,
  PromoCode,
  PromoDiscountType,
  Role,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { CreatePromoDto } from './dto/create-promo.dto';
import { ListPromosQueryDto } from './dto/list-promos-query.dto';
import { UpdatePromoDto } from './dto/update-promo.dto';
import { ValidatePromoDto } from './dto/validate-promo.dto';

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

@Injectable()
export class PromosService {
  constructor(private readonly prisma: PrismaService) {}

  async createPromo(ownerId: string, dto: CreatePromoDto) {
    const brand = await this.resolveOwnerBrand(ownerId);

    this.validateDiscountConfig(dto.discountType, dto.discountValue);

    const startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    this.validateDateWindow(startsAt, expiresAt);

    if (dto.branchId) {
      await this.assertBranchOwnedByBrand(brand.id, dto.branchId);
    }

    const normalizedCode = dto.code.trim().toUpperCase();
    const existing = await this.prisma.promoCode.findUnique({
      where: { brandId_code: { brandId: brand.id, code: normalizedCode } },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException({
        code: 'PROMO_CODE_EXISTS',
        message: `Promo code "${normalizedCode}" already exists for your salon brand`,
      });
    }

    try {
      const created = await this.prisma.promoCode.create({
        data: {
          brandId: brand.id,
          branchId: dto.branchId ?? null,
          code: normalizedCode,
          title: dto.title.trim(),
          description: dto.description ?? null,
          discountType: dto.discountType,
          discountValue: dto.discountValue,
          minOrderAmount: dto.minOrderAmount ?? 0,
          maxDiscountAmount: dto.maxDiscountAmount ?? null,
          maxUses: dto.maxUses ?? null,
          maxUsesPerCustomer: dto.maxUsesPerCustomer ?? 1,
          startsAt,
          expiresAt,
          isActive: dto.isActive ?? true,
        },
      });

      return this.mapPromo(created);
    } catch (err) {
      if (this.isUniqueConstraintError(err)) {
        throw new ConflictException({
          code: 'PROMO_CODE_EXISTS',
          message: `Promo code "${normalizedCode}" already exists for your salon brand`,
        });
      }
      throw err;
    }
  }

  async listPromos(ownerId: string, query: ListPromosQueryDto) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true },
    });

    if (!brand) {
      return {
        total: 0,
        page: query.page,
        limit: query.limit,
        totalPages: 0,
        data: [],
      };
    }

    if (query.branchId) {
      await this.assertBranchOwnedByBrand(brand.id, query.branchId);
    }

    const now = new Date();
    const where: Prisma.PromoCodeWhereInput = {
      brandId: brand.id,
      ...(query.branchId ? { branchId: query.branchId } : {}),
      ...(query.activeOnly
        ? {
            isActive: true,
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          }
        : {}),
    };

    const [total, rows] = await Promise.all([
      this.prisma.promoCode.count({ where }),
      this.prisma.promoCode.findMany({
        where,
        orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
      }),
    ]);

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => this.mapPromo(row)),
    };
  }

  async updatePromo(ownerId: string, promoId: string, dto: UpdatePromoDto) {
    const existing = await this.findPromoForOwner(ownerId, promoId);

    const nextDiscountType = dto.discountType ?? existing.discountType;
    const nextDiscountValue =
      dto.discountValue !== undefined ? dto.discountValue : Number(existing.discountValue);
    this.validateDiscountConfig(nextDiscountType, nextDiscountValue);

    const nextStartsAt =
      dto.startsAt !== undefined ? (dto.startsAt ? new Date(dto.startsAt) : null) : existing.startsAt;
    const nextExpiresAt =
      dto.expiresAt !== undefined
        ? dto.expiresAt
          ? new Date(dto.expiresAt)
          : null
        : existing.expiresAt;
    this.validateDateWindow(nextStartsAt, nextExpiresAt);

    if (dto.branchId !== undefined && dto.branchId !== null) {
      await this.assertBranchOwnedByBrand(existing.brandId, dto.branchId);
    }

    const normalizedCode = dto.code ? dto.code.trim().toUpperCase() : undefined;
    if (normalizedCode && normalizedCode !== existing.code) {
      const duplicate = await this.prisma.promoCode.findUnique({
        where: { brandId_code: { brandId: existing.brandId, code: normalizedCode } },
        select: { id: true },
      });
      if (duplicate) {
        throw new ConflictException({
          code: 'PROMO_CODE_EXISTS',
          message: `Promo code "${normalizedCode}" already exists for your salon brand`,
        });
      }
    }

    try {
      const updated = await this.prisma.promoCode.update({
        where: { id: existing.id },
        data: {
          ...(normalizedCode !== undefined ? { code: normalizedCode } : {}),
          ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
          ...(dto.description !== undefined ? { description: dto.description } : {}),
          ...(dto.discountType !== undefined ? { discountType: dto.discountType } : {}),
          ...(dto.discountValue !== undefined ? { discountValue: dto.discountValue } : {}),
          ...(dto.minOrderAmount !== undefined ? { minOrderAmount: dto.minOrderAmount } : {}),
          ...(dto.maxDiscountAmount !== undefined
            ? { maxDiscountAmount: dto.maxDiscountAmount }
            : {}),
          ...(dto.maxUses !== undefined ? { maxUses: dto.maxUses } : {}),
          ...(dto.maxUsesPerCustomer !== undefined
            ? { maxUsesPerCustomer: dto.maxUsesPerCustomer }
            : {}),
          ...(dto.startsAt !== undefined ? { startsAt: nextStartsAt } : {}),
          ...(dto.expiresAt !== undefined ? { expiresAt: nextExpiresAt } : {}),
          ...(dto.branchId !== undefined ? { branchId: dto.branchId } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
      });

      return this.mapPromo(updated);
    } catch (err) {
      if (this.isUniqueConstraintError(err)) {
        throw new ConflictException({
          code: 'PROMO_CODE_EXISTS',
          message: `Promo code "${normalizedCode}" already exists for your salon brand`,
        });
      }
      throw err;
    }
  }

  async deletePromo(ownerId: string, promoId: string) {
    const existing = await this.findPromoForOwner(ownerId, promoId);

    if (existing.usedCount > 0) {
      await this.prisma.promoCode.update({
        where: { id: existing.id },
        data: { isActive: false },
      });

      return {
        id: existing.id,
        deleted: false,
        deactivated: true,
        message: 'Promo code has past redemptions and was deactivated to preserve booking audit trail',
      };
    }

    await this.prisma.promoCode.delete({ where: { id: existing.id } });

    return {
      id: existing.id,
      deleted: true,
      deactivated: false,
      message: 'Promo code deleted permanently',
    };
  }

  async validatePromoForBranch(branchId: string, dto: ValidatePromoDto, viewer?: AuthUser) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        id: true,
        brandId: true,
        status: true,
      },
    });

    if (!branch || branch.status !== BranchStatus.APPROVED) {
      throw new NotFoundException({
        code: 'SALON_NOT_FOUND',
        message: 'Salon branch not found',
      });
    }

    const customerId = viewer?.role === Role.CUSTOMER ? viewer.id : null;
    const { promo, discountAmount, finalAmount } = await this.evaluatePromo(this.prisma, {
      brandId: branch.brandId,
      branchId: branch.id,
      code: dto.code,
      orderAmount: dto.orderAmount,
      customerId,
    });

    return {
      valid: true,
      promo: {
        id: promo.id,
        code: promo.code,
        title: promo.title,
        discountType: promo.discountType,
        discountValue: Number(promo.discountValue),
      },
      orderAmount: round2(dto.orderAmount),
      discountAmount,
      finalAmount,
    };
  }

  // ---------------------------------------------------------------------------
  // Atomic Checkout Redemption Helper (Exported for BookingsService)
  // ---------------------------------------------------------------------------

  async redeemPromoInTx(
    tx: Prisma.TransactionClient,
    input: {
      brandId: string;
      branchId: string;
      code: string;
      orderAmount: number;
      customerId?: string | null;
    },
  ): Promise<{
    promoId: string;
    code: string;
    discountAmount: number;
    finalAmount: number;
  }> {
    if (input.customerId) {
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${input.customerId} FOR UPDATE`;
    }

    const { promo, discountAmount, finalAmount } = await this.evaluatePromo(tx, input);

    if (promo.maxUses !== null) {
      const updated = await tx.promoCode.updateMany({
        where: {
          id: promo.id,
          isActive: true,
          usedCount: { lt: promo.maxUses },
        },
        data: { usedCount: { increment: 1 } },
      });

      if (updated.count === 0) {
        throw new ConflictException({
          code: 'PROMO_EXHAUSTED',
          message: 'Promo code usage limit has been reached',
        });
      }
    } else {
      const updated = await tx.promoCode.updateMany({
        where: {
          id: promo.id,
          isActive: true,
        },
        data: { usedCount: { increment: 1 } },
      });

      if (updated.count === 0) {
        throw new BadRequestException({
          code: 'PROMO_INACTIVE',
          message: 'This promo code is no longer active',
        });
      }
    }

    return {
      promoId: promo.id,
      code: promo.code,
      discountAmount,
      finalAmount,
    };
  }

  // ---------------------------------------------------------------------------
  // Private Helpers
  // ---------------------------------------------------------------------------

  private async evaluatePromo(
    db: PrismaService | Prisma.TransactionClient,
    input: {
      brandId: string;
      branchId: string;
      code: string;
      orderAmount: number;
      customerId?: string | null;
      now?: Date;
    },
  ): Promise<{ promo: PromoCode; discountAmount: number; finalAmount: number }> {
    const now = input.now ?? new Date();
    const normalizedCode = input.code.trim().toUpperCase();

    const promo = await db.promoCode.findUnique({
      where: { brandId_code: { brandId: input.brandId, code: normalizedCode } },
    });

    if (!promo) {
      throw new NotFoundException({
        code: 'PROMO_NOT_FOUND',
        message: 'Promo code not found',
      });
    }
    if (promo.branchId !== null && promo.branchId !== input.branchId) {
      throw new BadRequestException({
        code: 'PROMO_NOT_VALID_FOR_BRANCH',
        message: 'This promo code is not valid at the selected branch',
      });
    }
    if (!promo.isActive) {
      throw new BadRequestException({
        code: 'PROMO_INACTIVE',
        message: 'This promo code is no longer active',
      });
    }
    if (promo.startsAt && promo.startsAt > now) {
      throw new BadRequestException({
        code: 'PROMO_NOT_STARTED',
        message: 'This promo code is not active yet',
      });
    }
    if (promo.expiresAt && promo.expiresAt <= now) {
      throw new BadRequestException({
        code: 'PROMO_EXPIRED',
        message: 'This promo code has expired',
      });
    }

    const minOrderAmount = Number(promo.minOrderAmount);
    if (input.orderAmount < minOrderAmount) {
      throw new BadRequestException({
        code: 'PROMO_MIN_ORDER_NOT_MET',
        message: `Minimum order amount of ${minOrderAmount} is required to use this promo code`,
      });
    }

    if (promo.maxUses !== null && promo.usedCount >= promo.maxUses) {
      throw new ConflictException({
        code: 'PROMO_EXHAUSTED',
        message: 'Promo code usage limit has been reached',
      });
    }

    if (input.customerId) {
      const customerUses = await db.booking.count({
        where: {
          promoCodeId: promo.id,
          customerId: input.customerId,
          status: { not: BookingStatus.CANCELLED },
        },
      });
      if (customerUses >= promo.maxUsesPerCustomer) {
        throw new ConflictException({
          code: 'PROMO_CUSTOMER_LIMIT_REACHED',
          message: 'You have already reached the usage limit for this promo code',
        });
      }
    }

    const { discountAmount, finalAmount } = this.computeDiscount(promo, input.orderAmount);
    return { promo, discountAmount, finalAmount };
  }

  private computeDiscount(promo: PromoCode, orderAmount: number) {
    const discountValue = Number(promo.discountValue);
    let rawDiscount: number;

    if (promo.discountType === PromoDiscountType.PERCENTAGE) {
      rawDiscount = (orderAmount * discountValue) / 100;
      if (promo.maxDiscountAmount !== null) {
        rawDiscount = Math.min(rawDiscount, Number(promo.maxDiscountAmount));
      }
    } else {
      rawDiscount = discountValue;
    }

    const discountAmount = round2(Math.max(0, Math.min(orderAmount, rawDiscount)));
    const finalAmount = round2(Math.max(0, orderAmount - discountAmount));

    return { discountAmount, finalAmount };
  }

  private validateDiscountConfig(discountType: PromoDiscountType, discountValue: number) {
    if (discountValue <= 0) {
      throw new BadRequestException({
        code: 'INVALID_DISCOUNT_VALUE',
        message: 'discountValue must be greater than 0',
      });
    }
    if (discountType === PromoDiscountType.PERCENTAGE && discountValue > 100) {
      throw new BadRequestException({
        code: 'INVALID_DISCOUNT_VALUE',
        message: 'Percentage discountValue cannot exceed 100',
      });
    }
  }

  private validateDateWindow(startsAt: Date | null, expiresAt: Date | null) {
    if (startsAt && Number.isNaN(startsAt.getTime())) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'startsAt must be a valid ISO-8601 timestamp',
      });
    }
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'expiresAt must be a valid ISO-8601 timestamp',
      });
    }
    if (startsAt && expiresAt && startsAt >= expiresAt) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: 'startsAt must be strictly earlier than expiresAt',
      });
    }
  }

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

  private async assertBranchOwnedByBrand(brandId: string, branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { id: true, brandId: true },
    });
    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }
    if (branch.brandId !== brandId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this branch',
      });
    }
  }

  private async findPromoForOwner(ownerId: string, promoId: string) {
    const promo = await this.prisma.promoCode.findUnique({
      where: { id: promoId },
      include: {
        brand: { select: { ownerId: true } },
      },
    });
    if (!promo) {
      throw new NotFoundException({
        code: 'PROMO_NOT_FOUND',
        message: 'Promo code not found',
      });
    }
    if (promo.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this promo code',
      });
    }
    return promo;
  }

  private mapPromo(promo: PromoCode) {
    return {
      id: promo.id,
      brandId: promo.brandId,
      branchId: promo.branchId,
      code: promo.code,
      title: promo.title,
      description: promo.description,
      discountType: promo.discountType,
      discountValue: Number(promo.discountValue),
      minOrderAmount: Number(promo.minOrderAmount),
      maxDiscountAmount: promo.maxDiscountAmount !== null ? Number(promo.maxDiscountAmount) : null,
      maxUses: promo.maxUses,
      maxUsesPerCustomer: promo.maxUsesPerCustomer,
      usedCount: promo.usedCount,
      startsAt: promo.startsAt,
      expiresAt: promo.expiresAt,
      isActive: promo.isActive,
      createdAt: promo.createdAt,
      updatedAt: promo.updatedAt,
    };
  }

  private isUniqueConstraintError(err: unknown): boolean {
    return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
  }
}
