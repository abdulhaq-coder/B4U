import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BranchStatus,
  EarningType,
  MediaPurpose,
  PaymentMethod,
  SalonType,
  WorkLogStatus,
} from '@prisma/client';
import cookieParser from 'cookie-parser';
import { createHmac, randomUUID } from 'crypto';
import helmet from 'helmet';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import {
  getDayRangeUtc,
  getLocalDateString,
  getPeriodRangeUtc,
  isValidDateString,
} from '../src/common/utils/time.util';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import { MailService } from '../src/modules/mail/mail.service';

describe('Sprint 2 QA — Staff Management, Commissions, Walk-In Work Logs, Daily Summary, Public Staff Picker & Post.staffId', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;

  const runId = Date.now();
  const otpSecret =
    process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

  const ownerAEmail = `s2st_ownera_${runId}@example.com`;
  const ownerBEmail = `s2st_ownerb_${runId}@example.com`;
  const ownerNoBrandEmail = `s2st_nobrand_${runId}@example.com`;
  const ownerCascadeEmail = `s2st_cascade_${runId}@example.com`;
  const customerEmail = `s2st_cust_${runId}@example.com`;

  let adminToken = '';
  let ownerAToken = '';
  let ownerAId = '';
  let ownerBToken = '';
  let ownerBId = '';
  let ownerNoBrandToken = '';
  let ownerNoBrandId = '';
  let customerToken = '';
  let customerId = '';

  let karachiCityId = '';
  let rootCatId = '';
  let subCatId = '';

  let brandAId = '';
  let branchA1Id = ''; // Karachi Approved, Asia/Karachi, PKR
  let branchA2Id = ''; // Karachi Approved, Asia/Karachi, PKR (for transfer tests)
  let draftBranchAId = ''; // Karachi DRAFT
  let brandBId = '';
  let branchB1Id = ''; // Owner B Approved

  let svcA1Id = ''; // Active, base 4000, branchA1 override price=5000 discount=10% => effective 4500
  let svcA2Id = ''; // Active, base 2000, no override
  let svcAUnavailableOnA1Id = ''; // Active brand service, BranchService.isAvailable = false on branchA1
  let svcAInactiveId = ''; // isActive = false
  let svcB1Id = ''; // Owner B service

  let dealA1Id = ''; // Active, brand-wide, discountedPrice=3200
  let dealAInactiveId = ''; // isActive = false
  let dealAExpiredId = ''; // endsAt in the past
  let dealAOtherBranchOnlyId = ''; // Scoped ONLY to branchA2 (not branchA1)
  let dealB1Id = ''; // Owner B deal

  // Staff created during suite
  let staffSalaryId = '';
  let staffCommId = '';
  let staffHybridId = '';
  let staffHardDeleteId = '';
  let staffB1Id = '';

  let avatar1Id = '';
  let avatar2Id = '';
  let avatar3Id = '';
  let avatarHardDelId = '';
  let avatarOwnerBId = '';
  let wrongPurposeAssetId = '';

  // Work logs created during suite
  let logCommServiceId = '';
  let logCommDealId = '';
  let logCommCustomVoidId = '';
  let logSalaryId = '';
  let logHybridId = '';

  const latencyReport: Record<string, number> = {};

  const registerAndVerify = async (
    email: string,
    fullName: string,
    role: 'CUSTOMER' | 'OWNER',
    password: string,
    ip: string,
  ) => {
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', ip)
      .send({
        fullName,
        email,
        role,
        password,
        confirmPassword: password,
        acceptTerms: true,
      })
      .expect(201);

    const code = '468024';
    const codeHash = createHmac('sha256', otpSecret)
      .update(`EMAIL_VERIFICATION:${email}:${code}`)
      .digest('hex');

    await prisma.otpCode.updateMany({
      where: { email, purpose: 'EMAIL_VERIFICATION', consumedAt: null },
      data: { codeHash },
    });

    const verifyRes = await request(app.getHttpServer())
      .post('/api/v1/auth/otp/verify')
      .set('X-Forwarded-For', ip)
      .send({ email, code })
      .expect(200);

    let token = verifyRes.body.accessToken as string;
    const userId = verifyRes.body.user.id as string;

    if (role === 'CUSTOMER') {
      const compRes = await request(app.getHttpServer())
        .patch('/api/v1/auth/profile/complete')
        .set('X-Forwarded-For', ip)
        .set('Authorization', `Bearer ${token}`)
        .send({
          dateOfBirth: '1997-04-10',
          phone: '03001112233',
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId: karachiCityId,
        })
        .expect(200);
      token = compRes.body.accessToken as string;
    }

    return { token, userId };
  };

  const seedMediaAsset = async (
    ownerId: string,
    purpose: MediaPurpose,
    confirmedAt: Date | null = new Date(),
  ) => {
    const asset = await prisma.mediaAsset.create({
      data: {
        ownerId,
        purpose,
        key: `${purpose.toLowerCase()}/${ownerId}/s2st-${randomUUID()}.webp`,
        mimeType: 'image/webp',
        width: 512,
        height: 512,
        sizeBytes: 42_000,
        confirmedAt,
      },
    });
    return asset.id;
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(MailService)
      .useValue({ sendOtp: jest.fn().mockResolvedValue(undefined) })
      .compile();

    app = moduleFixture.createNestApplication();
    app.getHttpAdapter().getInstance().set('trust proxy', 1);
    app.use(helmet());
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());

    await app.init();
    prisma = app.get<PrismaService>(PrismaService);
    redis = app.get<RedisService>(RedisService);

    // Fetch Karachi city
    const citiesRes = await request(app.getHttpServer())
      .get('/api/v1/locations/cities?countryCode=PK')
      .set('X-Forwarded-For', '10.40.0.1')
      .expect(200);
    const karachi = citiesRes.body.find((c: any) => c.name === 'Karachi') ?? citiesRes.body[0];
    karachiCityId = karachi.id;

    // Admin login
    const adminLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', '10.40.0.2')
      .send({
        email: process.env.ADMIN_EMAIL || 'admin@salon.local',
        password: process.env.ADMIN_PASSWORD || 'ChangeMe-Strong-Pass-123',
        role: 'ADMIN',
      })
      .expect(200);
    adminToken = adminLogin.body.accessToken;

    // Fetch seeded category
    const catsRes = await request(app.getHttpServer())
      .get('/api/v1/categories')
      .set('X-Forwarded-For', '10.40.0.3')
      .expect(200);
    const rootWithChild = (catsRes.body.data as any[]).find(
      (c) => Array.isArray(c.children) && c.children.length > 0,
    );
    rootCatId = rootWithChild.id;
    subCatId = rootWithChild.children[0].id;

    // Register actors
    const a = await registerAndVerify(ownerAEmail, 'Sana Owner A', 'OWNER', 'OwnerPass123', '10.40.0.10');
    ownerAToken = a.token;
    ownerAId = a.userId;

    const b = await registerAndVerify(ownerBEmail, 'Bilal Owner B', 'OWNER', 'OwnerPass123', '10.40.0.11');
    ownerBToken = b.token;
    ownerBId = b.userId;

    const nb = await registerAndVerify(ownerNoBrandEmail, 'NoBrand Owner', 'OWNER', 'OwnerPass123', '10.40.0.12');
    ownerNoBrandToken = nb.token;
    ownerNoBrandId = nb.userId;

    const c = await registerAndVerify(customerEmail, 'Zoya Customer', 'CUSTOMER', 'CustomerPass123', '10.40.0.13');
    customerToken = c.token;
    customerId = c.userId;

    // Seed Brand A + 2 approved branches + 1 draft branch
    const brandALogo = await seedMediaAsset(ownerAId, MediaPurpose.BRAND_LOGO);
    const brandA = await prisma.brand.create({
      data: {
        ownerId: ownerAId,
        name: `Velvet Studio ${runId}`,
        bio: 'Luxury hair & bridal studio',
        logoId: brandALogo,
        verifiedAt: new Date(),
      },
    });
    brandAId = brandA.id;
    await prisma.mediaAsset.update({ where: { id: brandALogo }, data: { usedBy: `BRAND:${brandA.id}` } });

    const branchA1 = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'Clifton Main',
        phone: '+923001001001',
        addressLine: 'Block 4, Clifton, Karachi',
        cityId: karachiCityId,
        latitude: 24.8138,
        longitude: 67.03,
        type: SalonType.LADIES,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
      },
    });
    branchA1Id = branchA1.id;

    const branchA2 = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'DHA Phase 6',
        phone: '+923001001002',
        addressLine: 'Bukhari Commercial, DHA, Karachi',
        cityId: karachiCityId,
        latitude: 24.7937,
        longitude: 67.0645,
        type: SalonType.LADIES,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
      },
    });
    branchA2Id = branchA2.id;

    const draftBranchA = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'PECHS Draft',
        phone: '+923001001003',
        addressLine: 'Block 2, PECHS, Karachi',
        cityId: karachiCityId,
        latitude: 24.8719,
        longitude: 67.0592,
        type: SalonType.LADIES,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.DRAFT,
      },
    });
    draftBranchAId = draftBranchA.id;

    // Seed Brand B + Branch B1
    const brandB = await prisma.brand.create({
      data: {
        ownerId: ownerBId,
        name: `Crown Grooming ${runId}`,
        bio: 'Gents grooming studio',
      },
    });
    brandBId = brandB.id;

    const branchB1 = await prisma.branch.create({
      data: {
        brandId: brandB.id,
        name: 'Gulshan Flagship',
        phone: '+923002002001',
        addressLine: 'Block 10, Gulshan, Karachi',
        cityId: karachiCityId,
        latitude: 24.92,
        longitude: 67.09,
        type: SalonType.GENTS,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
      },
    });
    branchB1Id = branchB1.id;

    // Seed Brand A services
    const svcA1 = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        subcategoryId: subCatId,
        name: 'Keratin Smooth Treatment',
        price: 4000,
        discountPercent: 0,
        durationMin: 90,
        sortOrder: 1,
        isActive: true,
        branchOverrides: {
          create: {
            branchId: branchA1.id,
            priceOverride: 5000,
            discountPercentOverride: 10, // Effective = 4500
            isAvailable: true,
          },
        },
      },
    });
    svcA1Id = svcA1.id;

    const svcA2 = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        name: 'Signature Blow Dry',
        price: 2000,
        discountPercent: 0,
        durationMin: 45,
        sortOrder: 2,
        isActive: true,
      },
    });
    svcA2Id = svcA2.id;

    const svcAUnavail = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        name: 'Branch-Disabled Laser',
        price: 6000,
        discountPercent: 0,
        durationMin: 60,
        sortOrder: 3,
        isActive: true,
        branchOverrides: {
          create: {
            branchId: branchA1.id,
            isAvailable: false,
          },
        },
      },
    });
    svcAUnavailableOnA1Id = svcAUnavail.id;

    const svcAInactive = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        name: 'Archived Facial',
        price: 3000,
        durationMin: 45,
        isActive: false,
      },
    });
    svcAInactiveId = svcAInactive.id;

    const svcB1 = await prisma.service.create({
      data: {
        brandId: brandB.id,
        categoryId: rootCatId,
        name: 'Executive Haircut',
        price: 1500,
        durationMin: 30,
        isActive: true,
      },
    });
    svcB1Id = svcB1.id;

    // Seed Brand A deals
    const dealA1 = await prisma.deal.create({
      data: {
        brandId: brandA.id,
        name: 'Glam Hair & Blowout Bundle',
        discountedPrice: 3200,
        isActive: true,
        items: {
          create: [
            { serviceId: svcA1.id, sortOrder: 0 },
            { serviceId: svcA2.id, sortOrder: 1 },
          ],
        },
      },
    });
    dealA1Id = dealA1.id;

    const dealAInactive = await prisma.deal.create({
      data: {
        brandId: brandA.id,
        name: 'Disabled Promo Deal',
        discountedPrice: 2500,
        isActive: false,
      },
    });
    dealAInactiveId = dealAInactive.id;

    const dealAExpired = await prisma.deal.create({
      data: {
        brandId: brandA.id,
        name: 'Expired Winter Deal',
        discountedPrice: 2800,
        isActive: true,
        startsAt: new Date('2025-01-01T00:00:00.000Z'),
        endsAt: new Date('2025-02-01T00:00:00.000Z'),
      },
    });
    dealAExpiredId = dealAExpired.id;

    const dealAOtherBranch = await prisma.deal.create({
      data: {
        brandId: brandA.id,
        name: 'DHA Only Deal',
        discountedPrice: 2900,
        isActive: true,
        branches: { create: [{ branchId: branchA2.id }] },
      },
    });
    dealAOtherBranchOnlyId = dealAOtherBranch.id;

    const dealB1 = await prisma.deal.create({
      data: {
        brandId: brandB.id,
        name: 'Owner B Combo',
        discountedPrice: 1200,
        isActive: true,
      },
    });
    dealB1Id = dealB1.id;

    // Seed STAFF_AVATAR media assets
    avatar1Id = await seedMediaAsset(ownerAId, MediaPurpose.STAFF_AVATAR);
    avatar2Id = await seedMediaAsset(ownerAId, MediaPurpose.STAFF_AVATAR);
    avatar3Id = await seedMediaAsset(ownerAId, MediaPurpose.STAFF_AVATAR);
    avatarHardDelId = await seedMediaAsset(ownerAId, MediaPurpose.STAFF_AVATAR);
    avatarOwnerBId = await seedMediaAsset(ownerBId, MediaPurpose.STAFF_AVATAR);
    wrongPurposeAssetId = await seedMediaAsset(ownerAId, MediaPurpose.BRAND_LOGO);

    // Seed 1 Owner B staff for cross-brand tests
    const sb = await prisma.staff.create({
      data: {
        brandId: brandB.id,
        branchId: branchB1.id,
        fullName: 'Usman Stylist B',
        title: 'Senior Barber',
        phone: '+923009998877',
        earningType: EarningType.SALARY,
        baseSalary: 40000,
      },
    });
    staffB1Id = sb.id;
  });

  afterAll(async () => {
    // Print latency report
    if (Object.keys(latencyReport).length > 0) {
      // eslint-disable-next-line no-console
      console.log('\n[Sprint 2 Staff Latency Report (ms)]:', JSON.stringify(latencyReport, null, 2));
    }

    const userIds = [ownerAId, ownerBId, ownerNoBrandId, customerId].filter(Boolean);
    if (userIds.length) {
      await prisma.post.deleteMany({ where: { authorId: { in: userIds } } });
      await prisma.brand.deleteMany({ where: { ownerId: { in: userIds } } });
      await prisma.mediaAsset.deleteMany({ where: { ownerId: { in: userIds } } });
      await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.otpCode.deleteMany({
        where: { email: { in: [ownerAEmail, ownerBEmail, ownerNoBrandEmail, ownerCascadeEmail, customerEmail] } },
      });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }

    if (redis?.isReady()) {
      await redis.getClient().quit();
    }
    await app.close();
  });

  // =========================================================================
  // 0. TIMEZONE & CALENDAR UTILITY VERIFICATION (time.util.ts)
  // =========================================================================

  describe('0. Timezone & Calendar Utilities (UTC+5, UTC-5, DST, Sunday this_week)', () => {
    it('0.1 Validates calendar dates strictly and rejects impossible dates like 2026-02-31', () => {
      expect(isValidDateString('2026-05-01')).toBe(true);
      expect(isValidDateString('2024-02-29')).toBe(true); // Leap year
      expect(isValidDateString('2026-02-29')).toBe(false); // Non-leap year
      expect(isValidDateString('2026-02-31')).toBe(false);
      expect(isValidDateString('2026-04-31')).toBe(false);
      expect(isValidDateString('2026-13-01')).toBe(false);
      expect(isValidDateString('2026-00-10')).toBe(false);
      expect(isValidDateString('2026-5-1')).toBe(false);
    });

    it('0.2 Computes exact DST-safe UTC windows for Asia/Karachi (UTC+5) & America/New_York (EST/EDT)', () => {
      // Asia/Karachi (UTC+5)
      const khi = getDayRangeUtc('2026-05-01', 'Asia/Karachi');
      expect(khi.startUtc.toISOString()).toBe('2026-04-30T19:00:00.000Z');
      expect(khi.endUtc.toISOString()).toBe('2026-05-01T19:00:00.000Z');
      expect((khi.endUtc.getTime() - khi.startUtc.getTime()) / 3_600_000).toBe(24);

      // America/New_York Winter (UTC-5)
      const nyWinter = getDayRangeUtc('2026-01-15', 'America/New_York');
      expect(nyWinter.startUtc.toISOString()).toBe('2026-01-15T05:00:00.000Z');
      expect(nyWinter.endUtc.toISOString()).toBe('2026-01-16T05:00:00.000Z');

      // America/New_York DST Spring Forward (2026-03-08 -> 23 hours)
      const nySpring = getDayRangeUtc('2026-03-08', 'America/New_York');
      expect(nySpring.startUtc.toISOString()).toBe('2026-03-08T05:00:00.000Z');
      expect(nySpring.endUtc.toISOString()).toBe('2026-03-09T04:00:00.000Z');
      expect((nySpring.endUtc.getTime() - nySpring.startUtc.getTime()) / 3_600_000).toBe(23);

      // America/New_York DST Fall Back (2026-11-01 -> 25 hours)
      const nyFall = getDayRangeUtc('2026-11-01', 'America/New_York');
      expect(nyFall.startUtc.toISOString()).toBe('2026-11-01T04:00:00.000Z');
      expect(nyFall.endUtc.toISOString()).toBe('2026-11-02T05:00:00.000Z');
      expect((nyFall.endUtc.getTime() - nyFall.startUtc.getTime()) / 3_600_000).toBe(25);
    });

    it('0.3 Computes Monday-start this_week accurately on Sunday and across UTC midnight in Asia/Karachi', () => {
      // Sunday 2026-05-03 12:00 PKT = 2026-05-03T07:00:00Z => week is Mon 2026-04-27 to Mon 2026-05-04 PKT
      const sunWeek = getPeriodRangeUtc('this_week', 'Asia/Karachi', new Date('2026-05-03T07:00:00.000Z'));
      expect(sunWeek.startUtc?.toISOString()).toBe('2026-04-26T19:00:00.000Z');
      expect(sunWeek.endUtc?.toISOString()).toBe('2026-05-03T19:00:00.000Z');

      // Monday 2026-05-04 00:30 PKT = Sunday 2026-05-03T19:30:00Z => local Karachi date is Monday 2026-05-04!
      expect(getLocalDateString(new Date('2026-05-03T19:30:00.000Z'), 'Asia/Karachi')).toBe('2026-05-04');
      const monWeek = getPeriodRangeUtc('this_week', 'Asia/Karachi', new Date('2026-05-03T19:30:00.000Z'));
      expect(monWeek.startUtc?.toISOString()).toBe('2026-05-03T19:00:00.000Z');
      expect(monWeek.endUtc?.toISOString()).toBe('2026-05-10T19:00:00.000Z');

      // December this_month rolls cleanly into January next year
      const decMonth = getPeriodRangeUtc('this_month', 'Asia/Karachi', new Date('2026-12-15T10:00:00.000Z'));
      expect(decMonth.startUtc?.toISOString()).toBe('2026-11-30T19:00:00.000Z');
      expect(decMonth.endUtc?.toISOString()).toBe('2026-12-31T19:00:00.000Z');

      // all_time returns nulls
      expect(getPeriodRangeUtc('all_time', 'Asia/Karachi')).toEqual({ startUtc: null, endUtc: null });
    });
  });

  // =========================================================================
  // 1. STAFF CRUD, EARNING MODELS, AVATAR CLAIM/RELEASE, TRANSFER & FILTERS
  // =========================================================================

  describe('1. Staff CRUD, Earning Models, Specialties, Avatars, Branch Transfer & Filters', () => {
    it('1.1 Validates earningType rules, duplicate/inactive/cross-brand services & invalid avatars on POST /owner/staff', async () => {
      // SALARY without baseSalary > 0 -> 400
      const noSal = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Bad Salary',
          title: 'Stylist',
          phone: '03001234567',
          earningType: EarningType.SALARY,
          baseSalary: 0,
        })
        .expect(400);
      expect(noSal.body.code).toBe('INVALID_EARNING_CONFIG');

      // HYBRID without baseSalary -> 400
      const noHybridSal = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Bad Hybrid',
          title: 'Stylist',
          phone: '03001234567',
          earningType: EarningType.HYBRID,
          defaultCommissionPercent: 15,
        })
        .expect(400);
      expect(noHybridSal.body.code).toBe('INVALID_EARNING_CONFIG');

      // Duplicate serviceId -> 400
      const dupSvc = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Dup Svc',
          title: 'Stylist',
          phone: '03001234567',
          earningType: EarningType.COMMISSION,
          defaultCommissionPercent: 20,
          services: [{ serviceId: svcA1Id }, { serviceId: svcA1Id }],
        })
        .expect(400);
      expect(dupSvc.body.code).toBe('DUPLICATE_SERVICE_ID');

      // Inactive service -> 400
      const inactiveSvc = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Inactive Svc',
          title: 'Stylist',
          phone: '03001234567',
          earningType: EarningType.COMMISSION,
          services: [{ serviceId: svcAInactiveId }],
        })
        .expect(400);
      expect(inactiveSvc.body.code).toBe('INVALID_SERVICE');

      // Cross-brand service -> 400
      const crossSvc = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Cross Svc',
          title: 'Stylist',
          phone: '03001234567',
          earningType: EarningType.COMMISSION,
          services: [{ serviceId: svcB1Id }],
        })
        .expect(400);
      expect(crossSvc.body.code).toBe('INVALID_SERVICE');

      // Wrong media purpose (BRAND_LOGO) -> 400
      await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Wrong Avatar',
          title: 'Stylist',
          phone: '03001234567',
          avatarId: wrongPurposeAssetId,
          earningType: EarningType.COMMISSION,
        })
        .expect(400);

      // Another owner's STAFF_AVATAR -> 400
      await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Stolen Avatar',
          title: 'Stylist',
          phone: '03001234567',
          avatarId: avatarOwnerBId,
          earningType: EarningType.COMMISSION,
        })
        .expect(400);
    });

    it('1.2 Creates SALARY, COMMISSION (forcing baseSalary=0), HYBRID & hard-delete candidate staff with phone normalization & avatar claim', async () => {
      // 1) SALARY staff (commission percentages forced to 0)
      const salRes = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Maham Tariq',
          title: 'Senior Hair Artist',
          phone: '0300 1234567',
          avatarId: avatar1Id,
          earningType: EarningType.SALARY,
          baseSalary: 50000,
          defaultCommissionPercent: 30, // Must be forced to 0
          services: [
            { serviceId: svcA1Id, commissionPercent: 25, isSpecialty: true },
            { serviceId: svcA2Id, commissionPercent: 15, isSpecialty: false },
          ],
        })
        .expect(201);

      staffSalaryId = salRes.body.id;
      expect(salRes.body.phone).toBe('+923001234567');
      expect(salRes.body.earningType).toBe(EarningType.SALARY);
      expect(salRes.body.baseSalary).toBe(50000);
      expect(salRes.body.defaultCommissionPercent).toBe(0);
      expect(salRes.body.avatarUrl).toBeTruthy();
      expect(salRes.body.isOnline).toBe(true);
      expect(salRes.body.specialties).toEqual([{ serviceId: svcA1Id, name: 'Keratin Smooth Treatment' }]);
      expect(salRes.body.services.every((s: any) => s.commissionPercent === 0)).toBe(true);

      // Verify avatar1 claimed in DB
      const claimed1 = await prisma.mediaAsset.findUnique({ where: { id: avatar1Id } });
      expect(claimed1?.usedBy).toBe(`STAFF:${staffSalaryId}`);

      // Reusing already-claimed avatar1 fails with 400
      await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Avatar Reuser',
          title: 'Stylist',
          phone: '03002223344',
          avatarId: avatar1Id,
          earningType: EarningType.COMMISSION,
        })
        .expect(400);

      // 2) COMMISSION staff (baseSalary 99000 forced to 0; per-service override 35% + default 20%)
      const commRes = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Zara Ahmed',
          title: 'Bridal Specialist',
          phone: '+92 321 7778899',
          avatarId: avatar2Id,
          earningType: EarningType.COMMISSION,
          baseSalary: 99000, // Forced to 0
          defaultCommissionPercent: 20,
          services: [
            { serviceId: svcA1Id, commissionPercent: 35, isSpecialty: true },
            { serviceId: svcA2Id }, // Defaults to 20%
            { serviceId: svcAUnavailableOnA1Id, commissionPercent: 10 }, // Branch-unavailable service
          ],
        })
        .expect(201);

      staffCommId = commRes.body.id;
      expect(commRes.body.baseSalary).toBe(0);
      expect(commRes.body.defaultCommissionPercent).toBe(20);
      expect(commRes.body.phone).toBe('+923217778899');
      const svc1Map = commRes.body.services.find((s: any) => s.serviceId === svcA1Id);
      const svc2Map = commRes.body.services.find((s: any) => s.serviceId === svcA2Id);
      expect(svc1Map.commissionPercent).toBe(35);
      expect(svc1Map.isSpecialty).toBe(true);
      expect(svc2Map.commissionPercent).toBe(20);
      expect(svc2Map.isSpecialty).toBe(false);

      // 3) HYBRID staff (starts offline)
      const hybridRes = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Areeba Khan',
          title: 'Makeup Artist',
          phone: '03334445566',
          earningType: EarningType.HYBRID,
          baseSalary: 25000,
          defaultCommissionPercent: 15,
          isOnline: false,
          services: [{ serviceId: svcA2Id, commissionPercent: 18, isSpecialty: true }],
        })
        .expect(201);

      staffHybridId = hybridRes.body.id;
      expect(hybridRes.body.baseSalary).toBe(25000);
      expect(hybridRes.body.defaultCommissionPercent).toBe(15);
      expect(hybridRes.body.isOnline).toBe(false);

      // 4) Staff on branchA2 for hard-delete + avatar release test
      const hdRes = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.5')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA2Id,
          fullName: 'Temp Trainee',
          title: 'Junior Assistant',
          phone: '03456667788',
          avatarId: avatarHardDelId,
          earningType: EarningType.SALARY,
          baseSalary: 20000,
        })
        .expect(201);
      staffHardDeleteId = hdRes.body.id;
    });

    it('1.3 Lists owner staff with summary counters, filters (branchId, status, earningType, search) & empty brand', async () => {
      // Owner without brand gets clean empty response
      const emptyRes = await request(app.getHttpServer())
        .get('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.6')
        .set('Authorization', `Bearer ${ownerNoBrandToken}`)
        .expect(200);
      expect(emptyRes.body.summary).toEqual({ totalStaff: 0, onlineStaff: 0, offlineStaff: 0 });
      expect(emptyRes.body.data).toEqual([]);

      // Brand-wide list (4 total: 3 online, 1 offline)
      const allRes = await request(app.getHttpServer())
        .get('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.1.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(allRes.body.summary).toEqual({ totalStaff: 4, onlineStaff: 3, offlineStaff: 1 });
      expect(allRes.body.total).toBe(4);

      // Branch A1 filter + status=offline -> summary stays branch-scoped (3 total, 2 online, 1 offline), total=1
      const offlineRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff?branchId=${branchA1Id}&status=offline`)
        .set('X-Forwarded-For', '10.41.1.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(offlineRes.body.summary).toEqual({ totalStaff: 3, onlineStaff: 2, offlineStaff: 1 });
      expect(offlineRes.body.total).toBe(1);
      expect(offlineRes.body.data[0].id).toBe(staffHybridId);

      // earningType + search filter
      const searchRes = await request(app.getHttpServer())
        .get('/api/v1/owner/staff?earningType=COMMISSION&search=Bridal')
        .set('X-Forwarded-For', '10.41.1.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(searchRes.body.total).toBe(1);
      expect(searchRes.body.data[0].id).toBe(staffCommId);

      // Non-existent branchId -> 404
      await request(app.getHttpServer())
        .get(`/api/v1/owner/staff?branchId=${randomUUID()}`)
        .set('X-Forwarded-For', '10.41.1.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(404);
    });

    it('1.4 Updates staff: avatar swap/removal, applyCommissionToAll, earning model transitions & branch transfer', async () => {
      // Avatar swap on staffSalaryId (avatar1 -> avatar3 releases avatar1)
      const swapRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffSalaryId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ avatarId: avatar3Id, title: 'Master Hair Artist' })
        .expect(200);
      expect(swapRes.body.avatarId).toBe(avatar3Id);
      expect(swapRes.body.title).toBe('Master Hair Artist');

      const oldAsset = await prisma.mediaAsset.findUnique({ where: { id: avatar1Id } });
      const newAsset = await prisma.mediaAsset.findUnique({ where: { id: avatar3Id } });
      expect(oldAsset?.usedBy).toBeNull();
      expect(newAsset?.usedBy).toBe(`STAFF:${staffSalaryId}`);

      // applyCommissionToAll on SALARY -> 400
      const badApply = await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffSalaryId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ applyCommissionToAll: 25 })
        .expect(400);
      expect(badApply.body.code).toBe('INVALID_EARNING_CONFIG');

      // COMMISSION + baseSalary: 50000 -> forces baseSalary=0 cleanly
      const commBaseRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffCommId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ earningType: EarningType.COMMISSION, baseSalary: 50000 })
        .expect(200);
      expect(commBaseRes.body.baseSalary).toBe(0);

      // COMMISSION -> SALARY without baseSalary (existing baseSalary=0) -> 400 INVALID_EARNING_CONFIG
      const switchNoSal = await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffCommId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ earningType: EarningType.SALARY })
        .expect(400);
      expect(switchNoSal.body.code).toBe('INVALID_EARNING_CONFIG');

      // Transfer staffHardDeleteId to another owner's branch -> 403 FORBIDDEN
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffHardDeleteId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ branchId: branchB1Id })
        .expect(403);

      // Transfer staffHardDeleteId to non-existent branch -> 404
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffHardDeleteId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ branchId: randomUUID() })
        .expect(404);

      // Valid transfer staffHardDeleteId: branchA2 -> branchA1 -> back to branchA2
      const transferRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffHardDeleteId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ branchId: branchA1Id })
        .expect(200);
      expect(transferRes.body.branchId).toBe(branchA1Id);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffHardDeleteId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ branchId: branchA2Id })
        .expect(200);

      // applyCommissionToAll on HYBRID -> updates all assigned service percentages
      const applyRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffHybridId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ applyCommissionToAll: 22 })
        .expect(200);
      expect(applyRes.body.services[0].commissionPercent).toBe(22);

      // Remove avatar (avatarId: null) releases avatar3Id
      const removeAvRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffSalaryId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ avatarId: null })
        .expect(200);
      expect(removeAvRes.body.avatarId).toBeNull();
      expect(removeAvRes.body.avatarUrl).toBeNull();
      const released3 = await prisma.mediaAsset.findUnique({ where: { id: avatar3Id } });
      expect(released3?.usedBy).toBeNull();

      // Re-attach avatar1Id for downstream post/avatar checks
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffSalaryId}`)
        .set('X-Forwarded-For', '10.41.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ avatarId: avatar1Id })
        .expect(200);
    });
  });

  // =========================================================================
  // 2. 1-TAP ONLINE/OFFLINE TOGGLE & PUBLIC STAFF PICKER
  // =========================================================================

  describe('2. 1-Tap Online/Offline Toggle & Public Staff Picker Privacy', () => {
    it('2.1 Toggles online/offline status & enforces public staff picker filtering and zero private-field leaks', async () => {
      // Initially on branchA1: staffSalary (online), staffComm (online), staffHybrid (offline)
      const pub1 = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/staff`)
        .set('X-Forwarded-For', '10.41.2.1')
        .expect(200);

      expect(pub1.body.branchId).toBe(branchA1Id);
      expect(pub1.body.total).toBe(2);
      const ids1 = pub1.body.data.map((s: any) => s.id);
      expect(ids1).toContain(staffSalaryId);
      expect(ids1).toContain(staffCommId);
      expect(ids1).not.toContain(staffHybridId);

      // STRICT PRIVACY AUDIT: zero private/financial/contact fields leaked!
      const allowedTopKeys = [
        'id',
        'fullName',
        'title',
        'avatarUrl',
        'completedBookingsCount',
        'ratingAvg',
        'specialties',
        'services',
      ].sort();
      const allowedSvcKeys = ['serviceId', 'name', 'isSpecialty'].sort();
      for (const member of pub1.body.data) {
        expect(Object.keys(member).sort()).toEqual(allowedTopKeys);
        expect(member.baseSalary).toBeUndefined();
        expect(member.commissionPercent).toBeUndefined();
        expect(member.defaultCommissionPercent).toBeUndefined();
        expect(member.earningType).toBeUndefined();
        expect(member.phone).toBeUndefined();
        for (const svc of member.services) {
          expect(Object.keys(svc).sort()).toEqual(allowedSvcKeys);
          expect(svc.commissionPercent).toBeUndefined();
        }
      }

      // 1-tap toggle staffHybrid online -> now appears in public picker!
      const toggleOn = await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffHybridId}/status`)
        .set('X-Forwarded-For', '10.41.2.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ isOnline: true })
        .expect(200);
      expect(toggleOn.body.isOnline).toBe(true);

      // Filter public picker by serviceId=svcA1Id -> only staffSalary & staffComm (staffHybrid only has svcA2)
      const bySvc = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/staff?serviceId=${svcA1Id}`)
        .set('X-Forwarded-For', '10.41.2.3')
        .expect(200);
      expect(bySvc.body.total).toBe(2);
      expect(bySvc.body.data.map((s: any) => s.id).sort()).toEqual([staffCommId, staffSalaryId].sort());

      // Draft branch -> 404
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}/staff`)
        .set('X-Forwarded-For', '10.41.2.4')
        .expect(404);

      // Unknown branch -> 404
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${randomUUID()}/staff`)
        .set('X-Forwarded-For', '10.41.2.4')
        .expect(404);
    });
  });

  // =========================================================================
  // 3. WALK-IN WORK LOGS, SNAPSHOT IMMUTABILITY & VOIDING
  // =========================================================================

  describe('3. Walk-In Work Logs, Commission Snapshots, Voiding & Audit Probing', () => {
    it('3.1 Rejects invalid work-log payloads (conflicting service+deal, missing item/amount, cross-brand, SALARY override)', async () => {
      // Both serviceId & dealId -> 400
      const conflict = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: svcA1Id, dealId: dealA1Id })
        .expect(400);
      expect(conflict.body.code).toBe('CONFLICTING_WORK_ITEM');

      // Empty item -> 400
      const empty = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ amount: 1500 })
        .expect(400);
      expect(empty.body.code).toBe('WORK_ITEM_REQUIRED');

      // Custom service without amount -> 400
      const noAmt = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ customServiceName: 'Express Trim' })
        .expect(400);
      expect(noAmt.body.code).toBe('AMOUNT_REQUIRED');

      // Cross-brand service -> 400
      const crossSvc = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: svcB1Id })
        .expect(400);
      expect(crossSvc.body.code).toBe('INVALID_SERVICE');

      // Cross-brand deal -> 400
      const crossDeal = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ dealId: dealB1Id })
        .expect(400);
      expect(crossDeal.body.code).toBe('INVALID_DEAL');

      // SALARY staff with commissionPercentOverride > 0 -> 400
      const salOverride = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffSalaryId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: svcA2Id, commissionPercentOverride: 10 })
        .expect(400);
      expect(salOverride.body.code).toBe('INVALID_COMMISSION_OVERRIDE');
    });

    it('3.2 Logs service (branch override price), deal, custom service, SALARY & HYBRID work logs with immutable commission snapshots', async () => {
      // 1) COMMISSION + serviceId (svcA1 branchA1 override: 5000 - 10% = 4500; staff per-service 35% => 1575)
      const log1 = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          serviceId: svcA1Id,
          paymentMethod: PaymentMethod.CASH,
          customerName: 'Hina Tariq',
          customerPhone: '0321 5556677',
          performedAt: '2026-05-01T10:00:00.000Z', // 15:00 PKT on 2026-05-01
        })
        .expect(201);

      logCommServiceId = log1.body.id;
      expect(log1.body.amount).toBe(4500);
      expect(log1.body.serviceName).toBe('Keratin Smooth Treatment');
      expect(log1.body.earningTypeSnapshot).toBe(EarningType.COMMISSION);
      expect(log1.body.commissionPercent).toBe(35);
      expect(log1.body.commissionAmount).toBe(1575);
      expect(log1.body.earningLabel).toBe('Commission: PKR 1,575 (35%)');
      expect(log1.body.customerPhone).toBe('+923215556677');
      expect(log1.body.status).toBe(WorkLogStatus.COMPLETED);

      // 2) COMMISSION + dealId (dealA1 discountedPrice=3200; defaultCommission=20% => 640; CARD)
      const log2 = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          dealId: dealA1Id,
          paymentMethod: PaymentMethod.CARD,
          performedAt: '2026-04-30T19:00:00.000Z', // EXACT 00:00:00 PKT on 2026-05-01!
        })
        .expect(201);

      logCommDealId = log2.body.id;
      expect(log2.body.amount).toBe(3200);
      expect(log2.body.commissionPercent).toBe(20);
      expect(log2.body.commissionAmount).toBe(640);

      // 3) COMMISSION + customServiceName + commissionPercentOverride=50% (to be voided)
      const log3 = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          customServiceName: 'Duplicate Entry Test',
          amount: 1000,
          commissionPercentOverride: 50,
          paymentMethod: PaymentMethod.ONLINE,
          performedAt: '2026-05-01T12:00:00.000Z',
        })
        .expect(201);

      logCommCustomVoidId = log3.body.id;
      expect(log3.body.commissionAmount).toBe(500);

      // 4) SALARY staff log (svcA2=2000; commission=0; ONLINE; at 23:59:59 PKT on 2026-05-01!)
      const log4 = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffSalaryId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          serviceId: svcA2Id,
          paymentMethod: PaymentMethod.ONLINE,
          performedAt: '2026-05-01T18:59:59.000Z', // 23:59:59 PKT on 2026-05-01
        })
        .expect(201);

      logSalaryId = log4.body.id;
      expect(log4.body.amount).toBe(2000);
      expect(log4.body.earningTypeSnapshot).toBe(EarningType.SALARY);
      expect(log4.body.commissionPercent).toBe(0);
      expect(log4.body.commissionAmount).toBe(0);
      expect(log4.body.earningLabel).toBe('Included in Salary');

      // 5) HYBRID staff log (svcA2=2000; applyCommissionToAll set it to 22% => 440; BANK_TRANSFER)
      const log5 = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffHybridId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          serviceId: svcA2Id,
          paymentMethod: PaymentMethod.BANK_TRANSFER,
          performedAt: '2026-05-01T14:00:00.000Z',
        })
        .expect(201);

      logHybridId = log5.body.id;
      expect(log5.body.amount).toBe(2000);
      expect(log5.body.earningTypeSnapshot).toBe(EarningType.HYBRID);
      expect(log5.body.commissionPercent).toBe(22);
      expect(log5.body.commissionAmount).toBe(440);

      // Midnight UTC+5 boundary logs OUTSIDE 2026-05-01 PKT:
      // 2026-04-30T18:59:59.000Z = 2026-04-30 23:59:59 PKT (previous day!)
      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffSalaryId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          customServiceName: 'Prev Day Last Second PKT',
          amount: 1111,
          paymentMethod: PaymentMethod.CASH,
          performedAt: '2026-04-30T18:59:59.000Z',
        })
        .expect(201);

      // 2026-05-01T19:00:00.000Z = 2026-05-02 00:00:00 PKT (next day!)
      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffSalaryId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          customServiceName: 'Next Day First Second PKT',
          amount: 2222,
          paymentMethod: PaymentMethod.CASH,
          performedAt: '2026-05-01T19:00:00.000Z',
        })
        .expect(201);

      // IMMUTABILITY CHECK: Change staffComm's commission rates to 50% -> historical log1 MUST stay 35% / 1575!
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffCommId}`)
        .set('X-Forwarded-For', '10.41.3.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ defaultCommissionPercent: 50, applyCommissionToAll: 50 })
        .expect(200);

      const savedLog1 = await prisma.staffWorkLog.findUniqueOrThrow({ where: { id: logCommServiceId } });
      expect(savedLog1.commissionPercent).toBe(35);
      expect(savedLog1.commissionAmount).toBe(1575);

      // VOID log3 with reason -> succeeds; double-void -> 400 WORK_LOG_ALREADY_VOIDED
      const voidRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/work-logs/${logCommCustomVoidId}/void`)
        .set('X-Forwarded-For', '10.41.3.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Duplicate walk-in entry recorded by mistake' })
        .expect(200);
      expect(voidRes.body.status).toBe(WorkLogStatus.VOIDED);
      expect(voidRes.body.voidReason).toBe('Duplicate walk-in entry recorded by mistake');
      expect(voidRes.body.voidedAt).toBeTruthy();

      const doubleVoid = await request(app.getHttpServer())
        .patch(`/api/v1/owner/work-logs/${logCommCustomVoidId}/void`)
        .set('X-Forwarded-For', '10.41.3.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Trying again' })
        .expect(400);
      expect(doubleVoid.body.code).toBe('WORK_LOG_ALREADY_VOIDED');
    });

    it('3.3 [BUG #1 REGRESSION] Rejects inactive service & branch-unavailable service (isAvailable=false) on POST /owner/staff/:id/work-logs', async () => {
      const inactiveSvcRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.5')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: svcAInactiveId });

      const unavailSvcRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.5')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: svcAUnavailableOnA1Id });

      const accidentalIds = [inactiveSvcRes.body?.id, unavailSvcRes.body?.id].filter(Boolean);
      if (accidentalIds.length) {
        await prisma.staffWorkLog.deleteMany({ where: { id: { in: accidentalIds } } });
      }

      expect({
        inactiveServiceStatus: inactiveSvcRes.status,
        branchUnavailableServiceStatus: unavailSvcRes.status,
      }).toEqual({
        inactiveServiceStatus: 400,
        branchUnavailableServiceStatus: 400,
      });
    });

    it('3.4 [BUG #2 REGRESSION] Rejects inactive, expired & other-branch-only deals on POST /owner/staff/:id/work-logs', async () => {
      const inactiveDealRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ dealId: dealAInactiveId });

      const expiredDealRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ dealId: dealAExpiredId });

      const wrongBranchDealRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ dealId: dealAOtherBranchOnlyId });

      const accidentalIds = [
        inactiveDealRes.body?.id,
        expiredDealRes.body?.id,
        wrongBranchDealRes.body?.id,
      ].filter(Boolean);
      if (accidentalIds.length) {
        await prisma.staffWorkLog.deleteMany({ where: { id: { in: accidentalIds } } });
      }

      expect({
        inactiveDealStatus: inactiveDealRes.status,
        expiredDealStatus: expiredDealRes.status,
        wrongBranchDealStatus: wrongBranchDealRes.status,
      }).toEqual({
        inactiveDealStatus: 400,
        expiredDealStatus: 400,
        wrongBranchDealStatus: 400,
      });
    });

    it('3.5 [BUG #3 REGRESSION] Public staff picker excludes branch-unavailable services (BranchService.isAvailable=false)', async () => {
      const pubUnavail = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/staff?serviceId=${svcAUnavailableOnA1Id}`)
        .set('X-Forwarded-For', '10.41.3.7')
        .expect(200);

      expect(pubUnavail.body.total).toBe(0);
    });

    it('3.6 [BUG #4 REGRESSION] Switching SALARY -> COMMISSION with defaultCommissionPercent does not trap existing assigned services at 0%', async () => {
      const tmpStaffRes = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.3.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Audit Transition Staff',
          title: 'Stylist',
          phone: '03009991122',
          earningType: EarningType.SALARY,
          baseSalary: 30000,
          services: [{ serviceId: svcA2Id }],
        })
        .expect(201);
      const tmpStaffId = tmpStaffRes.body.id as string;

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${tmpStaffId}`)
        .set('X-Forwarded-For', '10.41.3.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ earningType: EarningType.COMMISSION, defaultCommissionPercent: 25 })
        .expect(200);

      const postSwitchLog = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${tmpStaffId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: svcA2Id })
        .expect(201);

      await prisma.staff.delete({ where: { id: tmpStaffId } });

      expect(postSwitchLog.body.commissionPercent).toBe(25);
      expect(postSwitchLog.body.commissionAmount).toBe(500);
    });

    it('3.7 [BUG #5 REGRESSION] Switching COMMISSION -> SALARY preserves earned period commission in totalEarnings', async () => {
      const tmpStaffRes = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.3.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Audit Earnings Switch Staff',
          title: 'Stylist',
          phone: '03009991133',
          earningType: EarningType.COMMISSION,
          defaultCommissionPercent: 25,
          services: [{ serviceId: svcA2Id, commissionPercent: 25 }],
        })
        .expect(201);
      const tmpStaffId = tmpStaffRes.body.id as string;

      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${tmpStaffId}/work-logs`)
        .set('X-Forwarded-For', '10.41.3.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: svcA2Id })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${tmpStaffId}`)
        .set('X-Forwarded-For', '10.41.3.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ earningType: EarningType.SALARY, baseSalary: 30000 })
        .expect(200);

      const earningsAfterSwitch = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${tmpStaffId}/earnings?period=all_time`)
        .set('X-Forwarded-For', '10.41.3.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      await prisma.staff.delete({ where: { id: tmpStaffId } });

      expect(earningsAfterSwitch.body.earnings.commissionEarned).toBe(500);
      expect(earningsAfterSwitch.body.earnings.totalEarnings).toBe(30500);
    });
  });

  // =========================================================================
  // 4. RBAC & CROSS-OWNER IDOR ISOLATION ACROSS ALL 10 OWNER ENDPOINTS
  // =========================================================================

  describe('4. RBAC & Cross-Owner IDOR Isolation (All 10 Owner Endpoints)', () => {
    it('4.1 Blocks unauthenticated (401), Customer (403) & Admin (403) on owner staff endpoints', async () => {
      await request(app.getHttpServer()).get('/api/v1/owner/staff').set('X-Forwarded-For', '10.41.4.1').expect(401);

      await request(app.getHttpServer())
        .get('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.4.1')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary`)
        .set('X-Forwarded-For', '10.41.4.1')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(403);
    });

    it('4.2 Blocks Owner B (403 FORBIDDEN) on ALL 10 Owner Staff / WorkLog / DailySummary endpoints for Owner A resources', async () => {
      // 1) POST /owner/staff on Owner A branch
      await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({
          branchId: branchA1Id,
          fullName: 'Intruder',
          title: 'Stylist',
          phone: '03001119999',
          earningType: EarningType.COMMISSION,
        })
        .expect(403);

      // 2) GET /owner/staff?branchId=<Owner A branch>
      await request(app.getHttpServer())
        .get(`/api/v1/owner/staff?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // 3) GET /owner/staff/:id
      await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffCommId}`)
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // 4) PATCH /owner/staff/:id
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffCommId}`)
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ fullName: 'Hacked' })
        .expect(403);

      // 5) PATCH /owner/staff/:id/status
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffCommId}/status`)
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ isOnline: false })
        .expect(403);

      // 6) DELETE /owner/staff/:id
      await request(app.getHttpServer())
        .delete(`/api/v1/owner/staff/${staffCommId}`)
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // 7) GET /owner/staff/:id/earnings
      await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffCommId}/earnings`)
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // 8) POST /owner/staff/:id/work-logs
      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ customServiceName: 'IDOR Job', amount: 1000 })
        .expect(403);

      // 9) PATCH /owner/work-logs/:logId/void
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/work-logs/${logCommServiceId}/void`)
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ reason: 'Cross-owner void attempt' })
        .expect(403);

      // 10) GET /owner/branches/:branchId/daily-summary
      await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=2026-05-01`)
        .set('X-Forwarded-For', '10.41.4.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);
    });
  });

  // =========================================================================
  // 5. STAFF EARNINGS & TIMEZONE-AWARE SHOP CLOSE DAILY SUMMARY
  // =========================================================================

  describe('5. Staff Earnings & Timezone-Aware Shop Close Daily Summary', () => {
    it('5.1 Computes staff earnings across named periods, custom dates, recordStatus filters & rejects bad dates', async () => {
      // Invalid calendar date -> 400 INVALID_DATE
      const badDate = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffCommId}/earnings?from=2026-02-31&to=2026-03-01`)
        .set('X-Forwarded-For', '10.41.5.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(400);
      expect(badDate.body.code).toBe('INVALID_DATE');

      // from > to -> 400 INVALID_DATE_RANGE
      const badRange = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffCommId}/earnings?from=2026-05-10&to=2026-05-01`)
        .set('X-Forwarded-For', '10.41.5.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(400);
      expect(badRange.body.code).toBe('INVALID_DATE_RANGE');

      // Custom range 2026-05-01..2026-05-01 for COMMISSION staff (2 completed: 4500+3200=7700, comm: 1575+640=2215; 1 voided excluded!)
      const customRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffCommId}/earnings?from=2026-05-01&to=2026-05-01&recordStatus=all`)
        .set('X-Forwarded-For', '10.41.5.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(customRes.body.period).toBe('custom');
      expect(customRes.body.range).toEqual({
        startUtc: '2026-04-30T19:00:00.000Z',
        endUtc: '2026-05-01T19:00:00.000Z',
        timezone: 'Asia/Karachi',
      });
      expect(customRes.body.earnings).toEqual({
        totalEarnings: 2215,
        baseSalary: 0,
        commissionEarned: 2215,
        grossRevenue: 7700,
        completedCount: 2,
        avgPerJob: 3850,
      });
      expect(customRes.body.statusCounts).toEqual({
        all: 3,
        completed: 2,
        confirmed: 0,
        pending: 0,
        cancelled: 0,
        voided: 1,
      });
      expect(customRes.body.total).toBe(3);

      // recordStatus=voided returns only the voided record
      const voidedOnly = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffCommId}/earnings?from=2026-05-01&to=2026-05-01&recordStatus=voided`)
        .set('X-Forwarded-For', '10.41.5.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(voidedOnly.body.total).toBe(1);
      expect(voidedOnly.body.records[0].id).toBe(logCommCustomVoidId);

      // Open-ended `from` without `to` works cleanly
      const openFrom = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffCommId}/earnings?from=2026-05-01&recordStatus=completed`)
        .set('X-Forwarded-For', '10.41.5.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(openFrom.body.range.startUtc).toBe('2026-04-30T19:00:00.000Z');
      expect(openFrom.body.range.endUtc).toBeNull();
      expect(openFrom.body.total).toBe(2);

      // Named periods: all_time, today, this_week, this_month
      for (const period of ['all_time', 'today', 'this_week', 'this_month']) {
        const res = await request(app.getHttpServer())
          .get(`/api/v1/owner/staff/${staffHybridId}/earnings?period=${period}`)
          .set('X-Forwarded-For', '10.41.5.2')
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200);
        expect(res.body.period).toBe(period);
        if (period === 'all_time') {
          expect(res.body.earnings).toEqual({
            totalEarnings: 25440, // baseSalary 25000 + commission 440
            baseSalary: 25000,
            commissionEarned: 440,
            grossRevenue: 2000,
            completedCount: 1,
            avgPerJob: 2000,
          });
        }
      }
    });

    it('5.2 Computes timezone-aware Shop Close Daily Summary with exact UTC+5 midnight cutoffs, payment split & net owner revenue', async () => {
      // Invalid calendar date -> 400 INVALID_DATE
      const badSummaryDate = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=2026-02-31`)
        .set('X-Forwarded-For', '10.41.5.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(400);
      expect(badSummaryDate.body.code).toBe('INVALID_DATE');

      // 2026-05-01 PKT summary:
      // - staffComm: 4500 CASH (comm 1575) + 3200 CARD (comm 640) = 7700 rev, 2215 comm (voided 1000 ONLINE excluded!)
      // - staffSalary: 2000 ONLINE (comm 0) [boundary logs 1111 @ 2026-04-30 23:59:59 PKT and 2222 @ 2026-05-02 00:00:00 PKT excluded!]
      // - staffHybrid: 2000 BANK_TRANSFER (comm 440)
      // Totals: jobs=4, revenue=11700, cash=4500, card=3200, online=2000, bankTransfer=2000, commPayable=2655, netOwner=9045
      const sumRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=2026-05-01`)
        .set('X-Forwarded-For', '10.41.5.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(sumRes.body.date).toBe('2026-05-01');
      expect(sumRes.body.range).toEqual({
        startUtc: '2026-04-30T19:00:00.000Z',
        endUtc: '2026-05-01T19:00:00.000Z',
      });
      expect(sumRes.body.totals).toEqual({
        totalJobs: 4,
        totalRevenue: 11700,
        cashTotal: 4500,
        cardTotal: 3200,
        onlineTotal: 2000,
        bankTransferTotal: 2000,
        totalStaffCommissionPayable: 2655,
        netOwnerRevenue: 9045,
        totalExpenses: 0,
        cashExpenses: 0,
        expensesCount: 0,
        netCashInDrawer: 4500,
        netProfitAfterExpenses: 9045,
      });

      // Verify staffBreakdown sorting: Zara (7700) first, then Areeba & Maham (2000 each, alpha order)
      expect(sumRes.body.staffBreakdown.length).toBe(3);
      expect(sumRes.body.staffBreakdown[0].staffId).toBe(staffCommId);
      expect(sumRes.body.staffBreakdown[0]).toMatchObject({
        jobsCount: 2,
        revenueGenerated: 7700,
        commissionEarned: 2215,
        cashCollected: 4500,
        cardCollected: 3200,
        onlineCollected: 0,
        bankTransferCollected: 0,
      });

      // Verify 2026-04-30 PKT captures the 2026-04-30T18:59:59Z (23:59:59 PKT) log ONLY (1111 CASH)
      const prevDayRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=2026-04-30`)
        .set('X-Forwarded-For', '10.41.5.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(prevDayRes.body.totals.totalJobs).toBe(1);
      expect(prevDayRes.body.totals.totalRevenue).toBe(1111);
      expect(prevDayRes.body.totals.cashTotal).toBe(1111);

      // Verify 2026-05-02 PKT captures the 2026-05-01T19:00:00Z (00:00:00 PKT) log ONLY (2222 CASH)
      const nextDayRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=2026-05-02`)
        .set('X-Forwarded-For', '10.41.5.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(nextDayRes.body.totals.totalJobs).toBe(1);
      expect(nextDayRes.body.totals.totalRevenue).toBe(2222);
    });
  });

  // =========================================================================
  // 6. HARD DELETE (0 LOGS) VS SOFT DELETE (>= 1 LOG)
  // =========================================================================

  describe('6. Hard Delete (0 Logs) vs Soft Delete (>= 1 Log)', () => {
    it('6.1 Hard-deletes staff with 0 work logs and releases STAFF_AVATAR', async () => {
      const delRes = await request(app.getHttpServer())
        .delete(`/api/v1/owner/staff/${staffHardDeleteId}`)
        .set('X-Forwarded-For', '10.41.6.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(delRes.body.deleted).toBe(true);
      expect(delRes.body.softDeleted).toBe(false);

      // Row completely removed & avatar released
      const dbRow = await prisma.staff.findUnique({ where: { id: staffHardDeleteId } });
      expect(dbRow).toBeNull();
      const releasedAvatar = await prisma.mediaAsset.findUnique({ where: { id: avatarHardDelId } });
      expect(releasedAvatar?.usedBy).toBeNull();
    });

    it('6.2 Soft-deletes staff with work logs: hides from active lists & public picker, blocks new logs, preserves daily summary & historical earnings', async () => {
      const delRes = await request(app.getHttpServer())
        .delete(`/api/v1/owner/staff/${staffHybridId}`)
        .set('X-Forwarded-For', '10.41.6.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(delRes.body.deleted).toBe(true);
      expect(delRes.body.softDeleted).toBe(true);

      // Hidden from owner active list & public picker
      const listRes = await request(app.getHttpServer())
        .get('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.6.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(listRes.body.data.map((s: any) => s.id)).not.toContain(staffHybridId);

      const pubRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/staff`)
        .set('X-Forwarded-For', '10.41.6.2')
        .expect(200);
      expect(pubRes.body.data.map((s: any) => s.id)).not.toContain(staffHybridId);

      // Direct detail, update, status, new work-log, second delete -> 404 STAFF_NOT_FOUND
      await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffHybridId}`)
        .set('X-Forwarded-For', '10.41.6.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffHybridId}/work-logs`)
        .set('X-Forwarded-For', '10.41.6.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ customServiceName: 'Ghost Log', amount: 1000 })
        .expect(404);

      await request(app.getHttpServer())
        .delete(`/api/v1/owner/staff/${staffHybridId}`)
        .set('X-Forwarded-For', '10.41.6.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(404);

      // Historical earnings STILL accessible to owner (200)!
      const exEarnings = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffHybridId}/earnings?period=all_time`)
        .set('X-Forwarded-For', '10.41.6.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(exEarnings.body.earnings.grossRevenue).toBe(2000);
      expect(exEarnings.body.earnings.commissionEarned).toBe(440);

      // Shop Close Daily Summary on 2026-05-01 STILL preserves ex-staff & totals!
      const summaryAfter = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=2026-05-01`)
        .set('X-Forwarded-For', '10.41.6.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(summaryAfter.body.totals.totalRevenue).toBe(11700);
      expect(summaryAfter.body.totals.netOwnerRevenue).toBe(9045);
      expect(summaryAfter.body.staffBreakdown.map((r: any) => r.staffId)).toContain(staffHybridId);
    });
  });

  // =========================================================================
  // 7. POST.staffId AUTO-FILL, VALIDATION & OWNER DELETE /users/me CASCADE
  // =========================================================================

  describe('7. Post.staffId FK Auto-Fill, Validation & Owner Account Cascade Deletion', () => {
    it('7.1 Auto-fills stylist name, role & avatarUrl on POST /owner/posts and rejects soft-deleted / cross-brand staffId', async () => {
      const postImg1 = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE);
      const postImg2 = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE);

      // Reject soft-deleted staffId -> 400 INVALID_STAFF
      const delStaffPost = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.41.7.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          caption: 'Deleted stylist test',
          categoryId: rootCatId,
          staffId: staffHybridId,
          media: [{ mediaId: postImg1 }],
        })
        .expect(400);
      expect(delStaffPost.body.code).toBe('INVALID_STAFF');

      // Reject cross-brand staffId -> 400 INVALID_STAFF
      const crossStaffPost = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.41.7.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          caption: 'Cross-brand stylist test',
          categoryId: rootCatId,
          staffId: staffB1Id,
          media: [{ mediaId: postImg1 }],
        })
        .expect(400);
      expect(crossStaffPost.body.code).toBe('INVALID_STAFF');

      // Valid staffId without taggedStylistName/Role -> auto-fills from Staff record!
      const postRes = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.41.7.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          caption: 'Keratin glow transformation',
          categoryId: rootCatId,
          staffId: staffSalaryId,
          media: [{ mediaId: postImg1 }],
        })
        .expect(201);

      const postId = postRes.body.id;
      expect(postRes.body.staffId).toBe(staffSalaryId);
      expect(postRes.body.taggedStylistName).toBe('Maham Tariq');
      expect(postRes.body.taggedStylistRole).toBe('Master Hair Artist');
      expect(postRes.body.stylist).toMatchObject({
        id: staffSalaryId,
        fullName: 'Maham Tariq',
        role: 'Master Hair Artist',
      });
      expect(postRes.body.stylist.avatarUrl).toBeTruthy();

      // PATCH /owner/posts/:id relinks to staffCommId -> auto-fills Zara Ahmed + avatarUrl
      const patchRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/posts/${postId}`)
        .set('X-Forwarded-For', '10.41.7.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ staffId: staffCommId, media: [{ mediaId: postImg2 }] })
        .expect(200);
      expect(patchRes.body.staffId).toBe(staffCommId);
      expect(patchRes.body.taggedStylistName).toBe('Zara Ahmed');
      expect(patchRes.body.taggedStylistRole).toBe('Bridal Specialist');
      expect(patchRes.body.stylist.avatarUrl).toBeTruthy();

      // Clean up test post
      await request(app.getHttpServer())
        .delete(`/api/v1/owner/posts/${postId}`)
        .set('X-Forwarded-For', '10.41.7.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
    });

    it('7.2 DELETE /users/me cleanly cascades Owner with Brand + Branch + Staff (STAFF_AVATAR) + StaffWorkLogs + Posts with zero FK crash', async () => {
      const cOwner = await registerAndVerify(
        ownerCascadeEmail,
        'Cascade Owner',
        'OWNER',
        'CascadePass123',
        '10.41.7.2',
      );

      const logoId = await seedMediaAsset(cOwner.userId, MediaPurpose.BRAND_LOGO);
      const staffAvId = await seedMediaAsset(cOwner.userId, MediaPurpose.STAFF_AVATAR);
      const postImgId = await seedMediaAsset(cOwner.userId, MediaPurpose.POST_IMAGE);

      const brand = await prisma.brand.create({
        data: { ownerId: cOwner.userId, name: `Cascade Salon ${runId}`, logoId },
      });
      const branch = await prisma.branch.create({
        data: {
          brandId: brand.id,
          name: 'Cascade Branch',
          phone: '+923008889900',
          addressLine: 'Clifton, Karachi',
          cityId: karachiCityId,
          latitude: 24.81,
          longitude: 67.03,
          type: SalonType.UNISEX,
          status: BranchStatus.APPROVED,
        },
      });
      const svc = await prisma.service.create({
        data: { brandId: brand.id, categoryId: rootCatId, name: 'Cascade Cut', price: 1500 },
      });

      // Create staff with STAFF_AVATAR via API
      const stRes = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', '10.41.7.2')
        .set('Authorization', `Bearer ${cOwner.token}`)
        .send({
          branchId: branch.id,
          fullName: 'Cascade Stylist',
          title: 'Stylist',
          phone: '03005554433',
          avatarId: staffAvId,
          earningType: EarningType.COMMISSION,
          defaultCommissionPercent: 25,
          services: [{ serviceId: svc.id }],
        })
        .expect(201);

      // Log walk-in work
      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${stRes.body.id}/work-logs`)
        .set('X-Forwarded-For', '10.41.7.2')
        .set('Authorization', `Bearer ${cOwner.token}`)
        .send({ serviceId: svc.id })
        .expect(201);

      // Create post linked to staff
      await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.41.7.2')
        .set('Authorization', `Bearer ${cOwner.token}`)
        .send({
          branchId: branch.id,
          caption: 'Cascade post',
          categoryId: rootCatId,
          staffId: stRes.body.id,
          media: [{ mediaId: postImgId }],
        })
        .expect(201);

      // DELETE /users/me -> MUST succeed with 200 and zero FK constraint violations!
      await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('X-Forwarded-For', '10.41.7.2')
        .set('Authorization', `Bearer ${cOwner.token}`)
        .send({ password: 'CascadePass123' })
        .expect(200);

      // Verify full cleanup in DB
      expect(await prisma.user.findUnique({ where: { id: cOwner.userId } })).toBeNull();
      expect(await prisma.brand.findUnique({ where: { id: brand.id } })).toBeNull();
      expect(await prisma.staff.findUnique({ where: { id: stRes.body.id } })).toBeNull();
      expect(await prisma.staffWorkLog.count({ where: { brandId: brand.id } })).toBe(0);
      expect(await prisma.mediaAsset.count({ where: { ownerId: cOwner.userId } })).toBe(0);
    });
  });

  // =========================================================================
  // 8. LATENCY BENCHMARKS (< 500ms)
  // =========================================================================

  describe('8. Latency Benchmarks (< 500ms per Staff/Earnings/DailySummary/Public endpoint)', () => {
    it('8.1 Measures & asserts < 500ms response latency across all key Staff & Daily Summary endpoints', async () => {
      const getBenchmarks: Array<{ name: string; path: string; token?: string }> = [
        { name: 'GET /owner/staff', path: '/api/v1/owner/staff', token: ownerAToken },
        { name: 'GET /owner/staff/:id', path: `/api/v1/owner/staff/${staffCommId}`, token: ownerAToken },
        {
          name: 'GET /owner/staff/:id/earnings',
          path: `/api/v1/owner/staff/${staffCommId}/earnings?period=all_time`,
          token: ownerAToken,
        },
        {
          name: 'GET /owner/branches/:branchId/daily-summary',
          path: `/api/v1/owner/branches/${branchA1Id}/daily-summary?date=2026-05-01`,
          token: ownerAToken,
        },
        { name: 'GET /salons/:branchId/staff', path: `/api/v1/salons/${branchA1Id}/staff` },
      ];

      for (const item of getBenchmarks) {
        const start = performance.now();
        const req = request(app.getHttpServer())
          .get(item.path)
          .set('X-Forwarded-For', '10.41.8.1');
        if (item.token) req.set('Authorization', `Bearer ${item.token}`);
        await req.expect(200);
        const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
        latencyReport[item.name] = elapsedMs;
        expect(elapsedMs).toBeLessThan(500);
      }

      // Measure PATCH /owner/staff/:id/status
      const statusStart = performance.now();
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/staff/${staffCommId}/status`)
        .set('X-Forwarded-For', '10.41.8.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ isOnline: true })
        .expect(200);
      latencyReport['PATCH /owner/staff/:id/status'] = Math.round((performance.now() - statusStart) * 100) / 100;
      expect(latencyReport['PATCH /owner/staff/:id/status']).toBeLessThan(500);

      // Measure POST /owner/staff/:id/work-logs
      const logStart = performance.now();
      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffCommId}/work-logs`)
        .set('X-Forwarded-For', '10.41.8.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ customServiceName: 'Latency Bench Trim', amount: 1200 })
        .expect(201);
      latencyReport['POST /owner/staff/:id/work-logs'] = Math.round((performance.now() - logStart) * 100) / 100;
      expect(latencyReport['POST /owner/staff/:id/work-logs']).toBeLessThan(500);
    });
  });
});
