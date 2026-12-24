import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BookingSource,
  BookingStatus,
  BranchStatus,
  CancelledBy,
  DevicePlatform,
  EarningType,
  MediaPurpose,
  NotificationType,
  PaymentMethod,
  PaymentStatus,
  SalonType,
  Weekday,
} from '@prisma/client';
import cookieParser from 'cookie-parser';
import { createHmac, randomUUID } from 'crypto';
import helmet from 'helmet';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import {
  addDaysToDateString,
  getLocalDateString,
  getWeekdayForDateString,
} from '../src/common/utils/time.util';
import { MailService } from '../src/modules/mail/mail.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

const ALL_WEEKDAYS: Weekday[] = [
  Weekday.MONDAY,
  Weekday.TUESDAY,
  Weekday.WEDNESDAY,
  Weekday.THURSDAY,
  Weekday.FRIDAY,
  Weekday.SATURDAY,
  Weekday.SUNDAY,
];

describe('Sprint 3 & Edit Salon Profile — Exhaustive E2E QA, Concurrency, Accounting & Security Audit', () => {
  jest.setTimeout(90000);

  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;

  const runId = Date.now();
  const otpSecret =
    process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

  const ownerAEmail = `s3_ownera_${runId}@example.com`;
  const ownerBEmail = `s3_ownerb_${runId}@example.com`;
  const ownerNoBrandEmail = `s3_nobrand_${runId}@example.com`;
  const customer1Email = `s3_cust1_${runId}@example.com`;
  const customer2Email = `s3_cust2_${runId}@example.com`;

  let ownerAToken = '';
  let ownerAId = '';
  let ownerBToken = '';
  let ownerBId = '';
  let ownerNoBrandToken = '';
  let ownerNoBrandId = '';
  let customer1Token = '';
  let customer1Id = '';
  let customer2Token = '';
  let customer2Id = '';

  let karachiCityId = '';
  let lahoreCityId = '';
  let inactiveCityId = '';
  let rootCatId = '';

  // Brand A & Branches
  let brandAId = '';
  let brandALogo1Id = '';
  let brandALogo2Id = '';
  let branchA1Id = ''; // APPROVED, Asia/Karachi, PKR (primary booking/schedule branch)
  let branchA2Id = ''; // APPROVED, Asia/Dubai, AED (timezone/currency isolation + custom currency)
  let branchAcctId = ''; // APPROVED, Asia/Karachi, PKR (clean dedicated accounting branch)
  let branchDraftId = '';
  let branchRejectedId = '';
  let branchPendingId = '';
  let branchSuspendedId = '';
  let branchA1Img1Id = '';
  let branchA1Img2Id = '';
  let branchA1Img3Id = '';
  let branchA1Img4Id = '';
  let brandBLogoId = '';
  let branchBImgId = '';

  // Brand B (cross-tenant IDOR target)
  let brandBId = '';
  let branchB1Id = '';
  let svcB1Id = '';
  let dealB1Id = '';
  let staffB1Id = '';

  // Brand A Catalog
  let svcHaircutId = ''; // Base 2000/60m; branchA1 override price=2500, discount=20% => 2000, duration=45m
  let svcBlowoutId = ''; // Base 1500, discount=10% => 1350, duration=30m
  let svcFacialId = ''; // Base 3000, 0% => 3000, duration=60m
  let svcInactiveId = '';
  let svcUnavailableOnA1Id = '';
  let svcUnassignedId = ''; // Active service with ZERO staff assigned (MEDIUM-1 test)
  let dealBridalId = ''; // 4000 PKR, items=[svcHaircut, svcBlowout] => 75m on branchA1
  let dealExpiredId = '';
  let dealBranchA2OnlyId = '';

  // Brand A Staff (branchA1)
  let staffCommId = ''; // COMMISSION 20% default, haircut 30% specialty, blowout 15%
  let staffHybridId = ''; // HYBRID 25000 base, 10% default, facial 25% specialty
  let staffSalaryId = ''; // SALARY 50000 base
  let staffOfflineId = ''; // COMMISSION 20%, isOnline=false
  let staffSoftDeleteId = ''; // COMMISSION 15%, online — will be soft-deleted after booking

  // Branch A2 & Accounting Branch Staff
  let staffA2Id = '';
  let staffAcctCommId = ''; // COMMISSION 20% default, haircut 30%
  let staffAcctHybridId = ''; // HYBRID 25000 base, 10% default, facial 25%
  let staffAcctSalaryId = ''; // SALARY 50000 base

  // Dynamic calendar dates in Asia/Karachi (flakiness-proof)
  let todayKarachi = '';
  let yesterdayKarachi = '';
  let futureOpenDate = ''; // tomorrow (+1) — open 09:00..21:00
  let futureOpenDate2 = ''; // day+2 — open 09:00..21:00
  let closedDate = ''; // day+3 — closed weekday
  let futureDubaiDate = ''; // tomorrow in Asia/Dubai

  const latencyReport: Record<string, number> = {};

  let ipCounter = 1;
  const nextIp = () => {
    ipCounter += 1;
    const third = Math.floor(ipCounter / 250) % 250;
    const fourth = (ipCounter % 250) + 1;
    return `10.55.${third}.${fourth}`;
  };

  const registerAndVerify = async (
    email: string,
    fullName: string,
    role: 'CUSTOMER' | 'OWNER',
    password: string,
  ) => {
    const ip = nextIp();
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

    const code = '579135';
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
          dateOfBirth: '1996-06-15',
          phone: '03001234567',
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
    usedBy: string | null = null,
    confirmedAt: Date | null = new Date(),
  ) => {
    const asset = await prisma.mediaAsset.create({
      data: {
        ownerId,
        purpose,
        key: `${purpose.toLowerCase()}/${ownerId}/s3-${randomUUID()}.webp`,
        mimeType: 'image/webp',
        width: 800,
        height: 600,
        sizeBytes: 54_000,
        usedBy,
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

    // Calendar anchor dates in Asia/Karachi & Asia/Dubai
    const now = new Date();
    todayKarachi = getLocalDateString(now, 'Asia/Karachi');
    yesterdayKarachi = addDaysToDateString(todayKarachi, -1);
    futureOpenDate = addDaysToDateString(todayKarachi, 1);
    futureOpenDate2 = addDaysToDateString(todayKarachi, 2);
    closedDate = addDaysToDateString(todayKarachi, 3);
    futureDubaiDate = addDaysToDateString(getLocalDateString(now, 'Asia/Dubai'), 1);

    const closedWeekday = getWeekdayForDateString(closedDate);
    const openWeekdays = ALL_WEEKDAYS.filter((d) => d !== closedWeekday);

    // Fetch cities
    const citiesRes = await request(app.getHttpServer())
      .get('/api/v1/locations/cities?countryCode=PK')
      .set('X-Forwarded-For', nextIp())
      .expect(200);
    const karachi = citiesRes.body.find((c: any) => c.name === 'Karachi') ?? citiesRes.body[0];
    const lahore =
      citiesRes.body.find((c: any) => c.name === 'Lahore') ??
      citiesRes.body.find((c: any) => c.id !== karachi.id) ??
      karachi;
    karachiCityId = karachi.id;
    lahoreCityId = lahore.id;

    // Seed temporary inactive city for city validation tests
    const inactiveCity = await prisma.city.create({
      data: {
        name: `GhostCity_${runId}`,
        province: 'TestProvince',
        countryCode: 'PK',
        isActive: false,
      },
    });
    inactiveCityId = inactiveCity.id;

    // Fetch seeded category
    const catsRes = await request(app.getHttpServer())
      .get('/api/v1/categories')
      .set('X-Forwarded-For', nextIp())
      .expect(200);
    rootCatId = catsRes.body.data[0].id;

    // Register actors
    const oa = await registerAndVerify(ownerAEmail, 'Amina Owner A', 'OWNER', 'OwnerPass123!');
    ownerAToken = oa.token;
    ownerAId = oa.userId;

    const ob = await registerAndVerify(ownerBEmail, 'Hamza Owner B', 'OWNER', 'OwnerPass123!');
    ownerBToken = ob.token;
    ownerBId = ob.userId;

    const onb = await registerAndVerify(
      ownerNoBrandEmail,
      'NoBrand Owner',
      'OWNER',
      'OwnerPass123!',
    );
    ownerNoBrandToken = onb.token;
    ownerNoBrandId = onb.userId;

    const c1 = await registerAndVerify(customer1Email, 'Hira Customer One', 'CUSTOMER', 'CustPass123!');
    customer1Token = c1.token;
    customer1Id = c1.userId;

    const c2 = await registerAndVerify(customer2Email, 'Zara Customer Two', 'CUSTOMER', 'CustPass123!');
    customer2Token = c2.token;
    customer2Id = c2.userId;

    // Seed media assets
    brandALogo1Id = await seedMediaAsset(ownerAId, MediaPurpose.BRAND_LOGO);
    brandALogo2Id = await seedMediaAsset(ownerAId, MediaPurpose.BRAND_LOGO);
    branchA1Img1Id = await seedMediaAsset(ownerAId, MediaPurpose.BRANCH_IMAGE);
    branchA1Img2Id = await seedMediaAsset(ownerAId, MediaPurpose.BRANCH_IMAGE);
    branchA1Img3Id = await seedMediaAsset(ownerAId, MediaPurpose.BRANCH_IMAGE);
    branchA1Img4Id = await seedMediaAsset(ownerAId, MediaPurpose.BRANCH_IMAGE);
    brandBLogoId = await seedMediaAsset(ownerBId, MediaPurpose.BRAND_LOGO);
    branchBImgId = await seedMediaAsset(ownerBId, MediaPurpose.BRANCH_IMAGE);

    // Seed Brand A
    const brandA = await prisma.brand.create({
      data: {
        ownerId: ownerAId,
        name: `Aura Luxe Studio ${runId}`,
        bio: 'Signature hair & spa parlour',
        logoId: brandALogo1Id,
        currency: 'PKR',
        verifiedAt: new Date(),
        branchLimit: 10,
      },
    });
    brandAId = brandA.id;
    await prisma.mediaAsset.update({
      where: { id: brandALogo1Id },
      data: { usedBy: `BRAND:${brandA.id}` },
    });

    // Seed Branch A1 (APPROVED, Asia/Karachi, PKR, open 6 days 09:00..21:00)
    const branchA1 = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'Clifton Flagship',
        phone: '+923001110001',
        addressLine: 'Plot 12, Block 4, Clifton, Karachi',
        cityId: karachiCityId,
        latitude: null,
        longitude: null,
        type: SalonType.LADIES,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(Date.now() - 10_000),
        step1CompletedAt: new Date(),
        step3CompletedAt: new Date(),
        hours: {
          create: openWeekdays.map((day) => ({
            day,
            opensAtMin: 540, // 09:00
            closesAtMin: 1260, // 21:00
          })),
        },
        images: {
          create: [
            { mediaId: branchA1Img1Id, sortOrder: 0 },
            { mediaId: branchA1Img2Id, sortOrder: 1 },
          ],
        },
      },
    });
    branchA1Id = branchA1.id;
    await prisma.mediaAsset.updateMany({
      where: { id: { in: [branchA1Img1Id, branchA1Img2Id] } },
      data: { usedBy: `BRANCH:${branchA1.id}` },
    });

    // Seed Branch A2 (APPROVED, Asia/Dubai, AED — custom currency + timezone test)
    const branchA2 = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'Dubai Marina Lounge',
        phone: '+971501234567',
        addressLine: 'Tower B, Marina Walk, Dubai',
        cityId: karachiCityId,
        latitude: 25.0805,
        longitude: 55.1403,
        type: SalonType.UNISEX,
        timezone: 'Asia/Dubai',
        currency: 'AED',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(Date.now() - 20_000),
        hours: {
          create: ALL_WEEKDAYS.map((day) => ({
            day,
            opensAtMin: 540, // 09:00
            closesAtMin: 1200, // 20:00
          })),
        },
      },
    });
    branchA2Id = branchA2.id;

    // Seed dedicated Accounting Branch (APPROVED, Asia/Karachi, PKR, open 7 days 09:00..21:00)
    const branchAcct = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'DHA Accounting Hub',
        phone: '+923001110099',
        addressLine: 'Phase 6 Bukhari Commercial, Karachi',
        cityId: karachiCityId,
        type: SalonType.UNISEX,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(Date.now() - 30_000),
        hours: {
          create: ALL_WEEKDAYS.map((day) => ({
            day,
            opensAtMin: 540,
            closesAtMin: 1260,
          })),
        },
      },
    });
    branchAcctId = branchAcct.id;

    // Seed DRAFT, REJECTED, PENDING_APPROVAL, SUSPENDED branches under Brand A
    const [bDraft, bRejected, bPending, bSuspended] = await Promise.all([
      prisma.branch.create({
        data: {
          brandId: brandA.id,
          name: 'Draft Branch',
          phone: '+923001110002',
          addressLine: '123 Draft Lane, Karachi',
          cityId: karachiCityId,
          type: SalonType.LADIES,
          timezone: 'Asia/Karachi',
          currency: 'PKR',
          status: BranchStatus.DRAFT,
        },
      }),
      prisma.branch.create({
        data: {
          brandId: brandA.id,
          name: 'Rejected Branch',
          phone: '+923001110003',
          addressLine: '123 Rejected Road, Karachi',
          cityId: karachiCityId,
          type: SalonType.LADIES,
          timezone: 'Asia/Karachi',
          currency: 'PKR',
          status: BranchStatus.REJECTED,
          rejectionReason: 'Blurry storefront photo',
        },
      }),
      prisma.branch.create({
        data: {
          brandId: brandA.id,
          name: 'Pending Branch',
          phone: '+923001110004',
          addressLine: '123 Pending Ave, Karachi',
          cityId: karachiCityId,
          type: SalonType.LADIES,
          timezone: 'Asia/Karachi',
          currency: 'PKR',
          status: BranchStatus.PENDING_APPROVAL,
          submittedAt: new Date(),
        },
      }),
      prisma.branch.create({
        data: {
          brandId: brandA.id,
          name: 'Suspended Branch',
          phone: '+923001110005',
          addressLine: '123 Suspended Blvd, Karachi',
          cityId: karachiCityId,
          type: SalonType.LADIES,
          timezone: 'Asia/Karachi',
          currency: 'PKR',
          status: BranchStatus.SUSPENDED,
        },
      }),
    ]);
    branchDraftId = bDraft.id;
    branchRejectedId = bRejected.id;
    branchPendingId = bPending.id;
    branchSuspendedId = bSuspended.id;

    // Seed Brand B + Branch B1 + Service B1 + Deal B1 + Staff B1
    const brandB = await prisma.brand.create({
      data: {
        ownerId: ownerBId,
        name: `Rival Cuts ${runId}`,
        currency: 'PKR',
        verifiedAt: new Date(),
      },
    });
    brandBId = brandB.id;

    const branchB1 = await prisma.branch.create({
      data: {
        brandId: brandB.id,
        name: 'Gulshan Branch',
        phone: '+923002220001',
        addressLine: 'Block 10, Gulshan, Karachi',
        cityId: karachiCityId,
        type: SalonType.GENTS,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        hours: {
          create: ALL_WEEKDAYS.map((day) => ({
            day,
            opensAtMin: 540,
            closesAtMin: 1260,
          })),
        },
      },
    });
    branchB1Id = branchB1.id;

    const svcB1 = await prisma.service.create({
      data: {
        brandId: brandB.id,
        categoryId: rootCatId,
        name: 'Rival Haircut',
        price: 1500,
        durationMin: 30,
        isActive: true,
      },
    });
    svcB1Id = svcB1.id;

    const dealB1 = await prisma.deal.create({
      data: {
        brandId: brandB.id,
        name: 'Rival Grooming Pack',
        discountedPrice: 2500,
        isActive: true,
        items: { create: [{ serviceId: svcB1.id, sortOrder: 0 }] },
      },
    });
    dealB1Id = dealB1.id;

    const staffB1 = await prisma.staff.create({
      data: {
        brandId: brandB.id,
        branchId: branchB1.id,
        fullName: 'Rival Stylist B',
        title: 'Barber',
        phone: '+923002229999',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 20,
        isOnline: true,
      },
    });
    staffB1Id = staffB1.id;

    // Seed Brand A Services
    const svcHaircut = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        name: 'Precision Haircut',
        price: 2000,
        discountPercent: 0,
        durationMin: 60,
        isActive: true,
        branchOverrides: {
          create: {
            branchId: branchA1.id,
            priceOverride: 2500,
            discountPercentOverride: 20, // effective 2000
            durationMinOverride: 45,
            isAvailable: true,
          },
        },
      },
    });
    svcHaircutId = svcHaircut.id;

    const svcBlowout = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        name: 'Silk Blowout',
        price: 1500,
        discountPercent: 10, // effective 1350
        durationMin: 30,
        isActive: true,
      },
    });
    svcBlowoutId = svcBlowout.id;

    const svcFacial = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        name: 'Hydra Glow Facial',
        price: 3000,
        discountPercent: 0,
        durationMin: 60,
        isActive: true,
      },
    });
    svcFacialId = svcFacial.id;

    const svcUnassigned = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        name: 'Specialty Bridal Henna',
        price: 2500,
        discountPercent: 0,
        durationMin: 45,
        isActive: true,
      },
    });
    svcUnassignedId = svcUnassigned.id;

    const svcInactive = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        name: 'Archived Treatment',
        price: 1000,
        durationMin: 30,
        isActive: false,
      },
    });
    svcInactiveId = svcInactive.id;

    const svcUnavailable = await prisma.service.create({
      data: {
        brandId: brandA.id,
        categoryId: rootCatId,
        name: 'Branch A2 Exclusive Spa',
        price: 5000,
        durationMin: 60,
        isActive: true,
        branchOverrides: {
          create: { branchId: branchA1.id, isAvailable: false },
        },
      },
    });
    svcUnavailableOnA1Id = svcUnavailable.id;

    // Seed Brand A Deals
    const dealBridal = await prisma.deal.create({
      data: {
        brandId: brandA.id,
        name: 'Glam Hair & Blowout Deal',
        discountedPrice: 4000,
        isActive: true,
        items: {
          create: [
            { serviceId: svcHaircut.id, sortOrder: 0 },
            { serviceId: svcBlowout.id, sortOrder: 1 },
          ],
        },
      },
    });
    dealBridalId = dealBridal.id;

    const dealExpired = await prisma.deal.create({
      data: {
        brandId: brandA.id,
        name: 'Expired Promo',
        discountedPrice: 1800,
        isActive: true,
        startsAt: new Date('2024-01-01T00:00:00.000Z'),
        endsAt: new Date('2024-02-01T00:00:00.000Z'),
        items: { create: [{ serviceId: svcBlowout.id, sortOrder: 0 }] },
      },
    });
    dealExpiredId = dealExpired.id;

    const dealBranchA2Only = await prisma.deal.create({
      data: {
        brandId: brandA.id,
        name: 'Dubai Marina Exclusive Deal',
        discountedPrice: 3500,
        isActive: true,
        branches: { create: [{ branchId: branchA2.id }] },
        items: { create: [{ serviceId: svcBlowout.id, sortOrder: 0 }] },
      },
    });
    dealBranchA2OnlyId = dealBranchA2Only.id;

    // Seed Brand A Staff on Branch A1
    const sComm = await prisma.staff.create({
      data: {
        brandId: brandA.id,
        branchId: branchA1.id,
        fullName: 'Nadia Commission Stylist',
        title: 'Senior Hair Artist',
        phone: '+923003330001',
        earningType: EarningType.COMMISSION,
        baseSalary: 0,
        defaultCommissionPercent: 20,
        isOnline: true,
        services: {
          create: [
            { serviceId: svcHaircut.id, commissionPercent: 30, isSpecialty: true },
            { serviceId: svcBlowout.id, commissionPercent: 15, isSpecialty: false },
          ],
        },
      },
    });
    staffCommId = sComm.id;

    const sHybrid = await prisma.staff.create({
      data: {
        brandId: brandA.id,
        branchId: branchA1.id,
        fullName: 'Mehak Hybrid Esthetician',
        title: 'Skin Specialist',
        phone: '+923003330002',
        earningType: EarningType.HYBRID,
        baseSalary: 25000,
        defaultCommissionPercent: 10,
        isOnline: true,
        services: {
          create: [
            { serviceId: svcHaircut.id, commissionPercent: 10, isSpecialty: false },
            { serviceId: svcBlowout.id, commissionPercent: 10, isSpecialty: false },
            { serviceId: svcFacial.id, commissionPercent: 25, isSpecialty: true },
          ],
        },
      },
    });
    staffHybridId = sHybrid.id;

    const sSalary = await prisma.staff.create({
      data: {
        brandId: brandA.id,
        branchId: branchA1.id,
        fullName: 'Kiran Salaried Assistant',
        title: 'Junior Stylist',
        phone: '+923003330003',
        earningType: EarningType.SALARY,
        baseSalary: 50000,
        defaultCommissionPercent: 0,
        isOnline: true,
      },
    });
    staffSalaryId = sSalary.id;

    const sOffline = await prisma.staff.create({
      data: {
        brandId: brandA.id,
        branchId: branchA1.id,
        fullName: 'Fariha Offline Stylist',
        title: 'Colorist',
        phone: '+923003330004',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 20,
        isOnline: false,
      },
    });
    staffOfflineId = sOffline.id;

    const sSoftDel = await prisma.staff.create({
      data: {
        brandId: brandA.id,
        branchId: branchA1.id,
        fullName: 'Saba Leaving Stylist',
        title: 'Nail Artist',
        phone: '+923003330005',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 15,
        isOnline: true,
      },
    });
    staffSoftDeleteId = sSoftDel.id;

    // Staff on Branch A2 (Dubai)
    const sA2 = await prisma.staff.create({
      data: {
        brandId: brandA.id,
        branchId: branchA2.id,
        fullName: 'Layla Dubai Stylist',
        title: 'Lead Stylist',
        phone: '+971509998877',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 25,
        isOnline: true,
        services: {
          create: [{ serviceId: svcBlowout.id, commissionPercent: 25, isSpecialty: true }],
        },
      },
    });
    staffA2Id = sA2.id;

    // Staff on Accounting Branch (clean math)
    const [saComm, saHybrid, saSalary] = await Promise.all([
      prisma.staff.create({
        data: {
          brandId: brandA.id,
          branchId: branchAcct.id,
          fullName: 'Acct Commission Stylist',
          title: 'Master Stylist',
          phone: '+923004440001',
          earningType: EarningType.COMMISSION,
          baseSalary: 0,
          defaultCommissionPercent: 20,
          isOnline: true,
          services: {
            create: [
              { serviceId: svcHaircut.id, commissionPercent: 30, isSpecialty: true },
              { serviceId: svcBlowout.id, commissionPercent: 15, isSpecialty: false },
            ],
          },
        },
      }),
      prisma.staff.create({
        data: {
          brandId: brandA.id,
          branchId: branchAcct.id,
          fullName: 'Acct Hybrid Esthetician',
          title: 'Facial Expert',
          phone: '+923004440002',
          earningType: EarningType.HYBRID,
          baseSalary: 25000,
          defaultCommissionPercent: 10,
          isOnline: true,
          services: {
            create: [{ serviceId: svcFacial.id, commissionPercent: 25, isSpecialty: true }],
          },
        },
      }),
      prisma.staff.create({
        data: {
          brandId: brandA.id,
          branchId: branchAcct.id,
          fullName: 'Acct Salary Staff',
          title: 'Salon Associate',
          phone: '+923004440003',
          earningType: EarningType.SALARY,
          baseSalary: 50000,
          defaultCommissionPercent: 0,
          isOnline: true,
        },
      }),
    ]);
    staffAcctCommId = saComm.id;
    staffAcctHybridId = saHybrid.id;
    staffAcctSalaryId = saSalary.id;
  });

  afterAll(async () => {
    if (Object.keys(latencyReport).length > 0) {
      // eslint-disable-next-line no-console
      console.log('\n[Sprint 3 Latency Report (ms)]:', JSON.stringify(latencyReport, null, 2));
    }

    const userIds = [ownerAId, ownerBId, ownerNoBrandId, customer1Id, customer2Id].filter(Boolean);
    if (userIds.length) {
      await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.deviceToken.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.review.deleteMany({ where: { authorId: { in: userIds } } });
      await prisma.brand.deleteMany({ where: { ownerId: { in: userIds } } });
      await prisma.mediaAsset.deleteMany({ where: { ownerId: { in: userIds } } });
      await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.otpCode.deleteMany({
        where: {
          email: {
            in: [ownerAEmail, ownerBEmail, ownerNoBrandEmail, customer1Email, customer2Email],
          },
        },
      });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (inactiveCityId) {
      await prisma.city.deleteMany({ where: { id: inactiveCityId } });
    }

    if (redis?.isReady()) {
      await redis.getClient().quit();
    }
    await app.close();
  });

  // =========================================================================
  // 1. EDIT SALON PROFILE (GET /owner/profile, PATCH /owner/brand, PATCH /owner/branches/:id)
  // =========================================================================

  describe('1. Edit Salon Profile (Owner Profile, Brand & Branch Updates)', () => {
    it('1.1 Enforces auth (401) and OWNER-only RBAC (403) on all profile endpoints', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/owner/profile')
        .set('X-Forwarded-For', nextIp())
        .expect(401);

      await request(app.getHttpServer())
        .get('/api/v1/owner/profile')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(403);

      await request(app.getHttpServer())
        .patch('/api/v1/owner/brand')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ name: 'Hacked Brand' })
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ name: 'Hacked Branch' })
        .expect(403);
    });

    it('1.2 GET /owner/profile handles owner without brand (hasBrand=false) and owner with full brand + branches', async () => {
      const noBrandRes = await request(app.getHttpServer())
        .get('/api/v1/owner/profile')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerNoBrandToken}`)
        .expect(200);

      expect(noBrandRes.body.hasBrand).toBe(false);
      expect(noBrandRes.body.brand).toBeNull();
      expect(noBrandRes.body.branches).toEqual([]);
      expect(noBrandRes.body.owner.email).toBe(ownerNoBrandEmail);

      const start = performance.now();
      const fullRes = await request(app.getHttpServer())
        .get('/api/v1/owner/profile')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      latencyReport['GET /owner/profile'] = Math.round((performance.now() - start) * 100) / 100;

      expect(fullRes.body.hasBrand).toBe(true);
      expect(fullRes.body.brand.id).toBe(brandAId);
      expect(fullRes.body.brand.logoId).toBe(brandALogo1Id);
      expect(fullRes.body.brand.logoUrl).toBeTruthy();
      expect(fullRes.body.brand.currency).toBe('PKR');
      expect(fullRes.body.branches.length).toBeGreaterThanOrEqual(6);

      const a1 = fullRes.body.branches.find((b: any) => b.id === branchA1Id);
      expect(a1).toBeDefined();
      expect(a1.images).toHaveLength(2);
      expect(a1.images[0].sortOrder).toBe(0);
      expect(a1.hours).toHaveLength(6);
    });

    it('1.3 PATCH /owner/brand validates ownership, media, currency propagation, clearing fields & 404 without brand', async () => {
      // No brand -> 404
      await request(app.getHttpServer())
        .patch('/api/v1/owner/brand')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerNoBrandToken}`)
        .send({ name: 'Should Fail' })
        .expect(404);

      // Validation errors (short name, invalid currency, wrong media purpose, foreign owner logo)
      await request(app.getHttpServer())
        .patch('/api/v1/owner/brand')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ name: 'A' })
        .expect(400);

      await request(app.getHttpServer())
        .patch('/api/v1/owner/brand')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ currency: 'PK' })
        .expect(400);

      await request(app.getHttpServer())
        .patch('/api/v1/owner/brand')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ logoId: branchA1Img3Id }) // BRANCH_IMAGE instead of BRAND_LOGO
        .expect(400);

      await request(app.getHttpServer())
        .patch('/api/v1/owner/brand')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ logoId: brandBLogoId }) // Owner B's logo
        .expect(400);

      // Update name, bio, swap logo, change currency PKR -> USD (must propagate to PKR branches only, NOT branchA2 AED!)
      const updated = await request(app.getHttpServer())
        .patch('/api/v1/owner/brand')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: `Aura Luxe Elite ${runId}`,
          bio: 'Updated luxury salon bio',
          logoId: brandALogo2Id,
          currency: 'usd', // transformed to USD
        })
        .expect(200);

      expect(updated.body.brand.name).toBe(`Aura Luxe Elite ${runId}`);
      expect(updated.body.brand.bio).toBe('Updated luxury salon bio');
      expect(updated.body.brand.logoId).toBe(brandALogo2Id);
      expect(updated.body.brand.currency).toBe('USD');

      // Verify old logo released & new logo claimed
      const [oldLogo, newLogo, a1After, a2After] = await Promise.all([
        prisma.mediaAsset.findUnique({ where: { id: brandALogo1Id } }),
        prisma.mediaAsset.findUnique({ where: { id: brandALogo2Id } }),
        prisma.branch.findUnique({ where: { id: branchA1Id } }),
        prisma.branch.findUnique({ where: { id: branchA2Id } }),
      ]);
      expect(oldLogo?.usedBy).toBeNull();
      expect(newLogo?.usedBy).toBe(`BRAND:${brandAId}`);
      expect(a1After?.currency.trim()).toBe('USD');
      expect(a2After?.currency.trim()).toBe('AED'); // Custom branch currency untouched!

      // Clear logoId & bio to null and revert currency back to PKR
      const cleared = await request(app.getHttpServer())
        .patch('/api/v1/owner/brand')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ bio: null, logoId: null, currency: 'PKR' })
        .expect(200);

      expect(cleared.body.brand.bio).toBeNull();
      expect(cleared.body.brand.logoId).toBeNull();
      expect(cleared.body.brand.logoUrl).toBeNull();
      expect(cleared.body.brand.currency).toBe('PKR');

      const releasedLogo2 = await prisma.mediaAsset.findUnique({ where: { id: brandALogo2Id } });
      expect(releasedLogo2?.usedBy).toBeNull();
    });

    it('1.4 PATCH /owner/branches/:branchId validates coordinates, gallery (1-10 + ownership), city, phone, timezone, status guards & cross-owner IDOR', async () => {
      // Cross-owner IDOR -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ name: 'Stolen Branch' })
        .expect(403);

      // Unknown branch -> 404
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${randomUUID()}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ name: 'Ghost' })
        .expect(404);

      // Status guards: PENDING_APPROVAL -> 409, SUSPENDED -> 409
      const pendRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchPendingId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ name: 'Edited Pending' })
        .expect(409);
      expect(pendRes.body.code).toBe('BRANCH_PENDING_REVIEW');

      const suspRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchSuspendedId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ name: 'Edited Suspended' })
        .expect(409);
      expect(suspRes.body.code).toBe('BRANCH_SUSPENDED');

      // DRAFT & REJECTED branches ARE editable -> 200
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchDraftId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ name: 'Draft Updated' })
        .expect(200);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchRejectedId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ name: 'Rejected Fixed' })
        .expect(200);

      // Coordinate pair validation: lat without lng (currently null, null) -> 400
      const latOnly = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ latitude: 24.8138 })
        .expect(400);
      expect(latOnly.body.code).toBe('INVALID_COORDINATES');

      // lng without lat -> 400
      const lngOnly = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ longitude: 67.03 })
        .expect(400);
      expect(lngOnly.body.code).toBe('INVALID_COORDINATES');

      // City validation: unknown city & inactive city -> 400
      const badCity = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ cityId: randomUUID() })
        .expect(400);
      expect(badCity.body.code).toBe('CITY_NOT_FOUND');

      const inactCity = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ cityId: inactiveCityId })
        .expect(400);
      expect(inactCity.body.code).toBe('CITY_INACTIVE');

      // Invalid timezone & invalid phone -> 400
      const badTz = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ timezone: 'Mars/Olympus' })
        .expect(400);
      expect(badTz.body.code).toBe('INVALID_TIMEZONE');

      const badPhone = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ phone: '123' })
        .expect(400);
      expect(badPhone.body.code).toBe('INVALID_PHONE');

      // Gallery validation: empty [], >10 items, duplicates, wrong purpose, foreign owner
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ imageIds: [] })
        .expect(400);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ imageIds: Array.from({ length: 11 }, () => randomUUID()) })
        .expect(400);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ imageIds: [branchA1Img1Id, branchA1Img1Id] })
        .expect(400);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ imageIds: [brandALogo1Id] }) // wrong purpose BRAND_LOGO
        .expect(400);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ imageIds: [branchBImgId] }) // Owner B's media
        .expect(400);

      // Valid full update on APPROVED branch: lat+lng, phone normalization, city, gallery reorder + add + remove
      const okRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Clifton Flagship Updated',
          phone: '0300 9876543',
          addressLine: 'Plot 99, Block 4, Clifton, Karachi',
          cityId: lahoreCityId,
          latitude: 24.8138,
          longitude: 67.03,
          type: SalonType.UNISEX,
          timezone: 'Asia/Karachi',
          currency: 'PKR',
          imageIds: [branchA1Img3Id, branchA1Img1Id, branchA1Img4Id], // drops img2, reorders img1 -> index 1
        })
        .expect(200);

      expect(okRes.body.phone).toBe('+923009876543');
      expect(okRes.body.latitude).toBe(24.8138);
      expect(okRes.body.longitude).toBe(67.03);
      expect(okRes.body.images.map((i: any) => i.id)).toEqual([
        branchA1Img3Id,
        branchA1Img1Id,
        branchA1Img4Id,
      ]);
      expect(okRes.body.images.map((i: any) => i.sortOrder)).toEqual([0, 1, 2]);

      // Verify dropped img2 was released
      const img2After = await prisma.mediaAsset.findUnique({ where: { id: branchA1Img2Id } });
      expect(img2After?.usedBy).toBeNull();

      // Now that lat & lng are set, clearing ONLY lat -> 400
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ latitude: null })
        .expect(400);

      // Clearing BOTH lat & lng -> 200, also restore Karachi city
      const clearedCoords = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ latitude: null, longitude: null, cityId: karachiCityId })
        .expect(200);
      expect(clearedCoords.body.latitude).toBeNull();
      expect(clearedCoords.body.longitude).toBeNull();
    });
  });

  // =========================================================================
  // 2. PUBLIC SLOT AVAILABILITY (GET /salons/:branchId/slots)
  // =========================================================================

  describe('2. Public Slot Availability (GET /salons/:branchId/slots)', () => {
    it('2.1 Returns slots on open day, empty on closed day & past date, and 404 for non-APPROVED branches', async () => {
      const start = performance.now();
      const openRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      latencyReport['GET /salons/:branchId/slots'] =
        Math.round((performance.now() - start) * 100) / 100;

      expect(openRes.body.isOpen).toBe(true);
      expect(openRes.body.opensAt).toBe('09:00');
      expect(openRes.body.closesAt).toBe('21:00');
      expect(openRes.body.totalDurationMin).toBe(30); // default when no service/deal
      expect(openRes.body.slots.length).toBe(24); // 12 hours / 30 min = 24 slots (09:00..20:30)
      expect(openRes.body.slots[0].startTime).toBe('09:00');
      expect(openRes.body.slots[0].endTime).toBe('09:30');
      expect(openRes.body.slots[openRes.body.slots.length - 1].startTime).toBe('20:30');
      expect(openRes.body.slots[openRes.body.slots.length - 1].endTime).toBe('21:00');

      // Offline staff MUST NOT appear in availableStaffIds
      expect(openRes.body.slots[0].availableStaffIds).toContain(staffCommId);
      expect(openRes.body.slots[0].availableStaffIds).toContain(staffHybridId);
      expect(openRes.body.slots[0].availableStaffIds).toContain(staffSalaryId);
      expect(openRes.body.slots[0].availableStaffIds).not.toContain(staffOfflineId);
      expect(openRes.body.slots[0].availableStaffCount).toBe(4); // comm, hybrid, salary, softDelete

      // Closed day -> isOpen: false, slots: []
      const closedRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=${closedDate}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(closedRes.body.isOpen).toBe(false);
      expect(closedRes.body.opensAt).toBeNull();
      expect(closedRes.body.slots).toEqual([]);

      // Past date -> isOpen: false, slots: []
      const pastRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=${yesterdayKarachi}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(pastRes.body.isOpen).toBe(false);
      expect(pastRes.body.slots).toEqual([]);

      // Invalid calendar date (Feb 31) -> 400 INVALID_DATE
      const badDate = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=2026-02-31`)
        .set('X-Forwarded-For', nextIp())
        .expect(400);
      expect(badDate.body.code).toBe('INVALID_DATE');

      // Non-approved branches -> 404 SALON_NOT_FOUND
      for (const nonApprovedId of [branchDraftId, branchPendingId, branchSuspendedId, randomUUID()]) {
        await request(app.getHttpServer())
          .get(`/api/v1/salons/${nonApprovedId}/slots?date=${futureOpenDate}`)
          .set('X-Forwarded-For', nextIp())
          .expect(404);
      }
    });

    it('2.2 Computes exact duration for single service (with branch override), multi-service, deal, intervals & branch timezone (Asia/Dubai)', async () => {
      // Single service with branch override (svcHaircut: base 60m, branchA1 override 45m)
      const singleRes = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}&serviceIds=${svcHaircutId}&slotIntervalMin=15`,
        )
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(singleRes.body.totalDurationMin).toBe(45);
      expect(singleRes.body.slots[0].startTime).toBe('09:00');
      expect(singleRes.body.slots[0].endTime).toBe('09:45');
      expect(singleRes.body.slots[singleRes.body.slots.length - 1].startTime).toBe('20:15');
      expect(singleRes.body.slots[singleRes.body.slots.length - 1].endTime).toBe('21:00');

      // Multi-service (svcHaircut 45m + svcBlowout 30m = 75m)
      const multiRes = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}&serviceIds=${svcHaircutId},${svcBlowoutId}&slotIntervalMin=60`,
        )
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(multiRes.body.totalDurationMin).toBe(75);
      expect(multiRes.body.slots[0].startTime).toBe('09:00');
      expect(multiRes.body.slots[0].endTime).toBe('10:15');

      // Deal duration (dealBridal = svcHaircut(45m) + svcBlowout(30m) = 75m)
      const dealRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}&dealId=${dealBridalId}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(dealRes.body.totalDurationMin).toBe(75);

      // Specific staffId vs offline staffId vs cross-branch staffId
      const specRes = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}&serviceIds=${svcHaircutId}&staffId=${staffCommId}`,
        )
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(specRes.body.slots[0].availableStaffIds).toEqual([staffCommId]);
      expect(specRes.body.slots[0].availableStaffCount).toBe(1);

      // Offline staff -> 404 STAFF_NOT_FOUND
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}&staffId=${staffOfflineId}`)
        .set('X-Forwarded-For', nextIp())
        .expect(404);

      // Cross-branch staff -> 404 STAFF_NOT_FOUND
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}&staffId=${staffB1Id}`)
        .set('X-Forwarded-For', nextIp())
        .expect(404);

      // Timezone accuracy check: Branch A2 (Asia/Dubai UTC+4) -> 09:00 local == 05:00:00.000Z
      const dubaiRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA2Id}/slots?date=${futureDubaiDate}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(dubaiRes.body.timezone).toBe('Asia/Dubai');
      expect(dubaiRes.body.slots[0].startTime).toBe('09:00');
      expect(dubaiRes.body.slots[0].startsAtUtc).toBe(`${futureDubaiDate}T05:00:00.000Z`);
    });
  });

  // =========================================================================
  // 3. CUSTOMER BOOKINGS + HIGH-CONCURRENCY STRESS + SNAPSHOT IMMUTABILITY
  // =========================================================================

  describe('3. Customer Bookings, Concurrency Stress Test, Snapshot Immutability & Cancellation', () => {
    let singleBookingId = '';
    let multiBookingId = '';
    let dealBookingId = '';
    let cancelPendingId = '';
    let cancelConfirmedId = '';

    it('3.1 Creates single-service, multi-service, deal, combined service+deal & auto-assign bookings and excludes booked slots', async () => {
      // Re-attach Brand A logo (cleared in 1.3) so booking payloads expose both brand logoUrl & branch coverImageUrl
      await request(app.getHttpServer())
        .patch('/api/v1/owner/brand')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ logoId: brandALogo2Id })
        .expect(200);

      // Single service with specific staff
      const start = performance.now();
      const singleRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffCommId,
          date: futureOpenDate,
          startTime: '10:00',
          paymentMethod: PaymentMethod.CARD,
          notes: 'Layered trim please',
        })
        .expect(201);
      latencyReport['POST /bookings'] = Math.round((performance.now() - start) * 100) / 100;

      singleBookingId = singleRes.body.id;
      expect(singleRes.body.bookingCode).toMatch(/^B4U-[A-Z2-9]{6}$/);
      expect(singleRes.body.status).toBe(BookingStatus.PENDING);
      expect(singleRes.body.source).toBe(BookingSource.APP);
      expect(singleRes.body.totalPrice).toBe(2000); // branch override 2500 - 20%
      expect(singleRes.body.totalDurationMin).toBe(45);
      expect(singleRes.body.startTime).toBe('10:00');
      expect(singleRes.body.endTime).toBe('10:45');
      expect(singleRes.body.paymentStatus).toBe(PaymentStatus.UNPAID);
      // Verify branch.logoUrl & branch.coverImageUrl are exposed with non-null media URLs
      expect(singleRes.body.branch).toHaveProperty('logoUrl');
      expect(singleRes.body.branch).toHaveProperty('coverImageUrl');
      expect(typeof singleRes.body.branch.logoUrl).toBe('string');
      expect(singleRes.body.branch.logoUrl).toContain('brand_logo/');
      expect(typeof singleRes.body.branch.coverImageUrl).toBe('string');
      expect(singleRes.body.branch.coverImageUrl).toContain('branch_image/');
      // Customer response must NOT leak owner-internal commission or staff phone
      expect(singleRes.body.commissionTotal).toBeUndefined();
      expect(singleRes.body.earningTypeSnapshot).toBeUndefined();
      expect(singleRes.body.staff.phone).toBeUndefined();
      expect(singleRes.body.items[0].commissionPercent).toBeUndefined();

      // Creating a PENDING booking (autoConfirmBookings: false) must notify BOTH customer and owner with BOOKING_REQUESTED
      const [custReqNotifs, ownerReqNotifs] = await Promise.all([
        request(app.getHttpServer())
          .get('/api/v1/notifications?limit=20')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${customer1Token}`)
          .expect(200),
        request(app.getHttpServer())
          .get('/api/v1/notifications?limit=20')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200),
      ]);
      const custBookingReqNotif = custReqNotifs.body.data.find(
        (n: any) =>
          n.type === NotificationType.BOOKING_REQUESTED &&
          n.data?.bookingId === singleBookingId,
      );
      expect(custBookingReqNotif).toBeDefined();
      expect(custBookingReqNotif.title).toBe('Booking Request Sent');

      const ownerBookingReqNotif = ownerReqNotifs.body.data.find(
        (n: any) =>
          n.type === NotificationType.BOOKING_REQUESTED &&
          n.data?.bookingId === singleBookingId,
      );
      expect(ownerBookingReqNotif).toBeDefined();
      expect(ownerBookingReqNotif.title).toBe('New Booking Request');

      // Verify slot 10:00 & 10:30 are now excluded for staffCommId in GET /slots
      const slotsAfter = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}&serviceIds=${svcHaircutId}&staffId=${staffCommId}`,
        )
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const startTimes = slotsAfter.body.slots.map((s: any) => s.startTime);
      expect(startTimes).not.toContain('10:00');
      expect(startTimes).not.toContain('10:30');
      expect(startTimes).toContain('09:00'); // 09:00..09:45 does not overlap 10:00
      expect(startTimes).toContain('11:00');

      // Multi-service booking (svcHaircut 2000/45m + svcBlowout 1350/30m = 3350/75m)
      const multiRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId, svcBlowoutId],
          staffId: staffHybridId,
          date: futureOpenDate,
          startTime: '14:00',
        })
        .expect(201);
      multiBookingId = multiRes.body.id;
      expect(multiRes.body.totalPrice).toBe(3350);
      expect(multiRes.body.totalDurationMin).toBe(75);
      expect(multiRes.body.items).toHaveLength(2);

      // Deal booking (dealBridal 4000/75m) with evening slot 18:00
      const dealRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          dealId: dealBridalId,
          staffId: staffSalaryId,
          date: futureOpenDate,
          startTime: '18:00',
        })
        .expect(201);
      dealBookingId = dealRes.body.id;
      expect(dealRes.body.totalPrice).toBe(4000);
      expect(dealRes.body.totalDurationMin).toBe(75);
      expect(dealRes.body.items[0].dealId).toBe(dealBridalId);

      // Auto-assign staff (staffId omitted)
      const autoRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          date: futureOpenDate2,
          startTime: '09:00',
        })
        .expect(201);
      expect(autoRes.body.staff.id).toBeTruthy();
      expect(autoRes.body.staff.id).not.toBe(staffOfflineId);

      // Combining BOTH serviceIds and dealId (allowed by ResolveBookingItems -> sums items)
      const comboRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcFacialId],
          dealId: dealBridalId,
          staffId: staffHybridId,
          date: futureOpenDate2,
          startTime: '16:00',
        })
        .expect(201);
      expect(comboRes.body.totalPrice).toBe(3000 + 4000);
      expect(comboRes.body.totalDurationMin).toBe(60 + 75);
      expect(comboRes.body.items).toHaveLength(2);
    });

    it('3.2 HIGH-CONCURRENCY STRESS TEST: 5 simultaneous overlapping bookings for same staff -> strictly 1 succeeds (201) and 4 fail (409 SLOT_ALREADY_BOOKED)', async () => {
      const startTimes = ['15:00', '15:00', '15:00', '15:15', '15:30']; // all overlap 15:00..15:45
      const responses = await Promise.all(
        startTimes.map((st, idx) =>
          request(app.getHttpServer())
            .post('/api/v1/bookings')
            .set('X-Forwarded-For', `10.56.0.${idx + 1}`)
            .set('Authorization', `Bearer ${idx % 2 === 0 ? customer1Token : customer2Token}`)
            .send({
              branchId: branchA1Id,
              serviceIds: [svcHaircutId], // 45 min
              staffId: staffCommId,
              date: futureOpenDate2,
              startTime: st,
            }),
        ),
      );

      const created = responses.filter((r) => r.status === 201);
      const conflicts = responses.filter((r) => r.status === 409);

      expect(created).toHaveLength(1);
      expect(conflicts).toHaveLength(4);
      for (const c of conflicts) {
        expect(c.body.code).toBe('SLOT_ALREADY_BOOKED');
      }

      // Verify auto-assign concurrency: Branch A2 has strictly 1 online staff (staffA2Id).
      // Fire 4 simultaneous auto-assign bookings at the same slot -> strictly 1 succeeds, 3 get 409!
      const autoStress = await Promise.all(
        [0, 1, 2, 3].map((idx) =>
          request(app.getHttpServer())
            .post('/api/v1/bookings')
            .set('X-Forwarded-For', `10.56.1.${idx + 1}`)
            .set('Authorization', `Bearer ${customer1Token}`)
            .send({
              branchId: branchA2Id,
              serviceIds: [svcBlowoutId],
              date: futureDubaiDate,
              startTime: '11:00',
            }),
        ),
      );
      expect(autoStress.filter((r) => r.status === 201)).toHaveLength(1);
      expect(autoStress.filter((r) => r.status === 409)).toHaveLength(3);
    });

    it('3.3 Snapshot immutability: mutating service price & staff commission AFTER booking does NOT alter stored snapshot', async () => {
      const snapRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId], // 1350 PKR
          staffId: staffCommId, // 15% commission on svcBlowout => round(1350 * 0.15) = 203
          date: futureOpenDate2,
          startTime: '17:00',
        })
        .expect(201);

      const bookingId = snapRes.body.id;

      // Owner inspects booking BEFORE mutation
      const before = await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings/${bookingId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(before.body.totalPrice).toBe(1350);
      expect(before.body.commissionTotal).toBe(203);
      expect(before.body.earningTypeSnapshot).toBe(EarningType.COMMISSION);
      expect(before.body.items[0].commissionPercent).toBe(15);

      // Mutate service price (1500 -> 9000) & staff commission (15% -> 50%)
      await prisma.service.update({
        where: { id: svcBlowoutId },
        data: { price: 9000, discountPercent: 0 },
      });
      await prisma.staffService.update({
        where: { staffId_serviceId: { staffId: staffCommId, serviceId: svcBlowoutId } },
        data: { commissionPercent: 50 },
      });

      // Verify booking snapshot is 100% immutable!
      const after = await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings/${bookingId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(after.body.totalPrice).toBe(1350);
      expect(after.body.commissionTotal).toBe(203);
      expect(after.body.items[0].unitPrice).toBe(1350);
      expect(after.body.items[0].commissionPercent).toBe(15);
      expect(after.body.items[0].commissionAmount).toBe(203);

      // Restore original values
      await prisma.service.update({
        where: { id: svcBlowoutId },
        data: { price: 1500, discountPercent: 10 },
      });
      await prisma.staffService.update({
        where: { staffId_serviceId: { staffId: staffCommId, serviceId: svcBlowoutId } },
        data: { commissionPercent: 15 },
      });
    });

    it('3.4 Rejects all invalid booking edge cases (past slot, closed day, outside hours, offline/cross-branch staff, cross-brand items, empty items, OWNER role)', async () => {
      // OWNER trying customer booking endpoint -> 403
      await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          date: futureOpenDate,
          startTime: '12:00',
        })
        .expect(403);

      // Empty items (neither serviceIds nor dealId) -> 400 BOOKING_ITEMS_REQUIRED
      const emptyRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          date: futureOpenDate,
          startTime: '12:00',
        })
        .expect(400);
      expect(emptyRes.body.code).toBe('BOOKING_ITEMS_REQUIRED');

      // Past slot -> 400 PAST_TIME_SLOT
      const pastRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          date: yesterdayKarachi,
          startTime: '12:00',
        })
        .expect(400);
      expect(pastRes.body.code).toBe('PAST_TIME_SLOT');

      // Outside operating hours (before 09:00 and finishing past 21:00) -> 400 OUTSIDE_BRANCH_HOURS
      const earlyRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          date: futureOpenDate,
          startTime: '08:30',
        })
        .expect(400);
      expect(earlyRes.body.code).toBe('OUTSIDE_BRANCH_HOURS');

      const lateRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId], // 45m -> 20:30 + 45m = 21:15 > 21:00
          date: futureOpenDate,
          startTime: '20:30',
        })
        .expect(400);
      expect(lateRes.body.code).toBe('OUTSIDE_BRANCH_HOURS');

      // Closed day -> 400 OUTSIDE_BRANCH_HOURS
      const closedRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          date: closedDate,
          startTime: '12:00',
        })
        .expect(400);
      expect(closedRes.body.code).toBe('OUTSIDE_BRANCH_HOURS');

      // Offline staff -> 404 STAFF_NOT_FOUND
      const offRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffOfflineId,
          date: futureOpenDate,
          startTime: '12:00',
        })
        .expect(404);
      expect(offRes.body.code).toBe('STAFF_NOT_FOUND');

      // Cross-branch staff IDOR (staffB1 on branchA1) -> 404 STAFF_NOT_FOUND
      await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffB1Id,
          date: futureOpenDate,
          startTime: '12:00',
        })
        .expect(404);

      // Cross-brand service, inactive service, branch-unavailable service -> 400 INVALID_SERVICE
      for (const badSvcId of [svcB1Id, svcInactiveId, svcUnavailableOnA1Id]) {
        const res = await request(app.getHttpServer())
          .post('/api/v1/bookings')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${customer1Token}`)
          .send({
            branchId: branchA1Id,
            serviceIds: [badSvcId],
            date: futureOpenDate,
            startTime: '12:00',
          })
          .expect(400);
        expect(res.body.code).toBe('INVALID_SERVICE');
      }

      // Cross-brand deal, expired deal, branch-restricted deal -> 400 INVALID_DEAL
      for (const badDealId of [dealB1Id, dealExpiredId, dealBranchA2OnlyId]) {
        const res = await request(app.getHttpServer())
          .post('/api/v1/bookings')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${customer1Token}`)
          .send({
            branchId: branchA1Id,
            dealId: badDealId,
            date: futureOpenDate,
            startTime: '12:00',
          })
          .expect(400);
        expect(res.body.code).toBe('INVALID_DEAL');
      }

      // Non-approved branch -> 404 SALON_NOT_FOUND
      await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchDraftId,
          serviceIds: [svcBlowoutId],
          date: futureOpenDate,
          startTime: '12:00',
        })
        .expect(404);
    });

    it('3.5 Customer lists/views own bookings, blocks cross-customer IDOR, and cancels PENDING & CONFIRMED bookings freeing the slot', async () => {
      // List customer1 bookings
      const listRes = await request(app.getHttpServer())
        .get('/api/v1/bookings?status=pending')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(200);
      expect(listRes.body.statusCounts.pending).toBeGreaterThanOrEqual(4);
      expect(listRes.body.data.every((b: any) => b.status === BookingStatus.PENDING)).toBe(true);
      for (const item of listRes.body.data) {
        expect(item.branch).toHaveProperty('logoUrl');
        expect(item.branch).toHaveProperty('coverImageUrl');
      }
      const listedSingle = listRes.body.data.find((b: any) => b.id === singleBookingId);
      expect(listedSingle).toBeDefined();
      expect(typeof listedSingle.branch.logoUrl).toBe('string');
      expect(listedSingle.branch.logoUrl).toContain('brand_logo/');
      expect(typeof listedSingle.branch.coverImageUrl).toBe('string');
      expect(listedSingle.branch.coverImageUrl).toContain('branch_image/');

      // Get single customer booking
      const oneRes = await request(app.getHttpServer())
        .get(`/api/v1/bookings/${singleBookingId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(200);
      expect(oneRes.body.id).toBe(singleBookingId);
      expect(oneRes.body.branch).toHaveProperty('logoUrl');
      expect(oneRes.body.branch).toHaveProperty('coverImageUrl');
      expect(typeof oneRes.body.branch.logoUrl).toBe('string');
      expect(oneRes.body.branch.logoUrl).toContain('brand_logo/');
      expect(typeof oneRes.body.branch.coverImageUrl).toBe('string');
      expect(oneRes.body.branch.coverImageUrl).toContain('branch_image/');

      // Customer 2 IDOR on read & cancel -> 403
      await request(app.getHttpServer())
        .get(`/api/v1/bookings/${singleBookingId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer2Token}`)
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${singleBookingId}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer2Token}`)
        .send({ reason: 'Unauthorized cancel' })
        .expect(403);

      // Create two bookings specifically for customer cancellation tests
      const pRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffCommId,
          date: futureOpenDate2,
          startTime: '18:00',
        })
        .expect(201);
      cancelPendingId = pRes.body.id;

      const cRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffCommId,
          date: futureOpenDate2,
          startTime: '18:30',
        })
        .expect(201);
      cancelConfirmedId = cRes.body.id;

      // Owner accepts cancelConfirmedId -> CONFIRMED
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${cancelConfirmedId}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      // Customer cancels PENDING booking -> 200, frees 18:00 slot
      const cancelledPend = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${cancelPendingId}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ reason: 'Plans changed' })
        .expect(200);
      expect(cancelledPend.body.status).toBe(BookingStatus.CANCELLED);
      expect(cancelledPend.body.cancelledBy).toBe(CancelledBy.CUSTOMER);
      expect(cancelledPend.body.cancellationReason).toBe('Plans changed');

      // Verify 18:00 slot is immediately free again for staffCommId!
      const freedSlots = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate2}&serviceIds=${svcBlowoutId}&staffId=${staffCommId}`,
        )
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(freedSlots.body.slots.map((s: any) => s.startTime)).toContain('18:00');
      expect(freedSlots.body.slots.map((s: any) => s.startTime)).not.toContain('18:30');

      // Customer cancels CONFIRMED booking -> 200, frees 18:30 slot
      const cancelledConf = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${cancelConfirmedId}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ reason: 'Running late' })
        .expect(200);
      expect(cancelledConf.body.status).toBe(BookingStatus.CANCELLED);
      expect(cancelledConf.body.cancelledBy).toBe(CancelledBy.CUSTOMER);

      // Re-cancelling an already CANCELLED booking -> 409 INVALID_BOOKING_TRANSITION
      const reCancel = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${cancelPendingId}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({})
        .expect(409);
      expect(reCancel.body.code).toBe('INVALID_BOOKING_TRANSITION');
    });
  });

  // =========================================================================
  // 4. OWNER WALK-IN BOOKINGS & STATE MACHINE LIFECYCLE
  // =========================================================================

  describe('4. Owner Walk-In Bookings, Manage Bookings & Full State Machine', () => {
    let completedAppBookingId = '';
    let rejectedBookingId = '';
    let ownerCancelledBookingId = '';
    let scheduledWalkInId = '';

    it('4.1 Owner Walk-In: instant startNow+completeImmediately, scheduled named walk-in, overlap guard, offline staff & IDOR', async () => {
      // Customer cannot call owner walk-in -> 403
      await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ branchId: branchA1Id, serviceIds: [svcBlowoutId], startNow: true })
        .expect(403);

      // Cross-owner IDOR -> 403
      await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ branchId: branchA1Id, serviceIds: [svcBlowoutId], startNow: true })
        .expect(403);

      // Missing date/startTime when startNow=false -> 400 DATE_AND_TIME_REQUIRED
      const noDate = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ branchId: branchA1Id, serviceIds: [svcBlowoutId], startNow: false })
        .expect(400);
      expect(noDate.body.code).toBe('DATE_AND_TIME_REQUIRED');

      // Anonymous instant completed walk-in (startNow=true, completeImmediately=true)
      const instantRes = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffCommId,
          startNow: true,
          completeImmediately: true,
          paymentMethod: PaymentMethod.CASH,
        })
        .expect(201);

      expect(instantRes.body.source).toBe(BookingSource.WALK_IN);
      expect(instantRes.body.status).toBe(BookingStatus.COMPLETED);
      expect(instantRes.body.paymentStatus).toBe(PaymentStatus.PAID);
      expect(instantRes.body.customer.name).toBe('Walk-In Customer');
      expect(instantRes.body.completedAt).toBeTruthy();
      expect(instantRes.body.commissionTotal).toBe(203); // 15% of 1350

      // Scheduled named walk-in with phone & email -> CONFIRMED + UNPAID
      const schedRes = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          customerName: 'Sadia Walk-In',
          customerPhone: '0321 5556677',
          customerEmail: 'sadia.walkin@example.com',
          serviceIds: [svcHaircutId], // 45 min
          staffId: staffCommId,
          startNow: false,
          date: futureOpenDate,
          startTime: '11:00',
          paymentMethod: PaymentMethod.ONLINE,
          notes: 'Front desk VIP',
        })
        .expect(201);

      scheduledWalkInId = schedRes.body.id;
      expect(schedRes.body.status).toBe(BookingStatus.CONFIRMED);
      expect(schedRes.body.paymentStatus).toBe(PaymentStatus.UNPAID);
      expect(schedRes.body.customer.name).toBe('Sadia Walk-In');
      expect(schedRes.body.customer.phone).toBe('+923215556677');
      expect(schedRes.body.customer.email).toBe('sadia.walkin@example.com');
      expect(schedRes.body.commissionTotal).toBe(600); // 30% of 2000

      // Overlap guard on walk-in: overlapping 11:15 for same staff -> 409 SLOT_ALREADY_BOOKED
      const overlapRes = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffCommId,
          startNow: false,
          date: futureOpenDate,
          startTime: '11:15',
        })
        .expect(409);
      expect(overlapRes.body.code).toBe('SLOT_ALREADY_BOOKED');

      // Walk-in explicitly assigned to offline staff succeeds (owner override)
      const offlineWalkIn = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffOfflineId,
          startNow: false,
          date: futureOpenDate,
          startTime: '12:00',
        })
        .expect(201);
      expect(offlineWalkIn.body.staff.id).toBe(staffOfflineId);
      expect(offlineWalkIn.body.status).toBe(BookingStatus.CONFIRMED);
    });

    it('4.2 Executes ALL valid transitions and blocks ALL invalid state machine transitions + cross-owner IDOR', async () => {
      // Create 3 fresh PENDING bookings for exact state machine verification
      const makePending = async (startTime: string) => {
        const r = await request(app.getHttpServer())
          .post('/api/v1/bookings')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${customer1Token}`)
          .send({
            branchId: branchA1Id,
            serviceIds: [svcHaircutId],
            staffId: staffHybridId,
            date: futureOpenDate2,
            startTime,
          })
          .expect(201);
        return r.body.id as string;
      };

      completedAppBookingId = await makePending('12:00');
      rejectedBookingId = await makePending('13:00');
      ownerCancelledBookingId = await makePending('14:00');

      // Invalid transitions from PENDING:
      // PENDING -> complete -> 409
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${completedAppBookingId}/complete`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({})
        .expect(409);

      // PENDING -> owner cancel -> 409 (owner must use reject on PENDING)
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${completedAppBookingId}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Invalid cancel on pending' })
        .expect(409);

      // reject without reason -> 400
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rejectedBookingId}/reject`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({})
        .expect(400);

      // Cross-owner IDOR on read, accept, reject, complete, cancel -> 403
      await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings/${completedAppBookingId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${completedAppBookingId}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rejectedBookingId}/reject`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ reason: 'Not my salon' })
        .expect(403);

      // Valid: PENDING -> accept -> CONFIRMED
      const accepted = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${completedAppBookingId}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(accepted.body.status).toBe(BookingStatus.CONFIRMED);
      expect(accepted.body.acceptedAt).toBeTruthy();

      // Invalid from CONFIRMED: accept again -> 409, reject -> 409
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${completedAppBookingId}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(409);
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${completedAppBookingId}/reject`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Too late to reject' })
        .expect(409);

      // Valid: CONFIRMED -> complete -> COMPLETED
      const completed = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${completedAppBookingId}/complete`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentMethod: PaymentMethod.CARD, notes: 'Happy client' })
        .expect(200);
      expect(completed.body.status).toBe(BookingStatus.COMPLETED);
      expect(completed.body.paymentStatus).toBe(PaymentStatus.PAID);
      expect(completed.body.paymentMethod).toBe(PaymentMethod.CARD);
      expect(completed.body.completedAt).toBeTruthy();

      // Customer trying to cancel COMPLETED booking -> 409
      await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${completedAppBookingId}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ reason: 'Too late' })
        .expect(409);

      // Invalid from COMPLETED: accept, reject, complete, cancel -> ALL 409
      for (const action of ['accept', 'complete', 'cancel']) {
        await request(app.getHttpServer())
          .patch(`/api/v1/owner/bookings/${completedAppBookingId}/${action}`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({})
          .expect(409);
      }
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${completedAppBookingId}/reject`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Already completed' })
        .expect(409);

      // Valid: PENDING -> reject -> CANCELLED
      const rejected = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rejectedBookingId}/reject`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Stylist called in sick' })
        .expect(200);
      expect(rejected.body.status).toBe(BookingStatus.CANCELLED);
      expect(rejected.body.cancelledBy).toBe(CancelledBy.OWNER);
      expect(rejected.body.cancellationReason).toBe('Stylist called in sick');

      // Invalid from CANCELLED: accept, reject, complete, cancel -> ALL 409
      for (const action of ['accept', 'complete', 'cancel']) {
        await request(app.getHttpServer())
          .patch(`/api/v1/owner/bookings/${rejectedBookingId}/${action}`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({})
          .expect(409);
      }
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rejectedBookingId}/reject`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Double reject' })
        .expect(409);

      // Valid: PENDING -> accept -> CONFIRMED -> owner cancel -> CANCELLED
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${ownerCancelledBookingId}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      const ownerCancelled = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${ownerCancelledBookingId}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Power outage at branch' })
        .expect(200);
      expect(ownerCancelled.body.status).toBe(BookingStatus.CANCELLED);
      expect(ownerCancelled.body.cancelledBy).toBe(CancelledBy.OWNER);
      expect(ownerCancelled.body.cancellationReason).toBe('Power outage at branch');
    });

    it('4.3 GET /owner/bookings supports filters (status, branchId, staffId, source, date, search), pagination, statusCounts & cross-owner guard', async () => {
      // Cross-owner branchId -> 403
      await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // Owner without brand -> clean empty response
      const emptyOwner = await request(app.getHttpServer())
        .get('/api/v1/owner/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerNoBrandToken}`)
        .expect(200);
      expect(emptyOwner.body.total).toBe(0);
      expect(emptyOwner.body.statusCounts).toEqual({
        all: 0,
        pending: 0,
        confirmed: 0,
        completed: 0,
        cancelled: 0,
        noShow: 0,
      });

      const start = performance.now();
      const allRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings?branchId=${branchA1Id}&limit=5&page=1`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      latencyReport['GET /owner/bookings'] = Math.round((performance.now() - start) * 100) / 100;

      const sc = allRes.body.statusCounts;
      expect(sc.all).toBe(sc.pending + sc.confirmed + sc.completed + sc.cancelled);
      expect(allRes.body.total).toBe(sc.all);
      expect(allRes.body.data.length).toBeLessThanOrEqual(5);

      // Filter by source=WALK_IN + search="Sadia"
      const searchRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings?branchId=${branchA1Id}&source=WALK_IN&search=Sadia`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(searchRes.body.total).toBe(1);
      expect(searchRes.body.data[0].id).toBe(scheduledWalkInId);

      // Filter by status=completed & staffId=staffHybridId & date=futureOpenDate2
      const filteredRes = await request(app.getHttpServer())
        .get(
          `/api/v1/owner/bookings?branchId=${branchA1Id}&status=completed&staffId=${staffHybridId}&date=${futureOpenDate2}`,
        )
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(filteredRes.body.total).toBe(1);
      expect(filteredRes.body.data[0].id).toBe(completedAppBookingId);
    });
  });

  // =========================================================================
  // 5. OWNER SCHEDULE (GET /owner/schedule)
  // =========================================================================

  describe('5. Owner Schedule (GET /owner/schedule)', () => {
    it('5.1 Returns chronological schedule for today/yesterday/tomorrow/custom date with morning/afternoon/evening, staffId & search filters', async () => {
      // Cross-owner branchId -> 403
      await request(app.getHttpServer())
        .get(`/api/v1/owner/schedule?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // Invalid date -> 400
      await request(app.getHttpServer())
        .get(`/api/v1/owner/schedule?branchId=${branchA1Id}&date=2026-02-30`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(400);

      // Default (today) check
      const todayRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/schedule?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(todayRes.body.date).toBe(todayKarachi);
      expect(todayRes.body.isToday).toBe(true);
      expect(todayRes.body.yesterdayDate).toBe(yesterdayKarachi);
      expect(todayRes.body.tomorrowDate).toBe(futureOpenDate);

      // Custom date (futureOpenDate has bookings at 10:00, 11:00, 12:00, 14:00, 18:00)
      const start = performance.now();
      const allDay = await request(app.getHttpServer())
        .get(`/api/v1/owner/schedule?branchId=${branchA1Id}&date=${futureOpenDate}&timeOfDay=all`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      latencyReport['GET /owner/schedule'] = Math.round((performance.now() - start) * 100) / 100;

      expect(allDay.body.date).toBe(futureOpenDate);
      expect(allDay.body.isToday).toBe(false);
      expect(allDay.body.yesterdayDate).toBe(todayKarachi);
      expect(allDay.body.tomorrowDate).toBe(futureOpenDate2);
      expect(allDay.body.summary.totalAppointments).toBe(allDay.body.bookings.length);
      expect(allDay.body.summary.totalAppointments).toBeGreaterThanOrEqual(5);

      // Verify chronological ordering (startsAt strictly non-decreasing)
      for (let i = 1; i < allDay.body.bookings.length; i++) {
        expect(new Date(allDay.body.bookings[i].startsAt).getTime()).toBeGreaterThanOrEqual(
          new Date(allDay.body.bookings[i - 1].startsAt).getTime(),
        );
      }

      // Morning (< 12:00): 10:00, 11:00
      const morning = await request(app.getHttpServer())
        .get(`/api/v1/owner/schedule?branchId=${branchA1Id}&date=${futureOpenDate}&timeOfDay=morning`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(morning.body.bookings.length).toBeGreaterThanOrEqual(2);
      expect(morning.body.bookings.every((b: any) => b.startTime < '12:00')).toBe(true);

      // Afternoon (12:00..16:59): 12:00, 14:00
      const afternoon = await request(app.getHttpServer())
        .get(
          `/api/v1/owner/schedule?branchId=${branchA1Id}&date=${futureOpenDate}&timeOfDay=afternoon`,
        )
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(afternoon.body.bookings.length).toBeGreaterThanOrEqual(2);
      expect(
        afternoon.body.bookings.every((b: any) => b.startTime >= '12:00' && b.startTime < '17:00'),
      ).toBe(true);

      // Evening (>= 17:00): 18:00
      const evening = await request(app.getHttpServer())
        .get(`/api/v1/owner/schedule?branchId=${branchA1Id}&date=${futureOpenDate}&timeOfDay=evening`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(evening.body.bookings.length).toBeGreaterThanOrEqual(1);
      expect(evening.body.bookings.every((b: any) => b.startTime >= '17:00')).toBe(true);

      // Verify morning + afternoon + evening === all
      expect(
        morning.body.bookings.length + afternoon.body.bookings.length + evening.body.bookings.length,
      ).toBe(allDay.body.bookings.length);

      // Filter by staffId & search
      const byStaff = await request(app.getHttpServer())
        .get(
          `/api/v1/owner/schedule?branchId=${branchA1Id}&date=${futureOpenDate}&staffId=${staffCommId}&search=Sadia`,
        )
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(byStaff.body.bookings).toHaveLength(1);
      expect(byStaff.body.bookings[0].customer.name).toBe('Sadia Walk-In');
    });
  });

  // =========================================================================
  // 6. ACCOUNTING: DASHBOARD, UNIFIED REVENUE, UNIFIED STAFF EARNINGS & SHOP CLOSE
  // =========================================================================

  describe('6. Enterprise Accounting: Dashboard, Unified Revenue, Unified Staff Earnings & Shop Close', () => {
    /**
     * Clean dedicated branch `branchAcctId` (Asia/Karachi, PKR) controlled dataset for TODAY:
     * 1) Completed APP Booking:   staffAcctCommId, svcHaircut (2000 PKR, 30% comm = 600), CARD
     * 2) Completed WALK_IN:       staffAcctCommId, svcBlowout (1350 PKR, 15% comm = 203), CASH
     * 3) Active StaffWorkLog:     staffAcctHybridId, svcFacial (3000 PKR, 25% comm = 750), ONLINE
     * 4) Completed WALK_IN:       staffAcctSalaryId, svcFacial (3000 PKR, 0% comm = 0), BANK_TRANSFER
     * 5) Voided StaffWorkLog:     staffAcctCommId, custom 5000 PKR, CASH  -> EXCLUDED!
     * 6) PENDING APP Booking:     staffAcctCommId, svcHaircut (2000 PKR)  -> EXCLUDED from revenue!
     * 7) CONFIRMED WALK_IN x 4:   scheduled today (so todayActiveBookings >= 6 -> tests preview <= 5!)
     * 8) CANCELLED APP Booking:   staffAcctHybridId, svcFacial (3000 PKR) -> EXCLUDED!
     *
     * EXPECTED TODAY TOTALS on branchAcctId:
     *   fromBookings = 2000 + 1350 + 3000 = 6350
     *   fromWalkInLogs = 3000
     *   totalRevenue = 9350
     *   totalCompletedJobs = 4 (3 bookings + 1 work log)
     *   totalCommissionPayable = 600 + 203 + 750 + 0 = 1553
     *   netOwnerRevenue = 9350 - 1553 = 7797
     *   byPaymentMethod: CASH=1350, CARD=2000, ONLINE=3000, BANK_TRANSFER=3000
     */
    let acctPendingBookingId = '';

    beforeAll(async () => {
      // 1) Completed APP Booking (customer1 -> owner accepts -> completes today via CARD)
      const app1 = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchAcctId,
          serviceIds: [svcHaircutId], // 2000 PKR (no override on branchAcctId)
          staffId: staffAcctCommId, // 30% comm => 600
          date: futureOpenDate,
          startTime: '10:00',
          paymentMethod: PaymentMethod.CASH,
        })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${app1.body.id}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${app1.body.id}/complete`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentMethod: PaymentMethod.CARD })
        .expect(200);

      // 2) Completed WALK_IN Booking (startNow=true, completeImmediately=true, CASH, 1350 PKR, comm 203)
      await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchAcctId,
          customerName: 'WalkIn Cash Client',
          serviceIds: [svcBlowoutId], // 1350 PKR
          staffId: staffAcctCommId, // 15% comm => 203
          startNow: true,
          completeImmediately: true,
          paymentMethod: PaymentMethod.CASH,
        })
        .expect(201);

      // 3) Active StaffWorkLog on Hybrid staff (ONLINE, 3000 PKR, 25% comm => 750)
      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffAcctHybridId}/work-logs`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          serviceId: svcFacialId,
          paymentMethod: PaymentMethod.ONLINE,
          customerName: 'Manual Log Client',
        })
        .expect(201);

      // 4) Completed WALK_IN on SALARY staff (BANK_TRANSFER, 3000 PKR, 0 comm)
      await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchAcctId,
          customerName: 'Bank Transfer WalkIn',
          serviceIds: [svcFacialId],
          staffId: staffAcctSalaryId,
          startNow: true,
          completeImmediately: true,
          paymentMethod: PaymentMethod.BANK_TRANSFER,
        })
        .expect(201);

      // 5) Voided StaffWorkLog on Commission staff (5000 PKR CASH -> MUST be excluded!)
      const toVoid = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffAcctCommId}/work-logs`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          customServiceName: 'Duplicate Entry Mistake',
          amount: 5000,
          paymentMethod: PaymentMethod.CASH,
        })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/work-logs/${toVoid.body.id}/void`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Entered by mistake' })
        .expect(200);

      // 6) PENDING APP Booking (excluded from revenue, counted in pendingRequestsCount)
      const pend = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchAcctId,
          serviceIds: [svcHaircutId],
          staffId: staffAcctCommId,
          date: futureOpenDate,
          startTime: '13:00',
        })
        .expect(201);
      acctPendingBookingId = pend.body.id;

      // 7) 4 CONFIRMED Walk-Ins scheduled TODAY (together with the 2 startNow completed walk-ins = 6 today active bookings -> verifies <= 5 cap!)
      for (const slot of ['09:00', '10:30', '12:00', '13:30']) {
        await request(app.getHttpServer())
          .post('/api/v1/owner/bookings/walk-in')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({
            branchId: branchAcctId,
            customerName: `Today Sched ${slot}`,
            serviceIds: [svcBlowoutId],
            staffId: staffAcctCommId,
            startNow: false,
            date: todayKarachi,
            startTime: slot,
          })
          .expect(201);
      }

      // 8) CANCELLED APP Booking (excluded from revenue and today active bookings)
      const canc = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchAcctId,
          serviceIds: [svcFacialId],
          staffId: staffAcctHybridId,
          date: futureOpenDate,
          startTime: '15:00',
        })
        .expect(201);
      await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${canc.body.id}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ reason: 'Test exclusion' })
        .expect(200);
    });

    it('6.1 GET /owner/dashboard computes exact unified todayRevenue, pendingRequestsCount, unreadNotificationsCount & caps todaySchedulePreview <= 5', async () => {
      // Cross-owner IDOR -> 403
      await request(app.getHttpServer())
        .get(`/api/v1/owner/dashboard?branchId=${branchAcctId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      const start = performance.now();
      const dash = await request(app.getHttpServer())
        .get(`/api/v1/owner/dashboard?branchId=${branchAcctId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      latencyReport['GET /owner/dashboard'] = Math.round((performance.now() - start) * 100) / 100;

      expect(dash.body.date).toBe(todayKarachi);
      expect(dash.body.revenue).toEqual({
        todayTotal: 9350,
        fromBookings: 6350,
        fromWalkInLogs: 3000,
      });
      expect(dash.body.bookings.pendingRequestsCount).toBe(1);
      expect(dash.body.bookings.todayTotal).toBe(6); // 2 completed walk-ins + 4 confirmed walk-ins today
      expect(dash.body.bookings.completedToday).toBe(2);
      expect(dash.body.bookings.remainingToday).toBe(4);
      expect(dash.body.bookings.cancelledToday).toBe(0);
      expect(typeof dash.body.bookings.overdueToday).toBe('number');
      expect(
        dash.body.bookings.completedToday +
          dash.body.bookings.remainingToday +
          dash.body.bookings.cancelledToday,
      ).toBe(dash.body.bookings.todayTotal);
      expect(dash.body.todaySchedulePreview).toHaveLength(5); // strictly capped at 5!
      expect(dash.body.unreadNotificationsCount).toBeGreaterThan(0);
    });

    it('6.2 GET /owner/revenue computes exact math across today, this_week, this_month, all_time & custom from/to with payment breakdown', async () => {
      // Invalid custom date range (from > to) -> 400
      const badRange = await request(app.getHttpServer())
        .get(`/api/v1/owner/revenue?branchId=${branchAcctId}&from=2026-12-10&to=2026-12-01`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(400);
      expect(badRange.body.code).toBe('INVALID_DATE_RANGE');

      // Cross-owner IDOR -> 403
      await request(app.getHttpServer())
        .get(`/api/v1/owner/revenue?branchId=${branchAcctId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // Check all named periods + custom today range
      for (const period of ['today', 'this_week', 'this_month', 'all_time']) {
        const start = performance.now();
        const res = await request(app.getHttpServer())
          .get(`/api/v1/owner/revenue?branchId=${branchAcctId}&period=${period}`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200);
        if (period === 'today') {
          latencyReport['GET /owner/revenue'] = Math.round((performance.now() - start) * 100) / 100;
        }

        expect(res.body.period).toBe(period);
        expect(res.body.totalRevenue).toBe(9350);
        expect(res.body.fromBookings).toBe(6350);
        expect(res.body.fromWalkInLogs).toBe(3000);
        expect(res.body.totalCompletedJobs).toBe(4);
        expect(res.body.totalCommissionPayable).toBe(1553);
        expect(res.body.netOwnerRevenue).toBe(7797);
        expect(res.body.byPaymentMethod).toEqual({
          CASH: 1350,
          CARD: 2000,
          ONLINE: 3000,
          BANK_TRANSFER: 3000,
        });
      }

      // Custom from/to matching today
      const customToday = await request(app.getHttpServer())
        .get(
          `/api/v1/owner/revenue?branchId=${branchAcctId}&from=${todayKarachi}&to=${todayKarachi}`,
        )
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(customToday.body.period).toBe('custom');
      expect(customToday.body.totalRevenue).toBe(9350);

      // Custom range in the past (yesterday) -> 0 revenue
      const customPast = await request(app.getHttpServer())
        .get(
          `/api/v1/owner/revenue?branchId=${branchAcctId}&from=${yesterdayKarachi}&to=${yesterdayKarachi}`,
        )
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(customPast.body.totalRevenue).toBe(0);
      expect(customPast.body.totalCompletedJobs).toBe(0);
    });

    it('6.3 GET /owner/staff/:id/earnings unifies APP, WALK_IN & MANUAL_WORK_LOG accurately for COMMISSION, HYBRID & SALARY staff with statusCounts & recordStatus filters', async () => {
      // COMMISSION staff (staffAcctCommId):
      // Completed: APP 2000 (comm 600) + WALK_IN 1350 (comm 203) => gross=3350, comm=803, completed=2
      // Confirmed: 4 walk-ins
      // Pending: 1 app booking (acctPendingBookingId)
      // Voided: 1 work log
      const commAll = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffAcctCommId}/earnings?period=all_time&limit=20`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(commAll.body.earnings).toEqual({
        totalEarnings: 803,
        baseSalary: 0,
        commissionEarned: 803,
        grossRevenue: 3350,
        completedCount: 2,
        avgPerJob: 1675,
      });
      expect(commAll.body.statusCounts).toEqual({
        all: 8, // 2 completed + 4 confirmed + 1 pending + 0 cancelled + 1 voided
        completed: 2,
        confirmed: 4,
        pending: 1,
        cancelled: 0,
        voided: 1,
      });

      const sources = new Set(commAll.body.records.map((r: any) => r.source));
      expect(sources.has('APP')).toBe(true);
      expect(sources.has('WALK_IN')).toBe(true);
      expect(sources.has('MANUAL_WORK_LOG')).toBe(true);

      // Test every recordStatus filter!
      const filterExpectations: Array<[string, number]> = [
        ['completed', 2],
        ['confirmed', 4],
        ['pending', 1],
        ['cancelled', 0],
        ['voided', 1],
      ];
      for (const [rs, expectedTotal] of filterExpectations) {
        const fRes = await request(app.getHttpServer())
          .get(`/api/v1/owner/staff/${staffAcctCommId}/earnings?period=all_time&recordStatus=${rs}`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200);
        expect(fRes.body.total).toBe(expectedTotal);
      }

      // HYBRID staff (staffAcctHybridId): baseSalary 25000 + MANUAL_WORK_LOG 3000 (comm 750) + 1 CANCELLED app booking
      const hybridRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffAcctHybridId}/earnings?period=all_time`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(hybridRes.body.earnings).toEqual({
        totalEarnings: 25750,
        baseSalary: 25000,
        commissionEarned: 750,
        grossRevenue: 3000,
        completedCount: 1,
        avgPerJob: 3000,
      });
      expect(hybridRes.body.statusCounts).toEqual({
        all: 2,
        completed: 1,
        confirmed: 0,
        pending: 0,
        cancelled: 1,
        voided: 0,
      });

      // SALARY staff (staffAcctSalaryId): baseSalary 50000 + WALK_IN 3000 (comm 0)
      const salaryRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffAcctSalaryId}/earnings?period=all_time`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(salaryRes.body.earnings).toEqual({
        totalEarnings: 50000,
        baseSalary: 50000,
        commissionEarned: 0,
        grossRevenue: 3000,
        completedCount: 1,
        avgPerJob: 3000,
      });
      expect(salaryRes.body.records[0].earningLabel).toBe('Included in Salary');
      expect(acctPendingBookingId).toBeTruthy();
    });

    it('6.4 GET /owner/branches/:branchId/daily-summary unifies completed bookings + active work logs with exact payment & staff breakdown', async () => {
      const summary = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchAcctId}/daily-summary?date=${todayKarachi}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(summary.body.totals).toEqual({
        totalJobs: 4,
        totalRevenue: 9350,
        cashTotal: 1350,
        cardTotal: 2000,
        onlineTotal: 3000,
        bankTransferTotal: 3000,
        totalStaffCommissionPayable: 1553,
        netOwnerRevenue: 7797,
        totalExpenses: 0,
        cashExpenses: 0,
        expensesCount: 0,
        netCashInDrawer: 1350,
        netProfitAfterExpenses: 7797,
      });

      const commRow = summary.body.staffBreakdown.find((r: any) => r.staffId === staffAcctCommId);
      const hybridRow = summary.body.staffBreakdown.find((r: any) => r.staffId === staffAcctHybridId);
      const salaryRow = summary.body.staffBreakdown.find((r: any) => r.staffId === staffAcctSalaryId);

      expect(commRow).toMatchObject({
        jobsCount: 2,
        revenueGenerated: 3350,
        commissionEarned: 803,
        cashCollected: 1350,
        cardCollected: 2000,
        onlineCollected: 0,
        bankTransferCollected: 0,
      });
      expect(hybridRow).toMatchObject({
        jobsCount: 1,
        revenueGenerated: 3000,
        commissionEarned: 750,
        onlineCollected: 3000,
      });
      expect(salaryRow).toMatchObject({
        jobsCount: 1,
        revenueGenerated: 3000,
        commissionEarned: 0,
        bankTransferCollected: 3000,
      });
    });

    it('6.5 [MEDIUM-2] Safe Soft-Delete: blocks delete with upcoming active booking (409 STAFF_HAS_UPCOMING_BOOKINGS), then soft-deletes once completed preserving history', async () => {
      // Create a future CONFIRMED walk-in booking for staffSoftDeleteId
      const bRes = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          customerName: 'SoftDelete Proof Client',
          serviceIds: [svcBlowoutId], // 1350 PKR, default 15% => 203 comm
          staffId: staffSoftDeleteId,
          startNow: false,
          date: futureOpenDate,
          startTime: '16:00',
          paymentMethod: PaymentMethod.CASH,
        })
        .expect(201);

      // Attempting to delete staff while future CONFIRMED booking exists -> 409 STAFF_HAS_UPCOMING_BOOKINGS!
      const blockedDel = await request(app.getHttpServer())
        .delete(`/api/v1/owner/staff/${staffSoftDeleteId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(409);
      expect(blockedDel.body.code).toBe('STAFF_HAS_UPCOMING_BOOKINGS');

      // Complete that booking -> PAID
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${bRes.body.id}/complete`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentMethod: PaymentMethod.CASH, paymentStatus: PaymentStatus.PAID })
        .expect(200);

      // Now delete staff -> MUST soft-delete cleanly because no active upcoming bookings remain!
      const delRes = await request(app.getHttpServer())
        .delete(`/api/v1/owner/staff/${staffSoftDeleteId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(delRes.body.deleted).toBe(true);
      expect(delRes.body.softDeleted).toBe(true);

      // Active staff GET & list must hide archived staff
      await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffSoftDeleteId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(404);

      const activeList = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(activeList.body.data.some((s: any) => s.id === staffSoftDeleteId)).toBe(false);

      // Earnings history STILL accessible with isArchived=true
      const earnings = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffSoftDeleteId}/earnings?period=all_time`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(earnings.body.staff.isArchived).toBe(true);
      expect(earnings.body.earnings.grossRevenue).toBe(1350);
      expect(earnings.body.earnings.commissionEarned).toBe(203);
      expect(earnings.body.records.some((r: any) => r.id === bRes.body.id)).toBe(true);

      // Booking detail & branch daily-summary STILL preserve soft-deleted staff's record
      const bookingDetail = await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings/${bRes.body.id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(bookingDetail.body.staff.id).toBe(staffSoftDeleteId);

      const dailySum = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=${todayKarachi}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(
        dailySum.body.staffBreakdown.some(
          (r: any) => r.staffId === staffSoftDeleteId && r.revenueGenerated === 1350,
        ),
      ).toBe(true);
    });
  });

  // =========================================================================
  // 7. NOTIFICATIONS & DEVICE TOKENS
  // =========================================================================

  describe('7. Notifications & Device Tokens', () => {
    it('7.1 Verifies all 5 booking lifecycle notifications, unreadOnly filter, single read, IDOR block & read-all', async () => {
      // Check Owner A notifications: must have BOOKING_REQUESTED & BOOKING_CANCELLED (from customer cancels)
      const ownerNotifs = await request(app.getHttpServer())
        .get('/api/v1/notifications?limit=50')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      const ownerTypes = new Set(ownerNotifs.body.data.map((n: any) => n.type));
      expect(ownerTypes.has(NotificationType.BOOKING_REQUESTED)).toBe(true);
      expect(ownerTypes.has(NotificationType.BOOKING_CANCELLED)).toBe(true);
      expect(ownerNotifs.body.unreadCount).toBeGreaterThan(0);

      // Check Customer 1 notifications: must have CONFIRMED, REJECTED, COMPLETED, CANCELLED
      const start = performance.now();
      const custNotifs = await request(app.getHttpServer())
        .get('/api/v1/notifications?limit=50')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(200);
      latencyReport['GET /notifications'] = Math.round((performance.now() - start) * 100) / 100;

      const custTypes = new Set(custNotifs.body.data.map((n: any) => n.type));
      expect(custTypes.has(NotificationType.BOOKING_REQUESTED)).toBe(true);
      expect(
        custNotifs.body.data.some(
          (n: any) =>
            n.type === NotificationType.BOOKING_REQUESTED &&
            n.title === 'Booking Request Sent',
        ),
      ).toBe(true);
      expect(custTypes.has(NotificationType.BOOKING_CONFIRMED)).toBe(true);
      expect(custTypes.has(NotificationType.BOOKING_REJECTED)).toBe(true);
      expect(custTypes.has(NotificationType.BOOKING_COMPLETED)).toBe(true);
      expect(custTypes.has(NotificationType.BOOKING_CANCELLED)).toBe(true);

      const initialUnread = custNotifs.body.unreadCount as number;
      expect(initialUnread).toBeGreaterThanOrEqual(4);
      const firstNotifId = custNotifs.body.data[0].id as string;

      // Cross-user IDOR on PATCH /notifications/:id/read -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/notifications/${firstNotifId}/read`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer2Token}`)
        .expect(403);

      // Unknown notification -> 404
      await request(app.getHttpServer())
        .patch(`/api/v1/notifications/${randomUUID()}/read`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(404);

      // Mark single notification as read (and test idempotency)
      const read1 = await request(app.getHttpServer())
        .patch(`/api/v1/notifications/${firstNotifId}/read`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(200);
      expect(read1.body.isRead).toBe(true);
      expect(read1.body.readAt).toBeTruthy();

      const read1Again = await request(app.getHttpServer())
        .patch(`/api/v1/notifications/${firstNotifId}/read`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(200);
      expect(read1Again.body.readAt).toBe(read1.body.readAt);

      // unreadOnly=true excludes the read notification & unreadCount decremented by 1
      const unreadOnly = await request(app.getHttpServer())
        .get('/api/v1/notifications?unreadOnly=true&limit=50')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(200);
      expect(unreadOnly.body.unreadCount).toBe(initialUnread - 1);
      expect(unreadOnly.body.data.every((n: any) => n.isRead === false)).toBe(true);
      expect(unreadOnly.body.data.some((n: any) => n.id === firstNotifId)).toBe(false);

      // PATCH /notifications/read-all marks remaining unread
      const readAll = await request(app.getHttpServer())
        .patch('/api/v1/notifications/read-all')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(200);
      expect(readAll.body.updatedCount).toBe(initialUnread - 1);

      const afterAll = await request(app.getHttpServer())
        .get('/api/v1/notifications?unreadOnly=true')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(200);
      expect(afterAll.body.unreadCount).toBe(0);
      expect(afterAll.body.total).toBe(0);
    });

    it('7.2 Device tokens: register, reassign across users via upsert, block cross-user delete & delete own token', async () => {
      const sharedToken = `fcm_qa_device_token_${runId}_abcdef123456`;

      // Validation: too short token -> 400
      await request(app.getHttpServer())
        .post('/api/v1/notifications/device-token')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ token: 'short', platform: DevicePlatform.ANDROID })
        .expect(400);

      // Customer 1 registers token (ANDROID)
      const reg1 = await request(app.getHttpServer())
        .post('/api/v1/notifications/device-token')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ token: sharedToken, platform: DevicePlatform.ANDROID })
        .expect(201);
      expect(reg1.body.token).toBe(sharedToken);
      expect(reg1.body.platform).toBe(DevicePlatform.ANDROID);

      // Customer 2 logs in on same device & registers same token (IOS) -> reassigned via upsert!
      const reg2 = await request(app.getHttpServer())
        .post('/api/v1/notifications/device-token')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer2Token}`)
        .send({ token: sharedToken, platform: DevicePlatform.IOS })
        .expect(201);
      expect(reg2.body.id).toBe(reg1.body.id);
      expect(reg2.body.platform).toBe(DevicePlatform.IOS);

      const dbToken = await prisma.deviceToken.findUnique({ where: { token: sharedToken } });
      expect(dbToken?.userId).toBe(customer2Id);

      // Customer 1 attempts to delete Customer 2's reassigned token -> removed: false, count: 0
      const wrongDel = await request(app.getHttpServer())
        .delete('/api/v1/notifications/device-token')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ token: sharedToken })
        .expect(200);
      expect(wrongDel.body).toEqual({ removed: false, count: 0 });

      // Token still exists in DB for Customer 2
      const stillThere = await prisma.deviceToken.findUnique({ where: { token: sharedToken } });
      expect(stillThere?.userId).toBe(customer2Id);

      // Customer 2 deletes own token -> removed: true, count: 1
      const okDel = await request(app.getHttpServer())
        .delete('/api/v1/notifications/device-token')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer2Token}`)
        .send({ token: sharedToken })
        .expect(200);
      expect(okDel.body).toEqual({ removed: true, count: 1 });

      const gone = await prisma.deviceToken.findUnique({ where: { token: sharedToken } });
      expect(gone).toBeNull();
    });
  });

  // =========================================================================
  // 8. VERIFIED REVIEWS (Review.isVerifiedBooking)
  // =========================================================================

  describe('8. Verified Reviews (POST /salons/:branchId/reviews)', () => {
    it('8.1 Sets isVerifiedBooking=false without completed booking and isVerifiedBooking=true with completed booking', async () => {
      // Customer 2 has NO completed booking at branchA1 -> isVerifiedBooking: false
      const unverified = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer2Token}`)
        .send({
          rating: 4,
          comment: 'Walked past the salon and loved the ambiance!',
          serviceId: svcHaircutId,
        })
        .expect(201);
      expect(unverified.body.isVerifiedBooking).toBe(false);

      // Customer 1 HAS a COMPLETED booking at branchA1 -> isVerifiedBooking: true
      const verified = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          rating: 5,
          comment: 'Amazing precision haircut, highly recommended!',
          serviceId: svcHaircutId,
        })
        .expect(201);
      expect(verified.body.isVerifiedBooking).toBe(true);

      // Verify public GET /salons/:branchId/reviews surfaces both flags accurately
      const listRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      const c1Review = listRes.body.data.find((r: any) => r.author.id === customer1Id);
      const c2Review = listRes.body.data.find((r: any) => r.author.id === customer2Id);
      expect(c1Review?.isVerifiedBooking).toBe(true);
      expect(c2Review?.isVerifiedBooking).toBe(false);
    });
  });

  // =========================================================================
  // 9. PERFORMANCE SLA & STRICT REGRESSION VERIFICATION (HIGH/MEDIUM/LOW FIXES)
  // =========================================================================

  describe('9. Performance SLA & Strict Regression Verification (All 9 Audit Fixes)', () => {
    it('9.1 Confirms all measured Sprint 3 endpoints meet local latency SLA (< 500ms)', () => {
      const entries = Object.entries(latencyReport);
      expect(entries.length).toBeGreaterThanOrEqual(8);
      for (const [, ms] of entries) {
        expect(ms).toBeLessThan(500);
      }
    });

    it('9.2 [HIGH-1 & LOW-3] Rejects REFUNDED on completion (400), excludes UNPAID completed bookings from all accounting endpoints & exposes multi-currency breakdown', async () => {
      const todayDubai = getLocalDateString(new Date(), 'Asia/Dubai');

      const walkInA2 = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA2Id,
          serviceIds: [svcBlowoutId], // 1350 AED
          staffId: staffA2Id,
          startNow: true,
          completeImmediately: false,
        })
        .expect(201);

      // REFUNDED must be rejected with 400 Bad Request
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${walkInA2.body.id}/complete`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.REFUNDED })
        .expect(400);

      // Completing as UNPAID succeeds (200) but MUST NOT be counted in collected revenue or commission!
      const unpaidComp = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${walkInA2.body.id}/complete`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.UNPAID })
        .expect(200);
      expect(unpaidComp.body.status).toBe(BookingStatus.COMPLETED);
      expect(unpaidComp.body.paymentStatus).toBe(PaymentStatus.UNPAID);

      const [revA2, dashA2, earnA2, dailyA2] = await Promise.all([
        request(app.getHttpServer())
          .get(`/api/v1/owner/revenue?branchId=${branchA2Id}&period=all_time`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200),
        request(app.getHttpServer())
          .get(`/api/v1/owner/dashboard?branchId=${branchA2Id}`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200),
        request(app.getHttpServer())
          .get(`/api/v1/owner/staff/${staffA2Id}/earnings?period=all_time`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200),
        request(app.getHttpServer())
          .get(`/api/v1/owner/branches/${branchA2Id}/daily-summary?date=${todayDubai}`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200),
      ]);

      expect(revA2.body.totalRevenue).toBe(0);
      expect(revA2.body.totalCommissionPayable).toBe(0);
      expect(revA2.body.totalCompletedJobs).toBe(0);
      expect(dashA2.body.revenue.todayTotal).toBe(0);
      expect(earnA2.body.earnings.grossRevenue).toBe(0);
      expect(earnA2.body.earnings.commissionEarned).toBe(0);
      expect(earnA2.body.earnings.completedCount).toBe(0);
      expect(dailyA2.body.totals.totalRevenue).toBe(0);
      expect(dailyA2.body.totals.totalStaffCommissionPayable).toBe(0);

      // Now add a PAID completed walk-in on Branch A2 (AED) & verify brand-wide multi-currency revenue breakdown
      await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA2Id,
          serviceIds: [svcBlowoutId], // 1350 AED, 25% comm => 338
          staffId: staffA2Id,
          startNow: true,
          completeImmediately: true,
          paymentMethod: PaymentMethod.CARD,
        })
        .expect(201);

      const multiCurrRev = await request(app.getHttpServer())
        .get('/api/v1/owner/revenue?period=all_time')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(multiCurrRev.body.isMultiCurrency).toBe(true);
      expect(Array.isArray(multiCurrRev.body.byCurrency)).toBe(true);
      const aedBucket = multiCurrRev.body.byCurrency.find((b: any) => b.currency === 'AED');
      const pkrBucket = multiCurrRev.body.byCurrency.find((b: any) => b.currency === 'PKR');
      expect(aedBucket).toMatchObject({
        currency: 'AED',
        totalRevenue: 1350,
        fromBookings: 1350,
        fromWalkInLogs: 0,
        commissionPayable: 338,
        netOwnerRevenue: 1012,
      });
      expect(pkrBucket).toBeDefined();
      expect(pkrBucket.totalRevenue).toBeGreaterThanOrEqual(9350);
    });

    it('9.3 [HIGH-2] LIVE CONCURRENCY TOCTOU RACE TEST: simultaneous customer cancel + owner complete (and accept) -> strictly 1 succeeds (200), 1 gets 409, zero DB corruption & strictly 1 notification', async () => {
      // Race 1: CONFIRMED booking -> Customer Cancel vs Owner Complete simultaneously
      const bConf = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffCommId,
          date: futureOpenDate2,
          startTime: '19:00',
        })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${bConf.body.id}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      const [cancelRes, completeRes] = await Promise.all([
        request(app.getHttpServer())
          .patch(`/api/v1/bookings/${bConf.body.id}/cancel`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${customer1Token}`)
          .send({ reason: 'Raced customer cancel' }),
        request(app.getHttpServer())
          .patch(`/api/v1/owner/bookings/${bConf.body.id}/complete`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({ paymentMethod: PaymentMethod.CASH }),
      ]);

      const race1Statuses = [cancelRes.status, completeRes.status].sort();
      expect(race1Statuses).toEqual([200, 409]);
      const loser1 = cancelRes.status === 409 ? cancelRes : completeRes;
      expect(loser1.body.code).toBe('INVALID_BOOKING_TRANSITION');

      // Verify DB row is strictly consistent (never hybrid CANCELLED + COMPLETED)
      const dbRow1 = await prisma.booking.findUniqueOrThrow({ where: { id: bConf.body.id } });
      if (dbRow1.status === BookingStatus.COMPLETED) {
        expect(dbRow1.completedAt).not.toBeNull();
        expect(dbRow1.cancelledAt).toBeNull();
        expect(dbRow1.cancelledBy).toBeNull();
      } else {
        expect(dbRow1.status).toBe(BookingStatus.CANCELLED);
        expect(dbRow1.cancelledAt).not.toBeNull();
        expect(dbRow1.cancelledBy).toBe(CancelledBy.CUSTOMER);
        expect(dbRow1.completedAt).toBeNull();
      }

      // Verify strictly 1 terminal notification (COMPLETED or CANCELLED) was emitted for this booking
      const terminalNotifs = await prisma.notification.findMany({
        where: {
          type: { in: [NotificationType.BOOKING_COMPLETED, NotificationType.BOOKING_CANCELLED] },
          data: { path: ['bookingId'], equals: bConf.body.id },
        },
      });
      expect(terminalNotifs).toHaveLength(1);

      // Race 2: PENDING booking -> Owner Accept vs Owner Reject simultaneously (strictly mutually exclusive)
      const bPend = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffCommId,
          date: futureOpenDate2,
          startTime: '19:30',
        })
        .expect(201);

      const [acceptRace, rejectRace] = await Promise.all([
        request(app.getHttpServer())
          .patch(`/api/v1/owner/bookings/${bPend.body.id}/accept`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`),
        request(app.getHttpServer())
          .patch(`/api/v1/owner/bookings/${bPend.body.id}/reject`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({ reason: 'Raced owner reject' }),
      ]);

      expect([acceptRace.status, rejectRace.status].sort()).toEqual([200, 409]);
      const loser2 = acceptRace.status === 409 ? acceptRace : rejectRace;
      expect(loser2.body.code).toBe('INVALID_BOOKING_TRANSITION');

      // Race 3: PENDING booking -> Owner Reject vs Customer Cancel simultaneously (both terminal CANCELLED -> strictly 1 wins)
      const bPend2 = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffCommId,
          date: futureOpenDate2,
          startTime: '20:00',
        })
        .expect(201);

      const [rejectRace2, cancelRace2] = await Promise.all([
        request(app.getHttpServer())
          .patch(`/api/v1/owner/bookings/${bPend2.body.id}/reject`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({ reason: 'Raced reject vs cancel' }),
        request(app.getHttpServer())
          .patch(`/api/v1/bookings/${bPend2.body.id}/cancel`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${customer1Token}`)
          .send({ reason: 'Raced cancel vs reject' }),
      ]);

      expect([rejectRace2.status, cancelRace2.status].sort()).toEqual([200, 409]);
      const loser3 = rejectRace2.status === 409 ? rejectRace2 : cancelRace2;
      expect(loser3.body.code).toBe('INVALID_BOOKING_TRANSITION');
    });

    it('9.4 [HIGH-3] Blocks owner walk-in bookings on SUSPENDED (409 BRANCH_SUSPENDED) and PENDING_APPROVAL/DRAFT (409 BRANCH_NOT_APPROVED) branches', async () => {
      const suspWalkIn = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchSuspendedId,
          serviceIds: [svcBlowoutId],
          startNow: true,
        })
        .expect(409);
      expect(suspWalkIn.body.code).toBe('BRANCH_SUSPENDED');

      const pendWalkIn = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchPendingId,
          serviceIds: [svcBlowoutId],
          startNow: true,
        })
        .expect(409);
      expect(pendWalkIn.body.code).toBe('BRANCH_NOT_APPROVED');

      const draftWalkIn = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchDraftId,
          serviceIds: [svcBlowoutId],
          startNow: true,
        })
        .expect(409);
      expect(draftWalkIn.body.code).toBe('BRANCH_NOT_APPROVED');
    });

    it('9.5 [MEDIUM-1] Enforces StaffService specialization in /slots & customer POST /bookings while preserving flexible owner walk-in override', async () => {
      // Explicit unassigned staff in /slots -> 200 with empty slots[]
      const unassignedStaffSlots = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}&serviceIds=${svcHaircutId}&staffId=${staffSalaryId}`,
        )
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(unassignedStaffSlots.body.isOpen).toBe(true);
      expect(unassignedStaffSlots.body.slots).toEqual([]);

      // Service with zero assigned staff in /slots -> 200 with empty slots[]
      const noStaffSvcSlots = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/${branchA1Id}/slots?date=${futureOpenDate}&serviceIds=${svcUnassignedId}`,
        )
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(noStaffSvcSlots.body.isOpen).toBe(true);
      expect(noStaffSvcSlots.body.slots).toEqual([]);

      // Customer POST /bookings with explicit unassigned staff -> 400 STAFF_NOT_ASSIGNED_TO_SERVICE
      const explicitErr = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffSalaryId,
          date: futureOpenDate2,
          startTime: '11:00',
        })
        .expect(400);
      expect(explicitErr.body.code).toBe('STAFF_NOT_ASSIGNED_TO_SERVICE');

      // Customer POST /bookings auto-assign for service with no qualified staff -> 409 NO_STAFF_AVAILABLE
      const autoErr = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcUnassignedId],
          date: futureOpenDate2,
          startTime: '11:00',
        })
        .expect(409);
      expect(autoErr.body.code).toBe('NO_STAFF_AVAILABLE');

      // Owner walk-in with explicit unassigned staff STILL succeeds (owner override)
      const ownerOverride = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffSalaryId,
          startNow: false,
          date: futureOpenDate2,
          startTime: '11:00',
        })
        .expect(201);
      expect(ownerOverride.body.staff.id).toBe(staffSalaryId);
    });

    it('9.6 [LOW-1 & LOW-4] Formats midnight endTime as "24:00" and evaluates branch-agnostic ?date= in each branch local timezone', async () => {
      // Extend Branch A2 (Asia/Dubai UTC+4) operating hours for futureDubaiDate weekday to 00:00..24:00
      const dubaiWeekday = getWeekdayForDateString(futureDubaiDate);
      await prisma.branchHours.update({
        where: { branchId_day: { branchId: branchA2Id, day: dubaiWeekday } },
        data: { opensAtMin: 0, closesAtMin: 1440 },
      });

      // 23:30 + 30m = midnight -> endTime MUST be "24:00"
      const midnightBooking = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA2Id,
          serviceIds: [svcBlowoutId], // 30m
          staffId: staffA2Id,
          startNow: false,
          date: futureDubaiDate,
          startTime: '23:30',
        })
        .expect(201);
      expect(midnightBooking.body.startTime).toBe('23:30');
      expect(midnightBooking.body.endTime).toBe('24:00');

      // Early morning 01:00 local in Asia/Dubai (UTC+4) = 21:00 UTC on the PREVIOUS UTC day!
      const earlyDubai = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({
          branchId: branchA2Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA2Id,
          date: futureDubaiDate,
          startTime: '01:00',
        })
        .expect(201);
      expect(earlyDubai.body.date).toBe(futureDubaiDate);
      expect(earlyDubai.body.startTime).toBe('01:00');
      // Branch A2 has brand logo but no branch gallery images -> logoUrl is non-null, coverImageUrl is explicitly null
      expect(earlyDubai.body.branch).toHaveProperty('logoUrl');
      expect(earlyDubai.body.branch).toHaveProperty('coverImageUrl');
      expect(typeof earlyDubai.body.branch.logoUrl).toBe('string');
      expect(earlyDubai.body.branch.logoUrl).toContain('brand_logo/');
      expect(earlyDubai.body.branch.coverImageUrl).toBeNull();

      // Customer GET /bookings?date=futureDubaiDate WITHOUT branchId MUST include the 01:00 Dubai booking!
      const custByDate = await request(app.getHttpServer())
        .get(`/api/v1/bookings?date=${futureDubaiDate}&limit=50`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customer1Token}`)
        .expect(200);
      expect(custByDate.body.data.some((b: any) => b.id === earlyDubai.body.id)).toBe(true);

      // Owner GET /owner/bookings?date=futureDubaiDate WITHOUT branchId (multi-timezone brand) MUST include it too!
      const ownerByDate = await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings?date=${futureDubaiDate}&limit=50`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(ownerByDate.body.data.some((b: any) => b.id === earlyDubai.body.id)).toBe(true);
    });
  });
});
