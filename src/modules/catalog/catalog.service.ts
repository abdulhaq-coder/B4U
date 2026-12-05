import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MediaPurpose, PostStatus, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { mediaUrl } from '../../common/utils/media-url.util';
import { PrismaService } from '../../prisma/prisma.service';
import { MediaService } from '../media/media.service';
import { computeDiscountedPrice, formatDealSummary } from './catalog.util';
import { CreateDealDto } from './dto/create-deal.dto';
import { CreateServiceDto } from './dto/create-service.dto';
import { ListOwnerDealsQueryDto } from './dto/list-owner-deals-query.dto';
import { ListOwnerServicesQueryDto } from './dto/list-owner-services-query.dto';
import { UpdateBranchServiceDto } from './dto/update-branch-service.dto';
import { UpdateDealDto } from './dto/update-deal.dto';
import { UpdateServiceDto } from './dto/update-service.dto';

const OWNER_SERVICE_INCLUDE = {
  brand: { select: { currency: true } },
  category: { select: { id: true, name: true, slug: true, icon: true } },
  subcategory: { select: { id: true, name: true, slug: true, icon: true } },
  image: { select: { key: true } },
  _count: {
    select: {
      dealItems: { where: { deal: { isActive: true } } },
      posts: { where: { status: { not: PostStatus.REMOVED } } },
    },
  },
} as const satisfies Prisma.ServiceInclude;

type OwnerServiceRow = Prisma.ServiceGetPayload<{ include: typeof OWNER_SERVICE_INCLUDE }>;

const OWNER_DEAL_INCLUDE = {
  brand: { select: { currency: true } },
  image: { select: { key: true } },
  items: {
    orderBy: { sortOrder: 'asc' as const },
    include: {
      service: {
        select: {
          id: true,
          name: true,
          price: true,
          discountPercent: true,
          durationMin: true,
          isActive: true,
          image: { select: { key: true } },
        },
      },
    },
  },
  branches: {
    select: { branchId: true },
  },
  _count: {
    select: {
      posts: { where: { status: { not: PostStatus.REMOVED } } },
    },
  },
} as const satisfies Prisma.DealInclude;

type OwnerDealRow = Prisma.DealGetPayload<{ include: typeof OWNER_DEAL_INCLUDE }>;

@Injectable()
export class CatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
  ) {}

  // ---------------------------------------------------------------------------
  // Owner Services
  // ---------------------------------------------------------------------------

  async createService(ownerId: string, dto: CreateServiceDto) {
    const brand = await this.requireOwnerBrand(ownerId);
    await this.validateCategoryHierarchy(dto.categoryId, dto.subcategoryId ?? null);

    const serviceId = randomUUID();

    const created = await this.prisma.$transaction(async (tx) => {
      if (dto.imageId) {
        await this.media.claim(tx, {
          ids: [dto.imageId],
          ownerId,
          purpose: MediaPurpose.SERVICE_IMAGE,
          usedBy: `SERVICE:${serviceId}`,
        });
      }

      return tx.service.create({
        data: {
          id: serviceId,
          brandId: brand.id,
          categoryId: dto.categoryId,
          subcategoryId: dto.subcategoryId ?? null,
          name: dto.name,
          description: dto.description ?? null,
          price: dto.price,
          discountPercent: dto.discountPercent ?? 0,
          durationMin: dto.durationMin ?? 30,
          imageId: dto.imageId ?? null,
          sortOrder: dto.sortOrder ?? 0,
          isActive: dto.isActive ?? true,
        },
        include: OWNER_SERVICE_INCLUDE,
      });
    });

    return this.mapOwnerService(created);
  }

  async listOwnerServices(ownerId: string, query: ListOwnerServicesQueryDto) {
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

    const andConditions: Prisma.ServiceWhereInput[] = [];
    if (query.categoryId) {
      andConditions.push({
        OR: [{ categoryId: query.categoryId }, { subcategoryId: query.categoryId }],
      });
    }
    if (query.search) {
      andConditions.push({
        OR: [
          { name: { contains: query.search, mode: 'insensitive' } },
          { description: { contains: query.search, mode: 'insensitive' } },
        ],
      });
    }

    const where: Prisma.ServiceWhereInput = {
      brandId: brand.id,
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
      ...(andConditions.length ? { AND: andConditions } : {}),
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.service.count({ where }),
      this.prisma.service.findMany({
        where,
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: OWNER_SERVICE_INCLUDE,
      }),
    ]);

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => this.mapOwnerService(row)),
    };
  }

  async updateService(ownerId: string, id: string, dto: UpdateServiceDto) {
    const existing = await this.prisma.service.findUnique({
      where: { id },
      include: {
        brand: { select: { id: true, ownerId: true } },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'SERVICE_NOT_FOUND',
        message: 'Service not found',
      });
    }
    if (existing.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this service',
      });
    }

    const nextCategoryId = dto.categoryId ?? existing.categoryId;
    let nextSubcategoryId: string | null = existing.subcategoryId;

    if (dto.subcategoryId !== undefined) {
      nextSubcategoryId = dto.subcategoryId;
    } else if (dto.categoryId !== undefined && dto.categoryId !== existing.categoryId) {
      nextSubcategoryId = null;
    }

    if (dto.categoryId !== undefined || dto.subcategoryId !== undefined) {
      await this.validateCategoryHierarchy(nextCategoryId, nextSubcategoryId);
    }

    if (dto.isActive === false && existing.isActive) {
      const activeDealsCount = await this.prisma.dealService.count({
        where: { serviceId: id, deal: { isActive: true } },
      });
      if (activeDealsCount > 0) {
        throw new ConflictException({
          code: 'SERVICE_IN_ACTIVE_DEAL',
          message:
            'Cannot deactivate a service that is part of an active deal. Remove it from active deals or deactivate the deal first.',
        });
      }
    }

    if (dto.price !== undefined && dto.price < existing.price) {
      const activeDeals = await this.prisma.deal.findMany({
        where: {
          brandId: existing.brandId,
          isActive: true,
          items: { some: { serviceId: id } },
        },
        select: {
          id: true,
          name: true,
          discountedPrice: true,
          items: {
            select: {
              serviceId: true,
              service: { select: { price: true } },
            },
          },
        },
      });

      for (const deal of activeDeals) {
        const nextOriginalPrice = deal.items.reduce(
          (sum, item) => sum + (item.serviceId === id ? dto.price! : item.service.price),
          0,
        );
        if (deal.discountedPrice >= nextOriginalPrice) {
          throw new ConflictException({
            code: 'SERVICE_PRICE_CONFLICTS_WITH_ACTIVE_DEAL',
            message: `Cannot lower service price below active deal "${deal.name}" discounted price. Update or deactivate the deal first.`,
          });
        }
      }
    }

    const data: Prisma.ServiceUncheckedUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.price !== undefined) data.price = dto.price;
    if (dto.discountPercent !== undefined) data.discountPercent = dto.discountPercent;
    if (dto.durationMin !== undefined) data.durationMin = dto.durationMin;
    if (dto.categoryId !== undefined) data.categoryId = nextCategoryId;
    if (
      dto.subcategoryId !== undefined ||
      (dto.categoryId !== undefined && dto.categoryId !== existing.categoryId)
    ) {
      data.subcategoryId = nextSubcategoryId;
    }
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;

    const imageChanged = dto.imageId !== undefined && dto.imageId !== existing.imageId;
    if (imageChanged) {
      data.imageId = dto.imageId;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (imageChanged && dto.imageId) {
        await this.media.claim(tx, {
          ids: [dto.imageId],
          ownerId,
          purpose: MediaPurpose.SERVICE_IMAGE,
          usedBy: `SERVICE:${id}`,
        });
      }

      const saved = await tx.service.update({
        where: { id },
        data,
        include: OWNER_SERVICE_INCLUDE,
      });

      if (imageChanged && existing.imageId) {
        await this.media.release(tx, [existing.imageId]);
      }

      return saved;
    });

    return this.mapOwnerService(updated);
  }

  async deleteService(ownerId: string, id: string) {
    const existing = await this.prisma.service.findUnique({
      where: { id },
      include: {
        brand: { select: { ownerId: true } },
        _count: {
          select: {
            dealItems: { where: { deal: { isActive: true } } },
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'SERVICE_NOT_FOUND',
        message: 'Service not found',
      });
    }
    if (existing.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this service',
      });
    }
    if (existing._count.dealItems > 0) {
      throw new ConflictException({
        code: 'SERVICE_IN_ACTIVE_DEAL',
        message:
          'Cannot delete a service included in an active deal. Remove it from active deals or deactivate the deal first.',
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.service.delete({ where: { id } });
      if (existing.imageId) {
        await this.media.release(tx, [existing.imageId]);
      }
    });

    return {
      message: 'Service deleted successfully',
      id,
    };
  }

  async upsertBranchServiceOverride(
    ownerId: string,
    serviceId: string,
    branchId: string,
    dto: UpdateBranchServiceDto,
  ) {
    const [service, branch] = await Promise.all([
      this.prisma.service.findUnique({
        where: { id: serviceId },
        include: { brand: { select: { ownerId: true, currency: true } } },
      }),
      this.prisma.branch.findUnique({
        where: { id: branchId },
        include: { brand: { select: { ownerId: true } } },
      }),
    ]);

    if (!service) {
      throw new NotFoundException({
        code: 'SERVICE_NOT_FOUND',
        message: 'Service not found',
      });
    }
    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }
    if (
      service.brand.ownerId !== ownerId ||
      branch.brand.ownerId !== ownerId ||
      service.brandId !== branch.brandId
    ) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Both the service and branch must belong to your brand',
      });
    }

    const updateData: Prisma.BranchServiceUpdateInput = {};
    if (dto.priceOverride !== undefined) updateData.priceOverride = dto.priceOverride;
    if (dto.discountPercentOverride !== undefined) {
      updateData.discountPercentOverride = dto.discountPercentOverride;
    }
    if (dto.durationMinOverride !== undefined) {
      updateData.durationMinOverride = dto.durationMinOverride;
    }
    if (dto.isAvailable !== undefined) updateData.isAvailable = dto.isAvailable;

    const override = await this.prisma.branchService.upsert({
      where: { branchId_serviceId: { branchId, serviceId } },
      create: {
        branchId,
        serviceId,
        priceOverride: dto.priceOverride ?? null,
        discountPercentOverride: dto.discountPercentOverride ?? null,
        durationMinOverride: dto.durationMinOverride ?? null,
        isAvailable: dto.isAvailable ?? true,
      },
      update: updateData,
    });

    const effectivePrice = override.priceOverride ?? service.price;
    const effectiveDiscountPercent = override.discountPercentOverride ?? service.discountPercent;
    const effectiveDurationMin = override.durationMinOverride ?? service.durationMin;

    return {
      branchId: override.branchId,
      serviceId: override.serviceId,
      priceOverride: override.priceOverride,
      discountPercentOverride: override.discountPercentOverride,
      durationMinOverride: override.durationMinOverride,
      isAvailable: override.isAvailable,
      effective: {
        price: effectivePrice,
        discountPercent: effectiveDiscountPercent,
        discountedPrice: computeDiscountedPrice(effectivePrice, effectiveDiscountPercent),
        durationMin: effectiveDurationMin,
        currency: branch.currency || service.brand.currency,
      },
      updatedAt: override.updatedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Owner Deals
  // ---------------------------------------------------------------------------

  async createDeal(ownerId: string, dto: CreateDealDto) {
    const brand = await this.requireOwnerBrand(ownerId);

    const startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    this.validateDateRange(startsAt, endsAt);

    const services = await this.validateBrandServices(brand.id, dto.serviceIds);
    const originalPrice = services.reduce((sum, s) => sum + s.price, 0);
    if (dto.discountedPrice >= originalPrice) {
      throw new BadRequestException({
        code: 'INVALID_DEAL_PRICE',
        message: `Deal discountedPrice (${dto.discountedPrice}) must be lower than the combined price of included services (${originalPrice})`,
      });
    }

    if (dto.branchIds?.length) {
      await this.validateBrandBranches(brand.id, dto.branchIds);
    }

    const dealId = randomUUID();

    await this.prisma.$transaction(async (tx) => {
      if (dto.imageId) {
        await this.media.claim(tx, {
          ids: [dto.imageId],
          ownerId,
          purpose: MediaPurpose.DEAL_IMAGE,
          usedBy: `DEAL:${dealId}`,
        });
      }

      await tx.deal.create({
        data: {
          id: dealId,
          brandId: brand.id,
          name: dto.name,
          description: dto.description ?? null,
          discountedPrice: dto.discountedPrice,
          imageId: dto.imageId ?? null,
          isFeatured: dto.isFeatured ?? false,
          startsAt,
          endsAt,
          sortOrder: dto.sortOrder ?? 0,
          isActive: dto.isActive ?? true,
        },
      });

      await tx.dealService.createMany({
        data: dto.serviceIds.map((serviceId, idx) => ({
          dealId,
          serviceId,
          sortOrder: idx,
        })),
      });

      if (dto.branchIds?.length) {
        await tx.dealBranch.createMany({
          data: dto.branchIds.map((branchId) => ({
            dealId,
            branchId,
          })),
        });
      }
    });

    const fullDeal = await this.prisma.deal.findUniqueOrThrow({
      where: { id: dealId },
      include: OWNER_DEAL_INCLUDE,
    });

    return this.mapOwnerDeal(fullDeal);
  }

  async listOwnerDeals(ownerId: string, query: ListOwnerDealsQueryDto) {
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

    const where: Prisma.DealWhereInput = {
      brandId: brand.id,
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
      ...(query.isFeatured !== undefined ? { isFeatured: query.isFeatured } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { description: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.deal.count({ where }),
      this.prisma.deal.findMany({
        where,
        orderBy: [{ isFeatured: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: OWNER_DEAL_INCLUDE,
      }),
    ]);

    return {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      data: rows.map((row) => this.mapOwnerDeal(row)),
    };
  }

  async updateDeal(ownerId: string, id: string, dto: UpdateDealDto) {
    const existing = await this.prisma.deal.findUnique({
      where: { id },
      include: {
        brand: { select: { id: true, ownerId: true } },
        items: {
          include: {
            service: { select: { id: true, price: true, isActive: true } },
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'DEAL_NOT_FOUND',
        message: 'Deal not found',
      });
    }
    if (existing.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this deal',
      });
    }

    const nextStartsAt =
      dto.startsAt === undefined
        ? existing.startsAt
        : dto.startsAt === null
          ? null
          : new Date(dto.startsAt);
    const nextEndsAt =
      dto.endsAt === undefined
        ? existing.endsAt
        : dto.endsAt === null
          ? null
          : new Date(dto.endsAt);
    this.validateDateRange(nextStartsAt, nextEndsAt);

    const nextIsActive = dto.isActive ?? existing.isActive;

    let originalPrice: number;
    if (dto.serviceIds !== undefined) {
      const nextServices = await this.validateBrandServices(existing.brandId, dto.serviceIds);
      originalPrice = nextServices.reduce((sum, s) => sum + s.price, 0);
    } else {
      if (nextIsActive && existing.items.some((item) => !item.service.isActive)) {
        throw new BadRequestException({
          code: 'INVALID_SERVICE',
          message: 'Cannot activate a deal containing inactive services',
        });
      }
      originalPrice = existing.items.reduce((sum, item) => sum + item.service.price, 0);
    }

    const nextDiscountedPrice = dto.discountedPrice ?? existing.discountedPrice;
    if (nextIsActive && nextDiscountedPrice >= originalPrice) {
      throw new BadRequestException({
        code: 'INVALID_DEAL_PRICE',
        message: `Deal discountedPrice (${nextDiscountedPrice}) must be lower than the combined price of included services (${originalPrice})`,
      });
    }

    if (dto.branchIds !== undefined && dto.branchIds.length > 0) {
      await this.validateBrandBranches(existing.brandId, dto.branchIds);
    }

    const data: Prisma.DealUncheckedUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.discountedPrice !== undefined) data.discountedPrice = dto.discountedPrice;
    if (dto.isFeatured !== undefined) data.isFeatured = dto.isFeatured;
    if (dto.startsAt !== undefined) data.startsAt = nextStartsAt;
    if (dto.endsAt !== undefined) data.endsAt = nextEndsAt;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;

    const imageChanged = dto.imageId !== undefined && dto.imageId !== existing.imageId;
    if (imageChanged) {
      data.imageId = dto.imageId;
    }

    await this.prisma.$transaction(async (tx) => {
      if (imageChanged && dto.imageId) {
        await this.media.claim(tx, {
          ids: [dto.imageId],
          ownerId,
          purpose: MediaPurpose.DEAL_IMAGE,
          usedBy: `DEAL:${id}`,
        });
      }

      if (Object.keys(data).length > 0) {
        await tx.deal.update({
          where: { id },
          data,
        });
      }

      if (dto.serviceIds !== undefined) {
        await tx.dealService.deleteMany({ where: { dealId: id } });
        await tx.dealService.createMany({
          data: dto.serviceIds.map((serviceId, idx) => ({
            dealId: id,
            serviceId,
            sortOrder: idx,
          })),
        });
      }

      if (dto.branchIds !== undefined) {
        await tx.dealBranch.deleteMany({ where: { dealId: id } });
        if (dto.branchIds.length > 0) {
          await tx.dealBranch.createMany({
            data: dto.branchIds.map((branchId) => ({
              dealId: id,
              branchId,
            })),
          });
        }
      }

      if (imageChanged && existing.imageId) {
        await this.media.release(tx, [existing.imageId]);
      }
    });

    const refreshed = await this.prisma.deal.findUniqueOrThrow({
      where: { id },
      include: OWNER_DEAL_INCLUDE,
    });

    return this.mapOwnerDeal(refreshed);
  }

  async deleteDeal(ownerId: string, id: string) {
    const existing = await this.prisma.deal.findUnique({
      where: { id },
      include: {
        brand: { select: { ownerId: true } },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'DEAL_NOT_FOUND',
        message: 'Deal not found',
      });
    }
    if (existing.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this deal',
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.deal.delete({ where: { id } });
      if (existing.imageId) {
        await this.media.release(tx, [existing.imageId]);
      }
    });

    return {
      message: 'Deal deleted successfully',
      id,
    };
  }

  // ---------------------------------------------------------------------------
  // Private Helpers & Mappers
  // ---------------------------------------------------------------------------

  private async requireOwnerBrand(ownerId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true, currency: true },
    });

    if (!brand) {
      throw new BadRequestException({
        code: 'BRAND_NOT_FOUND',
        message: 'Please complete Step 1 salon onboarding before managing services or deals',
      });
    }

    return brand;
  }

  private async validateCategoryHierarchy(categoryId: string, subcategoryId: string | null) {
    const category = await this.prisma.serviceCategory.findUnique({
      where: { id: categoryId },
      select: { id: true, isActive: true, parentId: true },
    });

    if (!category || !category.isActive || category.parentId !== null) {
      throw new BadRequestException({
        code: 'INVALID_CATEGORY',
        message: 'categoryId must reference an active top-level service category',
      });
    }

    if (subcategoryId) {
      const subcategory = await this.prisma.serviceCategory.findUnique({
        where: { id: subcategoryId },
        select: { id: true, isActive: true, parentId: true },
      });

      if (!subcategory || !subcategory.isActive || subcategory.parentId !== categoryId) {
        throw new BadRequestException({
          code: 'INVALID_SUBCATEGORY',
          message: 'subcategoryId must reference an active subcategory belonging to categoryId',
        });
      }
    }
  }

  private validateDateRange(startsAt: Date | null, endsAt: Date | null) {
    if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: 'endsAt must be strictly after startsAt',
      });
    }
  }

  private async validateBrandServices(brandId: string, serviceIds: string[]) {
    const uniqueIds = [...new Set(serviceIds)];
    const services = await this.prisma.service.findMany({
      where: { id: { in: uniqueIds }, brandId, isActive: true },
      select: { id: true, price: true },
    });

    if (services.length !== uniqueIds.length) {
      throw new BadRequestException({
        code: 'INVALID_SERVICE',
        message:
          'One or more selected services are invalid, inactive, or do not belong to your brand',
      });
    }

    return services;
  }

  private async validateBrandBranches(brandId: string, branchIds: string[]) {
    const branches = await this.prisma.branch.findMany({
      where: { id: { in: branchIds }, brandId },
      select: { id: true },
    });

    if (branches.length !== branchIds.length) {
      throw new BadRequestException({
        code: 'INVALID_BRANCHES',
        message: 'All branchIds must reference branches belonging to your brand',
      });
    }
  }

  private mapOwnerService(row: OwnerServiceRow) {
    return {
      id: row.id,
      brandId: row.brandId,
      name: row.name,
      description: row.description,
      price: row.price,
      discountPercent: row.discountPercent,
      discountedPrice: computeDiscountedPrice(row.price, row.discountPercent),
      currency: row.brand.currency,
      durationMin: row.durationMin,
      category: row.category,
      subcategory: row.subcategory,
      imageId: row.imageId,
      imageUrl: row.image ? mediaUrl(row.image.key) : null,
      sortOrder: row.sortOrder,
      isActive: row.isActive,
      activeDealsCount: row._count.dealItems,
      postsCount: row._count.posts,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapOwnerDeal(row: OwnerDealRow) {
    const services = row.items.map((item) => ({
      id: item.service.id,
      name: item.service.name,
      price: item.service.price,
      discountPercent: item.service.discountPercent,
      discountedPrice: computeDiscountedPrice(item.service.price, item.service.discountPercent),
      durationMin: item.service.durationMin,
      isActive: item.service.isActive,
      imageUrl: item.service.image ? mediaUrl(item.service.image.key) : null,
      sortOrder: item.sortOrder,
    }));

    const pricing = formatDealSummary(
      { description: row.description, discountedPrice: row.discountedPrice },
      services,
    );

    return {
      id: row.id,
      brandId: row.brandId,
      name: row.name,
      description: pricing.description,
      rawDescription: row.description,
      originalPrice: pricing.originalPrice,
      discountedPrice: pricing.discountedPrice,
      savingsAmount: pricing.savingsAmount,
      savingsPercent: pricing.savingsPercent,
      totalDurationMin: pricing.totalDurationMin,
      currency: row.brand.currency,
      imageId: row.imageId,
      imageUrl: row.image ? mediaUrl(row.image.key) : null,
      isFeatured: row.isFeatured,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      sortOrder: row.sortOrder,
      isActive: row.isActive,
      services,
      branchIds: row.branches.map((b) => b.branchId),
      postsCount: row._count.posts,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
