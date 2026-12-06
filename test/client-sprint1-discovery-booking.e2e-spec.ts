import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BookingSource,
  BookingStatus,
  BranchStatus,
  EarningType,
  MediaPurpose,
  NotificationType,
  PaymentMethod,
  PaymentStatus,
  PromoDiscountType,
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

describe('Client Sprint 1 — Discovery, Unified Catalog, Artists & Exhaustive Booking Engine E2E', () => {
  jest.setTimeout(120000);

  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;

  const runId = Date.now();
  const otpSecret =
    process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

  const ownerEmail = `cs1_owner_${runId}@example.com`;
  const ownerFarEmail = `cs1_far_${runId}@example.com`;
  const ownerCEmail = `cs1_ownerc_${runId}@example.com`;
  const cust1Email = `cs1_cust1_${runId}@example.com`;
  const cust2Email = `cs1_cust2_${runId}@example.com`;
  const cust3Email = `cs1_cust3_${runId}@example.com`;
  const cust4Email = `cs1_cust4_${runId}@example.com`;

  let adminToken = '';
  let ownerToken = '';
  let ownerId = '';
  let ownerFarToken = '';
  let ownerFarId = '';
  let ownerCToken = '';
  let ownerCId = '';
  let cust1Token = '';
  let cust1Id = '';
  let cust2Token = '';
  let cust2Id = '';
  let cust3Token = '';
  let cust3Id = '';
  let cust4Token = '';
  let cust4Id = '';

  let karachiCityId = '';
  let catPrimaryId = '';
  let catSecondaryId = '';
  let isolatedFeedCatId = '';

  // Primary Brand & Branches
  let brandAId = '';
  let branchBookingId = ''; // Open 10:00–19:00 all days, 3 qualified staff (E1, E2, E3), autoConfirm=false initially
  let branchCalendarId = ''; // Open 10:00–13:00 (6 days, 1 weekday closed), 1 staff, for fast calendar tests
  let branchFeaturedTargetId = ''; // For featured/explore tests (Karachi Clifton coords)

  // Secondary Brands for Feed Diversity + Geo Proximity
  let brandBId = '';
  let branchBId = ''; // Nearby (24.8615, 67.0020) ~0.1km from viewer
  let brandCId = '';
  let branchCId = ''; // Far away (31.5204, 74.3587 Lahore ~1020km from viewer)

  // Services on Brand A
  let svcWax180Id = ''; // 180 min (3 hours), 5000 PKR, catPrimary
  let svcHair60Id = ''; // 60 min, 2000 PKR (override on branchBooking: price=2500, discount=20% => 2000, duration=45 min? Keep base 60 on branchBooking, override on svcOverrideId!)
  let svcBlowout30Id = ''; // 30 min, 1000 PKR, catPrimary
  let svcOverrideId = ''; // Base 3000 PKR / 60 min, branch override => price 2400, discount 10% (2160), duration 45 min, catSecondary
  let svcDisabledId = ''; // Disabled via BranchServiceOverride on branchBooking
  let dealComboId = ''; // 2000 PKR, contains svcBlowout30 (30 min) -> total deal duration = 30 min
  let dealExpiredId = ''; // Expired yesterday -> excluded from catalog & rejected by staff?dealId

  // Promo on Brand A
  const promoCode = `CS1SAVE10_${runId % 10000}`;

  // Staff on branchBooking (3 online qualified staff: E1, E2, E3 + 1 offline)
  let staffE1Id = ''; // Master Colorist — assigned ALL active services (Wax180, Hair60, Blowout30, Override)
  let staffE2Id = ''; // Senior Stylist — assigned Wax180, Hair60, Blowout30
  let staffE3Id = ''; // Senior Stylist — assigned Wax180, Hair60, Blowout30
  let staffOfflineId = ''; // Offline — must never appear in public /staff or /slots

  // Staff on branchCalendar (1 online staff)
  let staffCalId = '';

  // Dynamic dates in Asia/Karachi
  let todayKarachi = '';
  let dateBlock1 = ''; // +1: 3-hour contiguous blocking & back-to-back
  let dateBlock2 = ''; // +2: pre-overlap boundary & includeUnavailable & grouped buckets
  let datePool = ''; // +3: 3-staff capacity pool & 5-way parallel concurrency
  let dateFairLoad = ''; // +4: fair least-loaded distribution & specific staff vs pool
  let dateCombo = ''; // +5: deal + services combo + walk-in + autoConfirm toggle
  let calendarMonth = ''; // Next month YYYY-MM so we have clean future days + deterministic CLOSED/HOLIDAY/FULLY_BOOKED
  let pastMonth = ''; // Previous month YYYY-MM so every day is deterministically PAST
  let calClosedWeekday: Weekday = Weekday.SUNDAY;
  let calHolidayDate = '';
  let calFullyBookedDate = '';
  let calAvailableDate = '';

  let ipCounter = 1;
  const nextIp = () => {
    ipCounter += 1;
    const third = Math.floor(ipCounter / 250) % 250;
    const fourth = (ipCounter % 250) + 1;
    return `10.88.${third}.${fourth}`;
  };

  const registerAndVerify = async (
    email: string,
    fullName: string,
    role: 'CUSTOMER' | 'OWNER',
    password: string,
    phone = '03001234567',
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

    const code = '135791';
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
          dateOfBirth: '1996-08-15',
          phone,
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId: karachiCityId,
        })
        .expect(200);
      token = compRes.body.accessToken as string;
    }

    return { token, userId };
  };

  const seedMediaAsset = async (ownerUserId: string, purpose: MediaPurpose) => {
    const asset = await prisma.mediaAsset.create({
      data: {
        ownerId: ownerUserId,
        purpose,
        key: `${purpose.toLowerCase()}/${ownerUserId}/cs1-${randomUUID()}.webp`,
        mimeType: 'image/webp',
        width: 800,
        height: 600,
        sizeBytes: 38_000,
        confirmedAt: new Date(),
      },
    });
    return asset.id;
  };

  const getOffsetMonth = (baseYyyyMm: string, deltaMonths: number): string => {
    const [y, m] = baseYyyyMm.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + deltaMonths, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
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

    const now = new Date();
    todayKarachi = getLocalDateString(now, 'Asia/Karachi');
    dateBlock1 = addDaysToDateString(todayKarachi, 1);
    dateBlock2 = addDaysToDateString(todayKarachi, 2);
    datePool = addDaysToDateString(todayKarachi, 3);
    dateFairLoad = addDaysToDateString(todayKarachi, 4);
    dateCombo = addDaysToDateString(todayKarachi, 5);

    const currentMonth = todayKarachi.slice(0, 7);
    calendarMonth = getOffsetMonth(currentMonth, 1);
    pastMonth = getOffsetMonth(currentMonth, -1);

    // Pick deterministic dates inside calendarMonth:
    // Find first 3 non-SUNDAY dates in calendarMonth for holiday, fully booked, available
    const [calYear, calMon] = calendarMonth.split('-').map(Number);
    const calDaysCount = new Date(Date.UTC(calYear, calMon, 0)).getUTCDate();
    const openDaysInCalMonth: string[] = [];
    for (let d = 1; d <= calDaysCount; d++) {
      const ds = `${calendarMonth}-${String(d).padStart(2, '0')}`;
      if (getWeekdayForDateString(ds) !== calClosedWeekday) {
        openDaysInCalMonth.push(ds);
      }
    }
    calHolidayDate = openDaysInCalMonth[0];
    calFullyBookedDate = openDaysInCalMonth[1];
    calAvailableDate = openDaysInCalMonth[2];

    // Fetch cities & categories
    const citiesRes = await request(app.getHttpServer())
      .get('/api/v1/locations/cities?countryCode=PK')
      .set('X-Forwarded-For', nextIp())
      .expect(200);
    const karachi = citiesRes.body.find((c: any) => c.name === 'Karachi') ?? citiesRes.body[0];
    karachiCityId = karachi.id;

    const catsRes = await request(app.getHttpServer())
      .get('/api/v1/categories')
      .set('X-Forwarded-For', nextIp())
      .expect(200);
    catPrimaryId = catsRes.body.data[0].id;
    catSecondaryId = catsRes.body.data[1]?.id ?? catsRes.body.data[0].id;

    // Create an isolated category for Smart Discover Feed anti-spam tests so seeded posts never interfere
    const isolatedCat = await prisma.serviceCategory.create({
      data: {
        name: `CS1 Feed Cat ${runId}`,
        slug: `cs1-feed-cat-${runId}`,
        isActive: true,
        sortOrder: 999,
      },
    });
    isolatedFeedCatId = isolatedCat.id;

    // Admin login
    const adminLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', nextIp())
      .send({
        email: process.env.ADMIN_EMAIL || 'admin@salon.local',
        password: process.env.ADMIN_PASSWORD || 'ChangeMe-Strong-Pass-123',
        role: 'ADMIN',
      })
      .expect(200);
    adminToken = adminLogin.body.accessToken;

    // Register actors
    const oa = await registerAndVerify(ownerEmail, 'Client Owner Alpha', 'OWNER', 'OwnerPass123!');
    ownerToken = oa.token;
    ownerId = oa.userId;

    const ob = await registerAndVerify(ownerFarEmail, 'Client Owner Beta', 'OWNER', 'OwnerPass123!');
    ownerFarToken = ob.token;
    ownerFarId = ob.userId;

    const oc = await registerAndVerify(ownerCEmail, 'Client Owner Gamma', 'OWNER', 'OwnerPass123!');
    ownerCToken = oc.token;
    ownerCId = oc.userId;

    const c1 = await registerAndVerify(cust1Email, 'Client Cust One', 'CUSTOMER', 'CustPass123!', '03001110001');
    cust1Token = c1.token;
    cust1Id = c1.userId;

    const c2 = await registerAndVerify(cust2Email, 'Client Cust Two', 'CUSTOMER', 'CustPass123!', '03001110002');
    cust2Token = c2.token;
    cust2Id = c2.userId;

    const c3 = await registerAndVerify(cust3Email, 'Client Cust Three', 'CUSTOMER', 'CustPass123!', '03001110003');
    cust3Token = c3.token;
    cust3Id = c3.userId;

    const c4 = await registerAndVerify(cust4Email, 'Client Cust Four', 'CUSTOMER', 'CustPass123!', '03001110004');
    cust4Token = c4.token;
    cust4Id = c4.userId;

    // Seed Brands
    const brandA = await prisma.brand.create({
      data: {
        ownerId,
        name: `CS1 Luxe Studio ${runId}`,
        currency: 'PKR',
        isTrusted: true,
        verifiedAt: new Date(),
      },
    });
    brandAId = brandA.id;

    const brandB = await prisma.brand.create({
      data: {
        ownerId: ownerFarId,
        name: `CS1 Nearby Glam ${runId}`,
        currency: 'PKR',
        isTrusted: true,
        verifiedAt: new Date(),
      },
    });
    brandBId = brandB.id;

    const brandC = await prisma.brand.create({
      data: {
        ownerId: ownerCId,
        name: `CS1 Distant Lahore ${runId}`,
        currency: 'PKR',
        isTrusted: true,
        verifiedAt: new Date(),
      },
    });
    brandCId = brandC.id;

    // Branch 1: Primary Booking Branch (10:00-19:00 every day, Karachi 24.8607, 67.0011)
    const branchBooking = await prisma.branch.create({
      data: {
        brandId: brandAId,
        name: `Clifton Main ${runId}`,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        type: SalonType.LADIES,
        cityId: karachiCityId,
        addressLine: 'Clifton Block 4, Karachi',
        phone: '+923001112233',
        latitude: 24.8607,
        longitude: 67.0011,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        ratingAvg: 4.8,
        reviewsCount: 12,
        hours: {
          create: ALL_WEEKDAYS.map((day) => ({
            day,
            opensAtMin: 10 * 60, // 10:00
            closesAtMin: 19 * 60, // 19:00
          })),
        },
      },
    });
    branchBookingId = branchBooking.id;

    // Branch 2: Calendar Branch (10:00-13:00 Mon-Sat, Sunday CLOSED)
    const branchCalendar = await prisma.branch.create({
      data: {
        brandId: brandAId,
        name: `Calendar Annex ${runId}`,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        type: SalonType.LADIES,
        cityId: karachiCityId,
        addressLine: 'DHA Phase 6, Karachi',
        phone: '+923001112244',
        latitude: 24.8138,
        longitude: 67.0645,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        hours: {
          create: ALL_WEEKDAYS.filter((d) => d !== calClosedWeekday).map((day) => ({
            day,
            opensAtMin: 10 * 60, // 10:00
            closesAtMin: 13 * 60, // 13:00
          })),
        },
      },
    });
    branchCalendarId = branchCalendar.id;

    // Branch 3: Featured Target Branch (ratingAvg 3.5 so sort=featured puts it ABOVE 4.8 branchBooking!)
    const branchFeaturedTarget = await prisma.branch.create({
      data: {
        brandId: brandAId,
        name: `Featured Flagship ${runId}`,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        type: SalonType.UNISEX,
        cityId: karachiCityId,
        addressLine: 'Zamzama Commercial, Karachi',
        phone: '+923001112255',
        latitude: 24.8200,
        longitude: 67.0350,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        ratingAvg: 3.5,
        reviewsCount: 2,
        hours: {
          create: ALL_WEEKDAYS.map((day) => ({
            day,
            opensAtMin: 10 * 60,
            closesAtMin: 19 * 60,
          })),
        },
      },
    });
    branchFeaturedTargetId = branchFeaturedTarget.id;

    // Branch B (Nearby ~0.12km from 24.8607, 67.0011)
    const branchB = await prisma.branch.create({
      data: {
        brandId: brandBId,
        name: `Nearby Studio ${runId}`,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        type: SalonType.LADIES,
        cityId: karachiCityId,
        addressLine: 'Saddar, Karachi',
        phone: '+923002223344',
        latitude: 24.8615,
        longitude: 67.0020,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
      },
    });
    branchBId = branchB.id;

    // Branch C (Far away ~1020km from Karachi viewer)
    const branchC = await prisma.branch.create({
      data: {
        brandId: brandCId,
        name: `Far Away Studio ${runId}`,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        type: SalonType.LADIES,
        cityId: karachiCityId,
        addressLine: 'Gulberg, Lahore',
        phone: '+923003334455',
        latitude: 31.5204,
        longitude: 74.3587,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
      },
    });
    branchCId = branchC.id;

    // Seed Services on Brand A
    const sWax = await prisma.service.create({
      data: {
        brandId: brandAId,
        categoryId: catPrimaryId,
        name: 'Full Body Wax 180',
        description: 'Complete 3-hour luxury waxing session',
        price: 5000,
        discountPercent: 0,
        durationMin: 180,
        isActive: true,
      },
    });
    svcWax180Id = sWax.id;

    const sHair = await prisma.service.create({
      data: {
        brandId: brandAId,
        categoryId: catPrimaryId,
        name: 'Signature Haircut 60',
        description: 'Precision cut and wash',
        price: 2000,
        discountPercent: 0,
        durationMin: 60,
        isActive: true,
      },
    });
    svcHair60Id = sHair.id;

    const sBlow = await prisma.service.create({
      data: {
        brandId: brandAId,
        categoryId: catPrimaryId,
        name: 'Express Blowout 30',
        description: 'Quick sleek blowout',
        price: 1000,
        discountPercent: 0,
        durationMin: 30,
        isActive: true,
      },
    });
    svcBlowout30Id = sBlow.id;

    const sOver = await prisma.service.create({
      data: {
        brandId: brandAId,
        categoryId: catSecondaryId,
        name: 'Keratin Gloss Override',
        description: 'Branch overridden price & duration',
        price: 3000,
        discountPercent: 0,
        durationMin: 60,
        isActive: true,
      },
    });
    svcOverrideId = sOver.id;

    const sDis = await prisma.service.create({
      data: {
        brandId: brandAId,
        categoryId: catPrimaryId,
        name: 'Disabled At Branch Service',
        description: 'Should be excluded from catalog',
        price: 1500,
        discountPercent: 0,
        durationMin: 30,
        isActive: true,
      },
    });
    svcDisabledId = sDis.id;

    // Branch overrides on branchBooking
    await prisma.branchService.createMany({
      data: [
        {
          branchId: branchBookingId,
          serviceId: svcOverrideId,
          isAvailable: true,
          priceOverride: 2400,
          discountPercentOverride: 10, // final price = 2160
          durationMinOverride: 45,
        },
        {
          branchId: branchBookingId,
          serviceId: svcDisabledId,
          isAvailable: false,
        },
      ],
    });

    // Seed Active Deal (Blowout30 => 30 min, discountedPrice = 800) & Expired Deal
    const dCombo = await prisma.deal.create({
      data: {
        brandId: brandAId,
        name: 'Glow Express Deal',
        description: 'Express Blowout at deal price',
        discountedPrice: 800,
        isActive: true,
        startsAt: new Date(Date.now() - 86_400_000),
        endsAt: new Date(Date.now() + 30 * 86_400_000),
        items: {
          create: [{ serviceId: svcBlowout30Id }],
        },
      },
    });
    dealComboId = dCombo.id;

    const dExp = await prisma.deal.create({
      data: {
        brandId: brandAId,
        name: 'Expired Flash Deal',
        description: 'Should not appear in catalog',
        discountedPrice: 500,
        isActive: true,
        startsAt: new Date(Date.now() - 10 * 86_400_000),
        endsAt: new Date(Date.now() - 86_400_000),
        items: {
          create: [{ serviceId: svcBlowout30Id }],
        },
      },
    });
    dealExpiredId = dExp.id;

    // Seed Promo Code (10% off on Brand A)
    await prisma.promoCode.create({
      data: {
        brandId: brandAId,
        code: promoCode,
        title: 'CS1 10% Off',
        discountType: PromoDiscountType.PERCENTAGE,
        discountValue: 10,
        isActive: true,
        startsAt: new Date(Date.now() - 86_400_000),
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
      },
    });

    // Seed Staff on branchBooking: E1 (Master Colorist — all 4 active services), E2 & E3 (Senior Stylist — 3 services), Offline (hidden)
    const e1 = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchBookingId,
        fullName: 'Ayesha Artist One',
        title: 'Master Colorist',
        phone: '+923009990001',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 20,
        baseSalary: 0,
        isOnline: true,
        services: {
          create: [
            { serviceId: svcWax180Id, commissionPercent: 20 },
            { serviceId: svcHair60Id, commissionPercent: 20 },
            { serviceId: svcBlowout30Id, commissionPercent: 20 },
            { serviceId: svcOverrideId, commissionPercent: 20 },
          ],
        },
      },
    });
    staffE1Id = e1.id;

    const e2 = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchBookingId,
        fullName: 'Bella Artist Two',
        title: 'Senior Stylist',
        phone: '+923009990002',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 20,
        baseSalary: 0,
        isOnline: true,
        services: {
          create: [
            { serviceId: svcWax180Id },
            { serviceId: svcHair60Id },
            { serviceId: svcBlowout30Id },
          ],
        },
      },
    });
    staffE2Id = e2.id;

    const e3 = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchBookingId,
        fullName: 'Chloe Artist Three',
        title: 'Senior Stylist',
        phone: '+923009990003',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 20,
        baseSalary: 0,
        isOnline: true,
        services: {
          create: [
            { serviceId: svcWax180Id },
            { serviceId: svcHair60Id },
            { serviceId: svcBlowout30Id },
          ],
        },
      },
    });
    staffE3Id = e3.id;

    const off = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchBookingId,
        fullName: 'Offline Hidden Staff',
        title: 'Master Colorist',
        phone: '+923009990004',
        earningType: EarningType.SALARY,
        baseSalary: 50000,
        isOnline: false,
        services: {
          create: [{ serviceId: svcWax180Id }, { serviceId: svcHair60Id }],
        },
      },
    });
    staffOfflineId = off.id;

    // Seed 1 staff on branchCalendar
    const sCal = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchCalendarId,
        fullName: 'Cal Solo Stylist',
        title: 'Stylist',
        phone: '+923009990005',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 15,
        isOnline: true,
        services: {
          create: [{ serviceId: svcWax180Id }, { serviceId: svcHair60Id }],
        },
      },
    });
    staffCalId = sCal.id;

    // Seed 1 COMPLETED booking for staffE1 in the past so completedBookingsCount >= 1 on /staff
    await prisma.booking.create({
      data: {
        bookingCode: `CS1-HIST-${runId}`,
        brandId: brandAId,
        branchId: branchBookingId,
        staffId: staffE1Id,
        customerId: cust1Id,
        customerName: 'CS1 Cust One',
        customerPhone: '03001110001',
        source: BookingSource.APP,
        status: BookingStatus.COMPLETED,
        startsAt: new Date(Date.now() - 48 * 3_600_000),
        endsAt: new Date(Date.now() - 47 * 3_600_000),
        totalDurationMin: 60,
        discountAmount: 0,
        totalPrice: 2000,
        earningTypeSnapshot: EarningType.COMMISSION,
        commissionTotal: 400,
        currency: 'PKR',
        paymentStatus: PaymentStatus.PAID,
        paymentMethod: PaymentMethod.CASH,
        paidAt: new Date(Date.now() - 47 * 3_600_000),
        completedAt: new Date(Date.now() - 47 * 3_600_000),
      },
    });

    // Seed Posts for Smart Discover Feed (Salon A: 6 posts, Salon B nearby: 3 posts, Salon C far: 3 posts)
    const createFeedPost = async (
      authorId: string,
      branchId: string,
      caption: string,
      likesCount: number,
    ) => {
      const mediaId = await seedMediaAsset(authorId, MediaPurpose.POST_IMAGE);
      await prisma.post.create({
        data: {
          branchId,
          authorId,
          categoryId: isolatedFeedCatId,
          caption,
          likesCount,
          media: {
            create: [{ mediaId, sortOrder: 0 }],
          },
        },
      });
    };

    // Give Salon A higher likes so without anti-spam cap Salon A would dominate all 6 slots of Page 1
    for (let i = 1; i <= 6; i++) {
      await createFeedPost(ownerId, branchBookingId, `SalonA Post #${i} UniqueTagA${runId}`, 50 + i);
    }
    for (let i = 1; i <= 3; i++) {
      await createFeedPost(ownerFarId, branchBId, `SalonB Nearby Post #${i}`, 20 + i);
    }
    for (let i = 1; i <= 3; i++) {
      await createFeedPost(ownerCId, branchCId, `SalonC Far Post #${i}`, 20 + i);
    }
  });

  afterAll(async () => {
    const userIds = [ownerId, ownerFarId, ownerCId, cust1Id, cust2Id, cust3Id, cust4Id].filter(
      Boolean,
    );
    const brandIds = [brandAId, brandBId, brandCId].filter(Boolean);

    if (brandIds.length > 0) {
      await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.booking.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.post.deleteMany({ where: { categoryId: isolatedFeedCatId } });
      await prisma.promoCode.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.deal.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.service.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.branch.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.brand.deleteMany({ where: { id: { in: brandIds } } });
    }
    if (isolatedFeedCatId) {
      await prisma.serviceCategory.deleteMany({ where: { id: isolatedFeedCatId } });
    }
    if (userIds.length > 0) {
      await prisma.mediaAsset.deleteMany({ where: { ownerId: { in: userIds } } });
      await prisma.otpCode.deleteMany({
        where: {
          email: {
            in: [ownerEmail, ownerFarEmail, ownerCEmail, cust1Email, cust2Email, cust3Email, cust4Email],
          },
        },
      });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await app.close();
  });

  // =========================================================================
  // 1. 3-Hour Contiguous Duration Blocking (Full Body Wax = 180 min)
  // =========================================================================
  describe('1. 3-Hour Contiguous Duration Blocking & Slot Boundaries', () => {
    it('1.1 Salon open 10:00–19:00, 180-min service on 30-min interval -> 16:00 IS available, 16:30 is NOT', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: dateBlock1, serviceIds: svcWax180Id, staffId: staffE1Id, slotIntervalMin: 30 })
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      expect(res.body.totalDurationMin).toBe(180);
      expect(res.body.opensAt).toBe('10:00');
      expect(res.body.closesAt).toBe('19:00');

      const times = res.body.slots.map((s: any) => s.startTime);
      expect(times).toContain('10:00');
      expect(times).toContain('16:00');
      expect(times).not.toContain('16:30');
      expect(times[times.length - 1]).toBe('16:00');

      const slot1600 = res.body.slots.find((s: any) => s.startTime === '16:00');
      expect(slot1600.endTime).toBe('19:00');
      expect(slot1600.durationMin).toBe(180);
    });

    it('1.2 Booking 10:00–13:00 for Staff E1 excludes 10:00..12:30, and 13:00–16:00 IS immediately bookable (back-to-back)', async () => {
      // Book 10:00–13:00 for Staff E1
      const b1 = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          staffId: staffE1Id,
          serviceIds: [svcWax180Id],
          date: dateBlock1,
          startTime: '10:00',
        })
        .expect(201);
      expect(b1.body.totalDurationMin).toBe(180);
      expect(b1.body.staff.id).toBe(staffE1Id);

      // Query slots for Staff E1 (default includeUnavailable=false)
      const slotsRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: dateBlock1, serviceIds: svcWax180Id, staffId: staffE1Id, slotIntervalMin: 30 })
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      const availableTimes = slotsRes.body.slots.map((s: any) => s.startTime);
      for (const blocked of ['10:00', '10:30', '11:00', '11:30', '12:00', '12:30']) {
        expect(availableTimes).not.toContain(blocked);
      }
      expect(availableTimes).toContain('13:00');
      expect(availableTimes).toContain('16:00');

      // Back-to-back boundary: book 13:00–16:00 immediately -> 201
      const b2 = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          staffId: staffE1Id,
          serviceIds: [svcWax180Id],
          date: dateBlock1,
          startTime: '13:00',
        })
        .expect(201);
      expect(b2.body.totalDurationMin).toBe(180);
      expect(b2.body.staff.id).toBe(staffE1Id);
    });

    it('1.3 Pre-overlap boundary, includeUnavailable=true/false, and exact morning/afternoon/evening buckets', async () => {
      // On fresh dateBlock2, book Staff E1 from 13:00–16:00 (180 min)
      await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          staffId: staffE1Id,
          serviceIds: [svcWax180Id],
          date: dateBlock2,
          startTime: '13:00',
        })
        .expect(201);

      // Query 60-min service for Staff E1 with default includeUnavailable=false
      const hiddenRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: dateBlock2, serviceIds: svcHair60Id, staffId: staffE1Id, slotIntervalMin: 30 })
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      const hiddenTimes = hiddenRes.body.slots.map((s: any) => s.startTime);
      expect(hiddenTimes).toContain('12:00'); // 12:00–13:00 fits right before 13:00!
      expect(hiddenTimes).not.toContain('12:30'); // 12:30–13:30 overlaps 13:00!
      expect(hiddenTimes).not.toContain('13:00');
      expect(hiddenTimes).not.toContain('15:30');
      expect(hiddenTimes).toContain('16:00'); // 16:00–17:00 immediately after
      expect(hiddenTimes).toContain('17:00');
      expect(hiddenTimes).toContain('18:00');
      expect(hiddenRes.body.slots.every((s: any) => s.available === true)).toBe(true);

      // Verify grouped buckets: morning (<12:00), afternoon (12:00..16:59), evening (>=17:00)
      const { morning, afternoon, evening } = hiddenRes.body.grouped;
      expect(morning.length).toBeGreaterThan(0);
      expect(afternoon.length).toBeGreaterThan(0);
      expect(evening.length).toBeGreaterThan(0);
      expect(morning.every((s: any) => s.startTime < '12:00')).toBe(true);
      expect(afternoon.every((s: any) => s.startTime >= '12:00' && s.startTime < '17:00')).toBe(true);
      expect(evening.every((s: any) => s.startTime >= '17:00')).toBe(true);
      expect(morning.length + afternoon.length + evening.length).toBe(hiddenRes.body.slots.length);

      // Now query with includeUnavailable=true -> booked/overlapping slots appear with available: false
      const allRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({
          date: dateBlock2,
          serviceIds: svcHair60Id,
          staffId: staffE1Id,
          slotIntervalMin: 30,
          includeUnavailable: 'true',
        })
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      const slot1230 = allRes.body.slots.find((s: any) => s.startTime === '12:30');
      const slot1300 = allRes.body.slots.find((s: any) => s.startTime === '13:00');
      const slot1200 = allRes.body.slots.find((s: any) => s.startTime === '12:00');
      expect(slot1230).toBeDefined();
      expect(slot1230.available).toBe(false);
      expect(slot1230.availableStaffCount).toBe(0);
      expect(slot1300.available).toBe(false);
      expect(slot1200.available).toBe(true);
      expect(slot1200.availableStaffCount).toBe(1);
    });
  });

  // =========================================================================
  // 2. Multi-Employee Capacity Pool + Any Staff + Fair Load + Concurrency
  // =========================================================================
  describe('2. Multi-Employee Capacity Pool, Any Staff, Fair Least-Loaded & Concurrency', () => {
    it('2.1 3-staff pool drains 3 -> 2 -> 1 -> 0 -> 409 SLOT_ALREADY_BOOKED on 4th request', async () => {
      // Initial check at 10:00 -> availableStaffCount = 3
      const s0 = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: datePool, serviceIds: svcHair60Id, slotIntervalMin: 30 })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const slot0 = s0.body.slots.find((s: any) => s.startTime === '10:00');
      expect(slot0.availableStaffCount).toBe(3);

      // Client 1 books 10:00 (Any Staff)
      const b1 = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ branchId: branchBookingId, serviceIds: [svcHair60Id], date: datePool, startTime: '10:00' })
        .expect(201);

      const s1 = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: datePool, serviceIds: svcHair60Id, slotIntervalMin: 30 })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(s1.body.slots.find((s: any) => s.startTime === '10:00').availableStaffCount).toBe(2);

      // Client 2 books 10:00 (Any Staff)
      const b2 = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ branchId: branchBookingId, serviceIds: [svcHair60Id], date: datePool, startTime: '10:00' })
        .expect(201);
      expect(b2.body.staff.id).not.toBe(b1.body.staff.id);

      const s2 = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: datePool, serviceIds: svcHair60Id, slotIntervalMin: 30 })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(s2.body.slots.find((s: any) => s.startTime === '10:00').availableStaffCount).toBe(1);

      // Client 3 books 10:00 (Any Staff)
      const b3 = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust3Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ branchId: branchBookingId, serviceIds: [svcHair60Id], date: datePool, startTime: '10:00' })
        .expect(201);
      expect(new Set([b1.body.staff.id, b2.body.staff.id, b3.body.staff.id]).size).toBe(3);

      // 10:00 is NOW hidden from default /slots
      const s3 = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: datePool, serviceIds: svcHair60Id, slotIntervalMin: 30 })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(s3.body.slots.find((s: any) => s.startTime === '10:00')).toBeUndefined();

      // Client 4 tries 10:00 (Any Staff) -> strictly 409 SLOT_ALREADY_BOOKED
      const b4 = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust4Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ branchId: branchBookingId, serviceIds: [svcHair60Id], date: datePool, startTime: '10:00' })
        .expect(409);
      expect(b4.body.code).toBe('SLOT_ALREADY_BOOKED');
    });

    it('2.2 Parallel Concurrency Stress (Promise.all): 5 simultaneous Any Staff bookings at 14:00 -> strictly 3 x 201 (3 distinct staff) & 2 x 409', async () => {
      const tokens = [cust1Token, cust2Token, cust3Token, cust4Token, cust1Token];
      const results = await Promise.all(
        tokens.map((tok) =>
          request(app.getHttpServer())
            .post('/api/v1/bookings')
            .set('Authorization', `Bearer ${tok}`)
            .set('X-Forwarded-For', nextIp())
            .send({
              branchId: branchBookingId,
              serviceIds: [svcHair60Id],
              date: datePool,
              startTime: '14:00',
            }),
        ),
      );

      const created = results.filter((r) => r.status === 201);
      const conflicts = results.filter((r) => r.status === 409);

      expect(created).toHaveLength(3);
      expect(conflicts).toHaveLength(2);
      expect(conflicts.every((r) => r.body.code === 'SLOT_ALREADY_BOOKED')).toBe(true);

      const assignedStaffIds = created.map((r) => r.body.staff.id);
      expect(new Set(assignedStaffIds).size).toBe(3);
    });

    it('2.3 Fair Least-Loaded Distribution & Specific Staff vs Pool isolation', async () => {
      // Load Staff E1 with 2 bookings on dateFairLoad (10:00 and 11:00); E2 & E3 have 0
      for (const startTime of ['10:00', '11:00']) {
        await request(app.getHttpServer())
          .post('/api/v1/bookings')
          .set('Authorization', `Bearer ${cust1Token}`)
          .set('X-Forwarded-For', nextIp())
          .send({
            branchId: branchBookingId,
            staffId: staffE1Id,
            serviceIds: [svcHair60Id],
            date: dateFairLoad,
            startTime,
          })
          .expect(201);
      }

      // Any Staff booking at 15:00 MUST assign E2 or E3 (NOT E1 who already has 2 bookings)
      const fairRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          serviceIds: [svcHair60Id],
          date: dateFairLoad,
          startTime: '15:00',
        })
        .expect(201);
      expect(fairRes.body.staff.id).not.toBe(staffE1Id);
      expect([staffE2Id, staffE3Id]).toContain(fairRes.body.staff.id);

      // Specific Staff vs Pool: book E1 at 16:00 -> hides 16:00 for staffId=E1, still visible for E2 & Any Staff
      await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust3Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          staffId: staffE1Id,
          serviceIds: [svcHair60Id],
          date: dateFairLoad,
          startTime: '16:00',
        })
        .expect(201);

      const e1Slots = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: dateFairLoad, serviceIds: svcHair60Id, staffId: staffE1Id })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(e1Slots.body.slots.find((s: any) => s.startTime === '16:00')).toBeUndefined();

      const e2Slots = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: dateFairLoad, serviceIds: svcHair60Id, staffId: staffE2Id })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(e2Slots.body.slots.find((s: any) => s.startTime === '16:00')).toBeDefined();

      const anySlots = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({ date: dateFairLoad, serviceIds: svcHair60Id })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const any1600 = anySlots.body.slots.find((s: any) => s.startTime === '16:00');
      expect(any1600).toBeDefined();
      expect(any1600.availableStaffCount).toBe(2);
    });
  });

  // =========================================================================
  // 3. Deal + Extra Services Combo Booking & Validation
  // =========================================================================
  describe('3. Deal + Extra Services Combo Booking (/slots, POST /bookings, Walk-In)', () => {
    it('3.1 /slots with dealId + serviceIds computes combined duration = deal(30) + hair(60) + override(45) = 135 min', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/slots`)
        .query({
          date: dateCombo,
          dealId: dealComboId,
          serviceIds: `${svcHair60Id},${svcOverrideId}`,
          slotIntervalMin: 30,
        })
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      expect(res.body.totalDurationMin).toBe(135);
      expect(res.body.slots.length).toBeGreaterThan(0);
      // Only Staff E1 covers svcOverrideId -> availableStaffCount should be 1
      expect(res.body.slots[0].availableStaffCount).toBe(1);
      expect(res.body.slots[0].availableStaffIds).toEqual([staffE1Id]);
    });

    it('3.2 POST /bookings with BOTH dealId + serviceIds + promoCode computes exact duration, discount & proportional commission', async () => {
      // Deal (800 PKR, 30 min) + Hair60 (2000 PKR, 60 min) = subtotal 2800 PKR, duration 90 min
      // 10% promo => discount 280 PKR, totalPrice 2520 PKR
      // Staff E1 has 20% commission on all items => proportional commissionTotal = 20% of 2520 = 504 PKR
      const res = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          staffId: staffE1Id,
          dealId: dealComboId,
          serviceIds: [svcHair60Id],
          promoCode,
          date: dateCombo,
          startTime: '10:00',
        })
        .expect(201);

      expect(res.body.totalDurationMin).toBe(90);
      expect(res.body.discountAmount).toBe(280);
      expect(res.body.totalPrice).toBe(2520);
      expect(res.body.items).toHaveLength(2);
      const sumUnitPrices = res.body.items.reduce((acc: number, i: any) => acc + i.unitPrice, 0);
      expect(sumUnitPrices).toBe(2800);
      expect(res.body.items.some((i: any) => i.dealId === dealComboId)).toBe(true);
      expect(res.body.items.some((i: any) => i.serviceId === svcHair60Id)).toBe(true);

      // Verify proportional commissionTotal in DB (504 PKR)
      const dbBooking = await prisma.booking.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(dbBooking.commissionTotal).toBe(504);
    });

    it('3.3 POST /owner/bookings/walk-in with BOTH dealId + serviceIds succeeds (201)', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          staffId: staffE2Id,
          customerName: 'Walkin Combo Guest',
          customerPhone: '03005556677',
          dealId: dealComboId,
          serviceIds: [svcHair60Id],
          date: dateCombo,
          startTime: '10:00',
        })
        .expect(201);

      expect(res.body.totalDurationMin).toBe(90);
      expect(res.body.totalPrice).toBe(2800);
      expect(res.body.items).toHaveLength(2);
    });

    it('3.4 Passing NEITHER dealId nor serviceIds returns 400 BOOKING_ITEMS_REQUIRED', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          date: dateCombo,
          startTime: '14:00',
        })
        .expect(400);

      expect(res.body.code).toBe('BOOKING_ITEMS_REQUIRED');
    });
  });

  // =========================================================================
  // 4. Branch autoConfirmBookings Toggle
  // =========================================================================
  describe('4. Branch autoConfirmBookings Toggle & Dual Notifications', () => {
    it('4.1 Default autoConfirmBookings=false creates PENDING; enabling creates CONFIRMED + acceptedAt + dual notifications', async () => {
      // Default false -> PENDING
      const bPending = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          staffId: staffE3Id,
          serviceIds: [svcBlowout30Id],
          date: dateCombo,
          startTime: '12:00',
        })
        .expect(201);
      expect(bPending.body.status).toBe(BookingStatus.PENDING);
      expect(bPending.body.acceptedAt).toBeNull();

      // Owner toggles autoConfirmBookings = true
      const patchRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchBookingId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({ autoConfirmBookings: true })
        .expect(200);
      expect(patchRes.body.autoConfirmBookings).toBe(true);

      // Next customer booking -> directly CONFIRMED with acceptedAt set!
      const bConfirmed = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust3Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchBookingId,
          staffId: staffE3Id,
          serviceIds: [svcBlowout30Id],
          date: dateCombo,
          startTime: '13:00',
        })
        .expect(201);
      expect(bConfirmed.body.status).toBe(BookingStatus.CONFIRMED);
      expect(bConfirmed.body.acceptedAt).toBeTruthy();

      // Verify notifications: BOOKING_CONFIRMED for customer + BOOKING_REQUESTED for owner
      const custNotifs = await prisma.notification.findMany({
        where: { userId: cust3Id, type: NotificationType.BOOKING_CONFIRMED },
      });
      expect(custNotifs.some((n: any) => (n.data as any)?.bookingId === bConfirmed.body.id)).toBe(true);

      const ownerNotifs = await prisma.notification.findMany({
        where: { userId: ownerId, type: NotificationType.BOOKING_REQUESTED },
      });
      expect(ownerNotifs.some((n: any) => (n.data as any)?.bookingId === bConfirmed.body.id)).toBe(true);
    });
  });

  // =========================================================================
  // 5. Month Availability Calendar (Single-Pass, Zero N+1, <300ms)
  // =========================================================================
  describe('5. Month Availability Calendar (GET /salons/:branchId/availability-calendar)', () => {
    it('5.1 Returns PAST, CLOSED, HOLIDAY (with closedReason), FULLY_BOOKED, and AVAILABLE days in < 300ms', async () => {
      // Add full-day holiday on calHolidayDate
      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchCalendarId}/holidays`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          date: calHolidayDate,
          isFullDay: true,
          reason: 'Eid Public Holiday',
        })
        .expect(201);

      // Fully book calFullyBookedDate (branchCalendar is open 10:00–13:00; booking 180-min Wax at 10:00 consumes entire day!)
      await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchCalendarId,
          staffId: staffCalId,
          serviceIds: [svcWax180Id],
          date: calFullyBookedDate,
          startTime: '10:00',
        })
        .expect(201);

      // 1) Check pastMonth -> every day is PAST
      const pastRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchCalendarId}/availability-calendar`)
        .query({ month: pastMonth, serviceIds: svcHair60Id, staffId: staffCalId })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(pastRes.body.days.length).toBeGreaterThanOrEqual(28);
      expect(pastRes.body.days.every((d: any) => d.status === 'PAST' && d.availableSlotsCount === 0)).toBe(true);

      // 2) Check calendarMonth -> verify CLOSED, HOLIDAY, FULLY_BOOKED, AVAILABLE + latency < 300ms
      const t0 = Date.now();
      const calRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchCalendarId}/availability-calendar`)
        .query({
          month: calendarMonth,
          serviceIds: svcHair60Id,
          staffId: staffCalId,
          slotIntervalMin: 30,
        })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const latencyMs = Date.now() - t0;
      expect(latencyMs).toBeLessThan(300);

      expect(calRes.body.branchId).toBe(branchCalendarId);
      expect(calRes.body.month).toBe(calendarMonth);
      expect(calRes.body.durationMin).toBe(60);

      const holidayEntry = calRes.body.days.find((d: any) => d.date === calHolidayDate);
      expect(holidayEntry.status).toBe('HOLIDAY');
      expect(holidayEntry.availableSlotsCount).toBe(0);
      expect(holidayEntry.closedReason).toBe('Eid Public Holiday');

      const fullyBookedEntry = calRes.body.days.find((d: any) => d.date === calFullyBookedDate);
      expect(fullyBookedEntry.status).toBe('FULLY_BOOKED');
      expect(fullyBookedEntry.availableSlotsCount).toBe(0);

      const availableEntry = calRes.body.days.find((d: any) => d.date === calAvailableDate);
      expect(availableEntry.status).toBe('AVAILABLE');
      // Open 10:00–13:00, 60-min service on 30-min interval => 10:00, 10:30, 11:00, 11:30, 12:00 = 5 slots
      expect(availableEntry.availableSlotsCount).toBe(5);

      const closedDays = calRes.body.days.filter(
        (d: any) => getWeekdayForDateString(d.date) === calClosedWeekday,
      );
      expect(closedDays.length).toBeGreaterThanOrEqual(4);
      expect(closedDays.every((d: any) => d.status === 'CLOSED' && d.availableSlotsCount === 0)).toBe(true);
    });
  });

  // =========================================================================
  // 6. Smart Discover Feed (GET /posts)
  // =========================================================================
  describe('6. Smart Discover Feed (Proximity, Anti-Spam Diversity Cap & Bypass)', () => {
    it('6.1 Unpaired lat without lng returns 400; tab=discover ranks nearby before distant with distanceKm', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/posts')
        .query({ tab: 'discover', lat: 24.8607 })
        .set('X-Forwarded-For', nextIp())
        .expect(400);

      const res = await request(app.getHttpServer())
        .get('/api/v1/posts')
        .query({
          tab: 'discover',
          categoryId: isolatedFeedCatId,
          lat: 24.8607,
          lng: 67.0011,
          radiusKm: 25,
          limit: 12,
        })
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      expect(res.body.data).toHaveLength(12);
      // Every returned post has numeric distanceKm
      expect(res.body.data.every((p: any) => typeof p.branch.distanceKm === 'number')).toBe(true);

      // Nearby posts (branchBooking & branchB, < 5km) rank ahead of distant posts (branchC, > 900km)
      const firstNearbyIdx = res.body.data.findIndex((p: any) => p.branch.id === branchBId);
      const firstFarIdx = res.body.data.findIndex((p: any) => p.branch.id === branchCId);
      expect(firstNearbyIdx).toBeGreaterThanOrEqual(0);
      expect(firstFarIdx).toBeGreaterThan(firstNearbyIdx);
    });

    it('6.2 Per-Salon Anti-Spam Diversity Cap: Page 1 (limit=6) has <= 2 posts from Salon A and ZERO consecutive same-branch posts', async () => {
      const page1 = await request(app.getHttpServer())
        .get('/api/v1/posts')
        .query({
          tab: 'discover',
          categoryId: isolatedFeedCatId,
          lat: 24.8607,
          lng: 67.0011,
          limit: 6,
          page: 1,
        })
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      const items = page1.body.data;
      expect(items).toHaveLength(6);

      const salonACount = items.filter((p: any) => p.branch.id === branchBookingId).length;
      expect(salonACount).toBeLessThanOrEqual(2);

      for (let i = 1; i < items.length; i++) {
        expect(items[i].branch.id).not.toBe(items[i - 1].branch.id);
      }
    });

    it('6.3 Searching by specific branch/tag or ?branchId= bypasses diversity cap and returns all 6 Salon A posts', async () => {
      const byBranch = await request(app.getHttpServer())
        .get('/api/v1/posts')
        .query({
          tab: 'discover',
          branchId: branchBookingId,
          categoryId: isolatedFeedCatId,
          limit: 10,
        })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(byBranch.body.data).toHaveLength(6);
      expect(byBranch.body.data.every((p: any) => p.branch.id === branchBookingId)).toBe(true);

      const bySearch = await request(app.getHttpServer())
        .get('/api/v1/posts')
        .query({
          tab: 'discover',
          search: `UniqueTagA${runId}`,
          limit: 10,
        })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(bySearch.body.data).toHaveLength(6);
    });
  });

  // =========================================================================
  // 7. Unified Salon Catalog (GET /salons/:branchId/catalog)
  // =========================================================================
  describe('7. Unified Salon Catalog (GET /salons/:branchId/catalog)', () => {
    it('7.1 Returns unified services & deals, exact categoryCounts, overrides, stylistPreview, and excludes disabled/expired items', async () => {
      const allRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/catalog`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      // 4 active enabled services (Wax180, Hair60, Blowout30, Override) + 1 active deal (Glow Express) = 5 items
      expect(allRes.body.totalItems).toBe(5);
      expect(allRes.body.servicesCount).toBe(4);
      expect(allRes.body.dealsCount).toBe(1);

      const ids = allRes.body.items.map((i: any) => i.id);
      expect(ids).not.toContain(svcDisabledId);
      expect(ids).not.toContain(dealExpiredId);
      expect(ids).toContain(dealComboId);

      // Verify branch override reflected on svcOverrideId (priceOverride=2400, discount=10% => 2160, duration=45)
      const overrideItem = allRes.body.items.find((i: any) => i.id === svcOverrideId);
      expect(overrideItem.itemType).toBe('SERVICE');
      expect(overrideItem.originalPrice).toBe(2400);
      expect(overrideItem.discountPercent).toBe(10);
      expect(overrideItem.price).toBe(2160);
      expect(overrideItem.durationMin).toBe(45);
      expect(overrideItem.stylistPreview).toBeTruthy();
      expect(overrideItem.stylistPreview.id).toBe(staffE1Id);

      // Verify categoryCounts starts with All = 5
      expect(allRes.body.categoryCounts[0]).toEqual({ id: null, name: 'All', count: 5 });

      // type=services
      const svcOnly = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/catalog`)
        .query({ type: 'services' })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(svcOnly.body.items.every((i: any) => i.itemType === 'SERVICE')).toBe(true);
      expect(svcOnly.body.servicesCount).toBe(4);
      expect(svcOnly.body.dealsCount).toBe(0);

      // type=deals
      const dealsOnly = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/catalog`)
        .query({ type: 'deals' })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(dealsOnly.body.items.every((i: any) => i.itemType === 'DEAL')).toBe(true);
      expect(dealsOnly.body.dealsCount).toBe(1);

      // categoryId filter + search filter
      const byCat = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/catalog`)
        .query({ categoryId: catSecondaryId })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(byCat.body.items.some((i: any) => i.id === svcOverrideId)).toBe(true);

      const bySearch = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/catalog`)
        .query({ search: 'Keratin Gloss' })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(bySearch.body.items).toHaveLength(1);
      expect(bySearch.body.items[0].id).toBe(svcOverrideId);
    });
  });

  // =========================================================================
  // 8. Our Artists & Multi-Service Staff Picker (GET /salons/:branchId/staff)
  // =========================================================================
  describe('8. Our Artists & Multi-Service Staff Picker (GET /salons/:branchId/staff)', () => {
    it('8.1 Populates availableRoles, filters by roleTitle (case-insensitive), multi-service serviceIds, validates dealId, exposes stats, leaks ZERO PII/salary', async () => {
      const baseRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/staff`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      expect(baseRes.body.total).toBe(3); // Offline staff excluded
      expect(baseRes.body.availableRoles).toEqual(['Master Colorist', 'Senior Stylist']);
      expect(baseRes.body.data.map((s: any) => s.id)).not.toContain(staffOfflineId);

      const ayesha = baseRes.body.data.find((s: any) => s.id === staffE1Id);
      expect(ayesha.completedBookingsCount).toBeGreaterThanOrEqual(1);
      expect(ayesha.ratingAvg).toBe(4.8);

      // Security: ZERO salary / commission / phone / email leak
      for (const artist of baseRes.body.data) {
        expect(artist).not.toHaveProperty('baseSalary');
        expect(artist).not.toHaveProperty('commissionPercent');
        expect(artist).not.toHaveProperty('compensationType');
        expect(artist).not.toHaveProperty('phone');
        expect(artist).not.toHaveProperty('email');
      }

      // Case-insensitive roleTitle filter
      const roleRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/staff`)
        .query({ roleTitle: 'master colorist' })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(roleRes.body.data).toHaveLength(1);
      expect(roleRes.body.data[0].id).toBe(staffE1Id);

      // Multi-service filter: Wax180 + Override -> strictly Staff E1 covers BOTH!
      const multiRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/staff`)
        .query({ serviceIds: `${svcWax180Id},${svcOverrideId}` })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(multiRes.body.data).toHaveLength(1);
      expect(multiRes.body.data[0].id).toBe(staffE1Id);

      // Valid dealId succeeds; expired dealId fails 400 INVALID_DEAL
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/staff`)
        .query({ dealId: dealComboId })
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      const badDeal = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}/staff`)
        .query({ dealId: dealExpiredId })
        .set('X-Forwarded-For', nextIp())
        .expect(400);
      expect(badDeal.body.code).toBe('INVALID_DEAL');
    });
  });

  // =========================================================================
  // 9. Featured & Nearby Salons (Admin Toggle + Explore + Profile)
  // =========================================================================
  describe('9. Featured & Nearby Salons (PATCH /admin/branches/:branchId/featured, /salons/explore, /salons/:branchId)', () => {
    it('9.1 Enforces Admin RBAC (403 non-admin), marks/unmarks featured, filters featuredOnly=true, sorts featured first, exposes isFeatured & autoConfirmBookings', async () => {
      // Non-admin RBAC checks
      await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchFeaturedTargetId}/featured`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({ isFeatured: true })
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchFeaturedTargetId}/featured`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ isFeatured: true })
        .expect(403);

      // Admin marks branchFeaturedTargetId as Featured
      const markRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchFeaturedTargetId}/featured`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({ isFeatured: true })
        .expect(200);
      expect(markRes.body.branchId).toBe(branchFeaturedTargetId);
      expect(markRes.body.isFeatured).toBe(true);

      // featuredOnly=true scoped to our brand search returns ONLY branchFeaturedTargetId
      const featuredOnlyRes = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({ search: `CS1 Luxe Studio ${runId}`, featuredOnly: 'true' })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(featuredOnlyRes.body.data).toHaveLength(1);
      expect(featuredOnlyRes.body.data[0].id).toBe(branchFeaturedTargetId);
      expect(featuredOnlyRes.body.data[0].isFeatured).toBe(true);
      expect(featuredOnlyRes.body.data[0].autoConfirmBookings).toBe(false);

      // sort=featured ranks branchFeaturedTargetId (rating 3.5, featured=true) BEFORE branchBookingId (rating 4.8, featured=false)
      const sortedRes = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({ search: `CS1 Luxe Studio ${runId}`, sort: 'featured' })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(sortedRes.body.data[0].id).toBe(branchFeaturedTargetId);
      expect(sortedRes.body.data[0].isFeatured).toBe(true);
      const bookingCard = sortedRes.body.data.find((b: any) => b.id === branchBookingId);
      expect(bookingCard.isFeatured).toBe(false);
      expect(bookingCard.autoConfirmBookings).toBe(true);

      // Full profile exposes isFeatured & autoConfirmBookings
      const profileRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchBookingId}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(profileRes.body.branch.isFeatured).toBe(false);
      expect(profileRes.body.branch.autoConfirmBookings).toBe(true);

      const featProfileRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchFeaturedTargetId}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(featProfileRes.body.branch.isFeatured).toBe(true);
      expect(featProfileRes.body.branch.autoConfirmBookings).toBe(false);

      // Admin unmarks Featured
      const unmarkRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchFeaturedTargetId}/featured`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({ isFeatured: false })
        .expect(200);
      expect(unmarkRes.body.isFeatured).toBe(false);
    });
  });
});
