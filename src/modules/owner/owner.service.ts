import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BranchStatus,
  MediaPurpose,
  Weekday,
} from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { toE164 } from '../../common/utils/phone.util';
import { formatSalonAudience } from '../../common/utils/salon-audience.util';
import {
  formatMinutesToTime,
  isValidIanaTimezone,
  parseTimeToMinutes,
} from '../../common/utils/time.util';
import { LocationsService } from '../locations/locations.service';
import { MediaService } from '../media/media.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateBranchDto } from './dto/create-branch.dto';
import { Step1OnboardingDto } from './dto/step1-onboarding.dto';
import { Step3HoursDto } from './dto/step3-hours.dto';
import { UpdateBranchDto } from './dto/update-branch.dto';
import { UpdateBrandDto } from './dto/update-brand.dto';

@Injectable()
export class OwnerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly locations: LocationsService,
    private readonly media: MediaService,
  ) {}

  /** Onboarding state machine for owner */
  async getOnboardingState(ownerId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      include: {
        logo: { select: { id: true, key: true } },
        branches: {
          orderBy: { createdAt: 'asc' },
          take: 1,
          include: {
            images: {
              orderBy: { sortOrder: 'asc' },
              include: { media: { select: { id: true, key: true } } },
            },
            hours: { orderBy: { day: 'asc' } },
          },
        },
      },
    });

    if (!brand) {
      return {
        hasBrand: false,
        brand: null,
        activeBranch: null,
        currentStep: 1,
        canSubmit: false,
      };
    }

    const firstBranch = brand.branches[0] ?? null;

    let currentStep = 1;
    let canSubmit = false;

    if (firstBranch) {
      if (!firstBranch.step1CompletedAt) currentStep = 1;
      else if (!firstBranch.step3CompletedAt) currentStep = 3;
      else {
        currentStep = 4; // Ready to submit or submitted
        canSubmit = firstBranch.status === BranchStatus.DRAFT || firstBranch.status === BranchStatus.REJECTED;
      }
    }

    return {
      hasBrand: true,
      brand: {
        id: brand.id,
        name: brand.name,
        bio: brand.bio,
        logoUrl: brand.logo ? mediaUrl(brand.logo.key) : null,
        verifiedAt: brand.verifiedAt,
        isTrusted: brand.isTrusted,
        branchLimit: brand.branchLimit,
      },
      activeBranch: firstBranch
        ? {
            id: firstBranch.id,
            name: firstBranch.name,
            phone: firstBranch.phone,
            addressLine: firstBranch.addressLine,
            cityId: firstBranch.cityId,
            ...formatSalonAudience(firstBranch.type),
            timezone: firstBranch.timezone,
            status: firstBranch.status,
            rejectionReason: firstBranch.rejectionReason,
            step1CompletedAt: firstBranch.step1CompletedAt,
            step3CompletedAt: firstBranch.step3CompletedAt,
            submittedAt: firstBranch.submittedAt,
            images: firstBranch.images.map((img) => ({
              id: img.media.id,
              url: mediaUrl(img.media.key),
              sortOrder: img.sortOrder,
            })),
            hours: this.formatBranchHours(firstBranch.hours),
          }
        : null,
      currentStep,
      canSubmit,
    };
  }

  /** Step 1: Save Brand and First Branch with 1 to 3 images */
  async saveStep1(ownerId: string, dto: Step1OnboardingDto) {
    const city = await this.locations.findCity(dto.cityId);
    if (!city) {
      throw new BadRequestException({
        code: 'CITY_NOT_FOUND',
        message: 'City not found. Please fetch a valid cityId from GET /api/v1/locations/cities',
      });
    }
    if (!city.isActive) {
      throw new BadRequestException({
        code: 'CITY_INACTIVE',
        message: 'Selected city is currently inactive',
      });
    }

    const phone = toE164(dto.phone, city.countryCode.trim().toUpperCase());
    if (!phone) throw new BadRequestException('Invalid branch phone number');

    if (dto.timezone !== undefined) {
      this.assertValidTimezone(dto.timezone);
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Check existing Brand & First Branch lock before overwriting
      let brand = await tx.brand.findUnique({ where: { ownerId } });
      const existingBranch = brand
        ? await tx.branch.findFirst({
            where: { brandId: brand.id },
            orderBy: { createdAt: 'asc' },
            include: { images: { select: { mediaId: true } } },
          })
        : null;

      if (
        existingBranch &&
        existingBranch.status !== BranchStatus.DRAFT &&
        existingBranch.status !== BranchStatus.REJECTED
      ) {
        throw new ConflictException({
          code: 'BRANCH_LOCKED',
          message: 'Cannot overwrite onboarding details while branch is pending, approved, or suspended',
        });
      }

      const oldLogoId = brand?.logoId ?? null;
      const oldImageIds = existingBranch ? existingBranch.images.map((img) => img.mediaId) : [];

      if (brand) {
        brand = await tx.brand.update({
          where: { id: brand.id },
          data: {
            name: dto.brandName,
            bio: dto.brandBio,
            logoId: dto.brandLogoId,
          },
        });
      } else {
        brand = await tx.brand.create({
          data: {
            ownerId,
            name: dto.brandName,
            bio: dto.brandBio,
            logoId: dto.brandLogoId,
          },
        });
      }

      // Claim brand logo if supplied and release previous logo if replaced
      if (dto.brandLogoId) {
        await this.media.claim(tx, {
          ids: [dto.brandLogoId],
          ownerId,
          purpose: MediaPurpose.BRAND_LOGO,
          usedBy: `BRAND:${brand.id}`,
        });
        if (oldLogoId && oldLogoId !== dto.brandLogoId) {
          await this.media.release(tx, [oldLogoId]);
        }
      }

      // 2. Update or create First Branch
      const branchData = {
        name: dto.branchName || null,
        phone,
        addressLine: dto.addressLine,
        cityId: dto.cityId,
        latitude: dto.latitude,
        longitude: dto.longitude,
        type: dto.type,
        ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
        step1CompletedAt: new Date(),
      };

      const branch = existingBranch
        ? await tx.branch.update({
            where: { id: existingBranch.id },
            data: branchData,
          })
        : await tx.branch.create({
            data: {
              brandId: brand.id,
              ...branchData,
            },
          });

      // 3. Claim and link Branch Images (0 = cover)
      await this.media.claim(tx, {
        ids: dto.imageIds,
        ownerId,
        purpose: MediaPurpose.BRANCH_IMAGE,
        usedBy: `BRANCH:${branch.id}`,
      });

      // Clear existing images, batch insert newly ordered ones, and release removed media
      await tx.branchImage.deleteMany({ where: { branchId: branch.id } });
      await tx.branchImage.createMany({
        data: dto.imageIds.map((mediaId, sortOrder) => ({
          branchId: branch.id,
          mediaId,
          sortOrder,
        })),
      });

      const nextImageIds = new Set(dto.imageIds);
      const removedMediaIds = oldImageIds.filter((id) => !nextImageIds.has(id));
      if (removedMediaIds.length > 0) {
        await this.media.release(tx, removedMediaIds);
      }

      return {
        message: 'Step 1 saved successfully',
        brandId: brand.id,
        branchId: branch.id,
        timezone: branch.timezone,
        nextStep: 'STEP_3_HOURS',
      };
    });
  }

  /** Step 3: Operating Hours */
  async saveStep3Hours(ownerId: string, branchId: string, dto: Step3HoursDto) {
    const branch = await this.assertBranchOwner(ownerId, branchId);

    if (dto.timezone !== undefined) {
      this.assertValidTimezone(dto.timezone);
    }

    const days = dto.hours.map((h) => h.day);
    if (new Set(days).size !== days.length) {
      throw new BadRequestException({
        code: 'DUPLICATE_WEEKDAY',
        message: 'Duplicate weekday entries are not allowed',
      });
    }

    const parsedHours = dto.hours.map((h) => {
      const opensAtMin = parseTimeToMinutes(h.opensAt, false);
      const closesAtMin = parseTimeToMinutes(h.closesAt, true);
      if (opensAtMin === null || closesAtMin === null) {
        throw new BadRequestException({
          code: 'INVALID_TIME_FORMAT',
          message: `Invalid operating time format on ${h.day}. Use 24-hour HH:mm format (opensAt 00:00 to 23:59, closesAt 00:01 to 24:00)`,
        });
      }
      if (closesAtMin <= opensAtMin) {
        throw new BadRequestException({
          code: 'INVALID_OPERATING_HOURS',
          message: `closesAt (${h.closesAt}) must be later than opensAt (${h.opensAt}) on ${h.day}`,
        });
      }
      return {
        day: h.day,
        opensAtMin,
        closesAtMin,
      };
    });

    const updatedBranch = await this.prisma.$transaction(async (tx) => {
      await tx.branchHours.deleteMany({ where: { branchId: branch.id } });

      await tx.branchHours.createMany({
        data: parsedHours.map((h) => ({
          branchId: branch.id,
          day: h.day,
          opensAtMin: h.opensAtMin,
          closesAtMin: h.closesAtMin,
        })),
      });

      return tx.branch.update({
        where: { id: branch.id },
        data: {
          step3CompletedAt: new Date(),
          ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
        },
        select: {
          timezone: true,
          status: true,
          step1CompletedAt: true,
        },
      });
    });

    const canSubmit =
      Boolean(updatedBranch.step1CompletedAt) &&
      (updatedBranch.status === BranchStatus.DRAFT ||
        updatedBranch.status === BranchStatus.REJECTED);

    return {
      message: 'Operating hours saved successfully',
      branchId: branch.id,
      timezone: updatedBranch.timezone,
      hours: this.formatBranchHours(parsedHours),
      canSubmit,
    };
  }

  /** Submit branch for admin approval (or auto-approve if brand is trusted) */
  async submitForApproval(ownerId: string, branchId: string) {
    const branch = await this.assertBranchOwner(ownerId, branchId);

    if (branch.status !== BranchStatus.DRAFT && branch.status !== BranchStatus.REJECTED) {
      throw new ConflictException({
        code: 'INVALID_BRANCH_STATUS',
        message: `Cannot submit branch with status ${branch.status}`,
      });
    }

    if (!branch.step1CompletedAt) {
      throw new BadRequestException('Please complete Step 1 (Brand & Location) before submitting');
    }
    if (!branch.step3CompletedAt) {
      throw new BadRequestException('Please configure Step 3 (Operating Hours) before submitting');
    }

    const imageCount = await this.prisma.branchImage.count({ where: { branchId: branch.id } });
    if (imageCount < 1) {
      throw new BadRequestException('At least 1 branch photo is required');
    }

    const brand = await this.prisma.brand.findUnique({ where: { id: branch.brandId } });
    const isTrusted = brand?.isTrusted === true;

    const newStatus = isTrusted ? BranchStatus.APPROVED : BranchStatus.PENDING_APPROVAL;
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.branch.update({
        where: { id: branch.id },
        data: {
          status: newStatus,
          submittedAt: now,
          approvedAt: isTrusted ? now : null,
          rejectionReason: null,
        },
      });

      if (isTrusted && !brand?.verifiedAt) {
        await tx.brand.update({ where: { id: brand!.id }, data: { verifiedAt: now } });
      }

      await tx.branchStatusHistory.create({
        data: {
          branchId: branch.id,
          fromStatus: branch.status,
          toStatus: newStatus,
          byUserId: ownerId,
          reason: isTrusted ? 'Auto-approved (Trusted Brand)' : 'Submitted for Admin Approval',
        },
      });
    });

    return {
      message: isTrusted
        ? 'Branch approved immediately (Trusted Brand)'
        : 'Branch submitted successfully for admin review',
      status: newStatus,
    };
  }

  /** Add an additional branch to an existing brand */
  async createBranch(ownerId: string, dto: CreateBranchDto) {
    const existingBrand = await this.prisma.brand.findUnique({
      where: { ownerId },
      select: { id: true },
    });
    if (!existingBrand) throw new NotFoundException('Brand not found. Complete onboarding first.');

    const city = await this.locations.findCity(dto.cityId);
    if (!city) {
      throw new BadRequestException({
        code: 'CITY_NOT_FOUND',
        message: 'City not found. Please fetch a valid cityId from GET /api/v1/locations/cities',
      });
    }
    if (!city.isActive) {
      throw new BadRequestException({
        code: 'CITY_INACTIVE',
        message: 'Selected city is currently inactive',
      });
    }

    const phone = toE164(dto.phone, city.countryCode.trim().toUpperCase());
    if (!phone) throw new BadRequestException('Invalid branch phone number');

    if (dto.timezone !== undefined) {
      this.assertValidTimezone(dto.timezone);
    }

    return this.prisma.$transaction(async (tx) => {
      const lockedBrands = await tx.$queryRaw<Array<{ id: string; branchLimit: number }>>`
        SELECT "id", "branchLimit"
        FROM "brands"
        WHERE "id" = ${existingBrand.id}
        FOR UPDATE
      `;
      const brand = lockedBrands[0];
      if (!brand) {
        throw new NotFoundException('Brand not found. Complete onboarding first.');
      }

      const currentBranchCount = await tx.branch.count({
        where: { brandId: brand.id },
      });
      if (currentBranchCount >= brand.branchLimit) {
        throw new ConflictException(
          `Branch limit of ${brand.branchLimit} reached. Contact support to increase your branch limit.`,
        );
      }

      const branch = await tx.branch.create({
        data: {
          brandId: brand.id,
          name: dto.name,
          phone,
          addressLine: dto.addressLine,
          cityId: dto.cityId,
          latitude: dto.latitude,
          longitude: dto.longitude,
          type: dto.type,
          ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
          step1CompletedAt: new Date(),
        },
      });

      await this.media.claim(tx, {
        ids: dto.imageIds,
        ownerId,
        purpose: MediaPurpose.BRANCH_IMAGE,
        usedBy: `BRANCH:${branch.id}`,
      });

      await tx.branchImage.createMany({
        data: dto.imageIds.map((mediaId, sortOrder) => ({
          branchId: branch.id,
          mediaId,
          sortOrder,
        })),
      });

      return {
        message: 'Branch created successfully. Configure operating hours next.',
        branchId: branch.id,
        timezone: branch.timezone,
      };
    });
  }

  /** List all branches belonging to the owner */
  async listBranches(ownerId: string) {
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      include: {
        branches: {
          orderBy: { createdAt: 'desc' },
          include: {
            city: { select: { name: true, province: true } },
            images: {
              where: { sortOrder: 0 },
              include: { media: { select: { key: true } } },
            },
            hours: { orderBy: { day: 'asc' } },
          },
        },
      },
    });

    if (!brand) return [];

    return brand.branches.map((b) => ({
      id: b.id,
      brandName: brand.name,
      branchName: b.name,
      displayName: b.name ? `${brand.name} – ${b.name}` : brand.name,
      phone: b.phone,
      addressLine: b.addressLine,
      city: b.city.name,
      province: b.city.province,
      ...formatSalonAudience(b.type),
      timezone: b.timezone,
      status: b.status,
      isFeatured: b.isFeatured,
      autoConfirmBookings: b.autoConfirmBookings,
      cancellationCutoffHours: b.cancellationCutoffHours,
      rescheduleCutoffHours: b.rescheduleCutoffHours,
      maxCustomerReschedules: b.maxCustomerReschedules,
      maxAdvanceBookingDays: b.maxAdvanceBookingDays,
      bookingBufferMin: b.bookingBufferMin,
      rejectionReason: b.rejectionReason,
      coverImageUrl: b.images[0]?.media ? mediaUrl(b.images[0].media.key) : null,
      hours: this.formatBranchHours(b.hours),
      createdAt: b.createdAt,
    }));
  }

  /** View branch details */
  async getBranch(ownerId: string, branchId: string) {
    const full = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: {
        brand: true,
        city: true,
        images: {
          orderBy: { sortOrder: 'asc' },
          include: { media: { select: { id: true, key: true } } },
        },
        hours: { orderBy: { day: 'asc' } },
        history: { orderBy: { createdAt: 'desc' }, take: 10 },
      },
    });

    if (!full) throw new NotFoundException('Branch not found');
    if (full.brand.ownerId !== ownerId) {
      throw new ForbiddenException('You do not have access to this branch');
    }

    return {
      id: full.id,
      brand: {
        id: full.brand.id,
        name: full.brand.name,
        bio: full.brand.bio,
      },
      name: full.name,
      displayName: full.name ? `${full.brand.name} – ${full.name}` : full.brand.name,
      phone: full.phone,
      addressLine: full.addressLine,
      city: full.city.name,
      ...formatSalonAudience(full.type),
      timezone: full.timezone,
      status: full.status,
      isFeatured: full.isFeatured,
      autoConfirmBookings: full.autoConfirmBookings,
      cancellationCutoffHours: full.cancellationCutoffHours,
      rescheduleCutoffHours: full.rescheduleCutoffHours,
      maxCustomerReschedules: full.maxCustomerReschedules,
      maxAdvanceBookingDays: full.maxAdvanceBookingDays,
      bookingBufferMin: full.bookingBufferMin,
      rejectionReason: full.rejectionReason,
      images: full.images.map((img) => ({
        id: img.media.id,
        url: mediaUrl(img.media.key),
        sortOrder: img.sortOrder,
      })),
      hours: this.formatBranchHours(full.hours),
      history: full.history,
    };
  }

  /** Aggregated Edit Salon Profile payload: Owner summary + Brand + all ordered Branches */
  async getSalonProfile(ownerId: string) {
    const [user, brand] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: ownerId },
        select: {
          id: true,
          fullName: true,
          email: true,
          phone: true,
          avatar: { select: { key: true } },
        },
      }),
      this.prisma.brand.findUnique({
        where: { ownerId },
        include: {
          logo: { select: { id: true, key: true } },
          branches: {
            orderBy: { createdAt: 'asc' },
            include: {
              city: { select: { name: true, province: true } },
              images: {
                orderBy: { sortOrder: 'asc' },
                include: { media: { select: { id: true, key: true } } },
              },
              hours: { orderBy: { day: 'asc' } },
            },
          },
        },
      }),
    ]);

    if (!user) {
      throw new NotFoundException({
        code: 'USER_NOT_FOUND',
        message: 'Owner account not found',
      });
    }

    const owner = {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      avatarUrl: user.avatar ? mediaUrl(user.avatar.key) : null,
    };

    if (!brand) {
      return {
        hasBrand: false,
        owner,
        brand: null,
        branches: [],
      };
    }

    return {
      hasBrand: true,
      owner,
      brand: {
        id: brand.id,
        name: brand.name,
        bio: brand.bio,
        logoId: brand.logoId,
        logoUrl: brand.logo ? mediaUrl(brand.logo.key) : null,
        currency: brand.currency.trim(),
        verifiedAt: brand.verifiedAt,
        isTrusted: brand.isTrusted,
        branchLimit: brand.branchLimit,
      },
      branches: brand.branches.map((b) => ({
        id: b.id,
        name: b.name,
        displayName: b.name ? `${brand.name} – ${b.name}` : brand.name,
        phone: b.phone,
        addressLine: b.addressLine,
        cityId: b.cityId,
        city: b.city.name,
        province: b.city.province,
        latitude: b.latitude,
        longitude: b.longitude,
        ...formatSalonAudience(b.type),
        timezone: b.timezone,
        currency: b.currency.trim(),
        status: b.status,
        isFeatured: b.isFeatured,
        autoConfirmBookings: b.autoConfirmBookings,
        cancellationCutoffHours: b.cancellationCutoffHours,
        rescheduleCutoffHours: b.rescheduleCutoffHours,
        maxCustomerReschedules: b.maxCustomerReschedules,
        maxAdvanceBookingDays: b.maxAdvanceBookingDays,
        bookingBufferMin: b.bookingBufferMin,
        rejectionReason: b.rejectionReason,
        ratingAvg: b.ratingAvg,
        reviewsCount: b.reviewsCount,
        images: b.images.map((img) => ({
          id: img.media.id,
          url: mediaUrl(img.media.key),
          sortOrder: img.sortOrder,
        })),
        hours: this.formatBranchHours(b.hours),
      })),
    };
  }

  /** Update brand-level profile details (name, bio, logo, currency) */
  async updateBrandProfile(ownerId: string, dto: UpdateBrandDto) {
    const existing = await this.prisma.brand.findUnique({ where: { ownerId } });
    if (!existing) {
      throw new NotFoundException({
        code: 'BRAND_NOT_FOUND',
        message: 'Brand not found. Complete salon onboarding first.',
      });
    }

    const updatedBrand = await this.prisma.$transaction(async (tx) => {
      let logoIdToRelease: string | null = null;

      if (dto.logoId !== undefined) {
        if (dto.logoId === null) {
          if (existing.logoId) {
            logoIdToRelease = existing.logoId;
          }
        } else if (dto.logoId !== existing.logoId) {
          await this.media.claim(tx, {
            ids: [dto.logoId],
            ownerId,
            purpose: MediaPurpose.BRAND_LOGO,
            usedBy: `BRAND:${existing.id}`,
          });
          if (existing.logoId) {
            logoIdToRelease = existing.logoId;
          }
        }
      }

      const brand = await tx.brand.update({
        where: { id: existing.id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.bio !== undefined ? { bio: dto.bio } : {}),
          ...(dto.logoId !== undefined ? { logoId: dto.logoId } : {}),
          ...(dto.currency !== undefined ? { currency: dto.currency } : {}),
        },
        include: {
          logo: { select: { id: true, key: true } },
        },
      });

      if (logoIdToRelease) {
        await this.media.release(tx, [logoIdToRelease]);
      }

      const oldCurrency = existing.currency.trim();
      if (dto.currency !== undefined && dto.currency !== oldCurrency) {
        await tx.branch.updateMany({
          where: {
            brandId: existing.id,
            currency: existing.currency,
          },
          data: {
            currency: dto.currency,
          },
        });
      }

      return brand;
    });

    return {
      message: 'Brand profile updated successfully',
      brand: {
        id: updatedBrand.id,
        name: updatedBrand.name,
        bio: updatedBrand.bio,
        logoId: updatedBrand.logoId,
        logoUrl: updatedBrand.logo ? mediaUrl(updatedBrand.logo.key) : null,
        currency: updatedBrand.currency.trim(),
        verifiedAt: updatedBrand.verifiedAt,
        isTrusted: updatedBrand.isTrusted,
        branchLimit: updatedBrand.branchLimit,
      },
    };
  }

  /** Update branch-level profile details & photo gallery (allowed for DRAFT, REJECTED, and APPROVED) */
  async updateBranchProfile(ownerId: string, branchId: string, dto: UpdateBranchDto) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: {
        brand: true,
        city: true,
        images: { select: { mediaId: true } },
      },
    });

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }
    if (branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not have access to this branch',
      });
    }

    if (branch.status === BranchStatus.SUSPENDED) {
      throw new ConflictException({
        code: 'BRANCH_SUSPENDED',
        message: 'Cannot edit a suspended branch. Contact support.',
      });
    }
    if (branch.status === BranchStatus.PENDING_APPROVAL) {
      throw new ConflictException({
        code: 'BRANCH_PENDING_REVIEW',
        message: 'Cannot edit branch details while pending admin review',
      });
    }

    let targetCity = branch.city;
    if (dto.cityId !== undefined) {
      const city = await this.locations.findCity(dto.cityId);
      if (!city) {
        throw new BadRequestException({
          code: 'CITY_NOT_FOUND',
          message: 'City not found. Please fetch a valid cityId from GET /api/v1/locations/cities',
        });
      }
      if (!city.isActive) {
        throw new BadRequestException({
          code: 'CITY_INACTIVE',
          message: 'Selected city is currently inactive',
        });
      }
      targetCity = city;
    }

    let normalizedPhone: string | undefined;
    if (dto.phone !== undefined) {
      const parsed = toE164(dto.phone, targetCity.countryCode.trim().toUpperCase());
      if (!parsed) {
        throw new BadRequestException({
          code: 'INVALID_PHONE',
          message: 'Invalid branch phone number',
        });
      }
      normalizedPhone = parsed;
    }

    if (dto.timezone !== undefined) {
      this.assertValidTimezone(dto.timezone);
    }

    const nextLat = dto.latitude !== undefined ? dto.latitude : branch.latitude;
    const nextLng = dto.longitude !== undefined ? dto.longitude : branch.longitude;
    if ((nextLat === null) !== (nextLng === null)) {
      throw new BadRequestException({
        code: 'INVALID_COORDINATES',
        message: 'Both latitude and longitude must be provided together (or both cleared to null)',
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.imageIds !== undefined) {
        const oldImageIds = branch.images.map((img) => img.mediaId);

        await this.media.claim(tx, {
          ids: dto.imageIds,
          ownerId,
          purpose: MediaPurpose.BRANCH_IMAGE,
          usedBy: `BRANCH:${branch.id}`,
        });

        await tx.branchImage.deleteMany({ where: { branchId: branch.id } });
        await tx.branchImage.createMany({
          data: dto.imageIds.map((mediaId, sortOrder) => ({
            branchId: branch.id,
            mediaId,
            sortOrder,
          })),
        });

        const nextImageIds = new Set(dto.imageIds);
        const removedIds = oldImageIds.filter((id) => !nextImageIds.has(id));
        if (removedIds.length > 0) {
          await this.media.release(tx, removedIds);
        }
      }

      return tx.branch.update({
        where: { id: branch.id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(normalizedPhone !== undefined ? { phone: normalizedPhone } : {}),
          ...(dto.addressLine !== undefined ? { addressLine: dto.addressLine } : {}),
          ...(dto.cityId !== undefined ? { cityId: dto.cityId } : {}),
          ...(dto.latitude !== undefined ? { latitude: dto.latitude } : {}),
          ...(dto.longitude !== undefined ? { longitude: dto.longitude } : {}),
          ...(dto.type !== undefined ? { type: dto.type } : {}),
          ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
          ...(dto.currency !== undefined ? { currency: dto.currency } : {}),
          ...(dto.autoConfirmBookings !== undefined
            ? { autoConfirmBookings: dto.autoConfirmBookings }
            : {}),
          ...(dto.cancellationCutoffHours !== undefined
            ? { cancellationCutoffHours: dto.cancellationCutoffHours }
            : {}),
          ...(dto.rescheduleCutoffHours !== undefined
            ? { rescheduleCutoffHours: dto.rescheduleCutoffHours }
            : {}),
          ...(dto.maxCustomerReschedules !== undefined
            ? { maxCustomerReschedules: dto.maxCustomerReschedules }
            : {}),
          ...(dto.maxAdvanceBookingDays !== undefined
            ? { maxAdvanceBookingDays: dto.maxAdvanceBookingDays }
            : {}),
          ...(dto.bookingBufferMin !== undefined
            ? { bookingBufferMin: dto.bookingBufferMin }
            : {}),
        },
        include: {
          brand: { select: { id: true, name: true } },
          city: { select: { name: true, province: true } },
          images: {
            orderBy: { sortOrder: 'asc' },
            include: { media: { select: { id: true, key: true } } },
          },
          hours: { orderBy: { day: 'asc' } },
        },
      });
    });

    return {
      message: 'Branch profile updated successfully',
      id: updated.id,
      brandId: updated.brandId,
      name: updated.name,
      displayName: updated.name ? `${updated.brand.name} – ${updated.name}` : updated.brand.name,
      phone: updated.phone,
      addressLine: updated.addressLine,
      cityId: updated.cityId,
      city: updated.city.name,
      province: updated.city.province,
      latitude: updated.latitude,
      longitude: updated.longitude,
      ...formatSalonAudience(updated.type),
      timezone: updated.timezone,
      currency: updated.currency.trim(),
      isFeatured: updated.isFeatured,
      autoConfirmBookings: updated.autoConfirmBookings,
      cancellationCutoffHours: updated.cancellationCutoffHours,
      rescheduleCutoffHours: updated.rescheduleCutoffHours,
      maxCustomerReschedules: updated.maxCustomerReschedules,
      maxAdvanceBookingDays: updated.maxAdvanceBookingDays,
      bookingBufferMin: updated.bookingBufferMin,
      status: updated.status,
      images: updated.images.map((img) => ({
        id: img.media.id,
        url: mediaUrl(img.media.key),
        sortOrder: img.sortOrder,
      })),
      hours: this.formatBranchHours(updated.hours),
    };
  }

  /** Ownership security check */
  private async assertBranchOwner(ownerId: string, branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: { brand: true },
    });

    if (!branch) throw new NotFoundException('Branch not found');
    if (branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException('You do not have access to this branch');
    }
    return branch;
  }

  private assertValidTimezone(timezone: string) {
    if (!isValidIanaTimezone(timezone)) {
      throw new BadRequestException({
        code: 'INVALID_TIMEZONE',
        message: 'Invalid IANA timezone (e.g. Asia/Karachi, Europe/London, America/New_York)',
      });
    }
  }

  private formatBranchHours(
    hours: Array<{ day: Weekday; opensAtMin: number; closesAtMin: number }>,
  ) {
    return hours.map((h) => ({
      day: h.day,
      opensAt: formatMinutesToTime(h.opensAtMin),
      closesAt: formatMinutesToTime(h.closesAtMin),
    }));
  }
}

