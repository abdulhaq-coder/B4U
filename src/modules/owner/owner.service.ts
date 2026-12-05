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
            type: firstBranch.type,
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
    const brand = await this.prisma.brand.findUnique({
      where: { ownerId },
      include: { _count: { select: { branches: true } } },
    });
    if (!brand) throw new NotFoundException('Brand not found. Complete onboarding first.');

    if (brand._count.branches >= brand.branchLimit) {
      throw new ConflictException(
        `Branch limit of ${brand.branchLimit} reached. Contact support to increase your branch limit.`,
      );
    }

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
      type: b.type,
      timezone: b.timezone,
      status: b.status,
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
      type: full.type,
      timezone: full.timezone,
      status: full.status,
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

