import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BookingSource,
  BookingStatus,
  BranchStatus,
  EarningType,
  ExpenseCategory,
  MediaPurpose,
  NotificationType,
  PaymentMethod,
  PaymentStatus,
  PromoDiscountType,
  SalonType,
  TimeOffType,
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
  localDateTimeToUtc,
} from '../src/common/utils/time.util';
import { BookingRemindersService } from '../src/modules/bookings/booking-reminders.service';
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

describe('Sprint 4 (Phase 1 + Phase 2) + Settings & Legal — Exhaustive E2E QA, Concurrency, Accounting & Security Audit', () => {
  jest.setTimeout(120000);

  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  let remindersService: BookingRemindersService;

  const runId = Date.now();
  const otpSecret =
    process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

  const ownerAEmail = `s4_ownera_${runId}@example.com`;
  const ownerBEmail = `s4_ownerb_${runId}@example.com`;
  const ownerDelEmail = `s4_ownerdel_${runId}@example.com`;
  const cust1Email = `s4_cust1_${runId}@example.com`;
  const cust2Email = `s4_cust2_${runId}@example.com`;
  const cust3Email = `s4_cust3_${runId}@example.com`;

  let adminToken = '';
  let ownerAToken = '';
  let ownerAId = '';
  let ownerBToken = '';
  let ownerBId = '';
  let ownerDelToken = '';
  let ownerDelId = '';
  let cust1Token = '';
  let cust1Id = '';
  let cust2Token = '';
  let cust2Id = '';
  let cust3Token = '';
  let cust3Id = '';

  let karachiCityId = '';
  let rootCatId = '';

  // Brand A (2 APPROVED branches in Asia/Karachi, PKR)
  let brandAId = '';
  let branchA1Id = ''; // Primary operations/holidays/lifecycle/promos/CRM branch
  let branchA2Id = ''; // Dedicated expenses/daily-summary/payroll/multi-branch scope branch

  // Brand B (Cross-tenant IDOR target + blocklist brand isolation verification)
  let brandBId = '';
  let branchB1Id = '';
  let svcB1Id = '';
  let staffB1Id = '';

  // Brand A Services
  let svcHaircutId = ''; // 2000 PKR, 60 min
  let svcBlowoutId = ''; // 1500 PKR, 30 min
  let svcColorId = ''; // 4000 PKR, 60 min

  // Brand A Staff
  let staffA1CommId = ''; // branchA1: COMMISSION 30% on haircut, 20% default
  let staffA1HybridId = ''; // branchA1: HYBRID 20000 base, 10% default
  let staffA1SalaryId = ''; // branchA1: SALARY 40000 base
  let staffA1TempId = ''; // branchA1: COMMISSION 15% — used to verify reassign unblocks DELETE /owner/staff/:id
  let staffA2CommId = ''; // branchA2: COMMISSION 20% default
  let staffA2FormulaId = ''; // branchA2: HYBRID 15000 base, fullName '=SUM(1,1)' (CSV formula injection test)

  // Dynamic branch-local dates in Asia/Karachi
  let todayKarachi = '';
  let futureDay1 = ''; // +1
  let futureDay2 = ''; // +2
  let futureDay3 = ''; // +3 (holidays)
  let futureDay4 = ''; // +4 (partial holiday)
  let futureDay5 = ''; // +5 (time-off & reschedule)
  let futureDay6 = ''; // +6 (promo concurrency race)
  let futureDay7 = ''; // +7 (CRM blocklist & lifecycle)

  // Saved original privacy policy for guaranteed restoration
  let originalPrivacyDoc: {
    title: string;
    version: string;
    content: string;
    effectiveDate: string;
  } | null = null;

  let ipCounter = 1;
  const nextIp = () => {
    ipCounter += 1;
    const third = Math.floor(ipCounter / 250) % 250;
    const fourth = (ipCounter % 250) + 1;
    return `10.66.${third}.${fourth}`;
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

    const code = '246813';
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
          dateOfBirth: '1995-05-10',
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

  const seedMediaAsset = async (ownerId: string, purpose: MediaPurpose) => {
    const asset = await prisma.mediaAsset.create({
      data: {
        ownerId,
        purpose,
        key: `${purpose.toLowerCase()}/${ownerId}/s4-${randomUUID()}.webp`,
        mimeType: 'image/webp',
        width: 800,
        height: 600,
        sizeBytes: 42_000,
        confirmedAt: new Date(),
      },
    });
    return asset.id;
  };

  const createApprovedBranchDirect = async (input: {
    brandId: string;
    name: string;
    cityId: string;
    timezone?: string;
    currency?: string;
  }) => {
    const branch = await prisma.branch.create({
      data: {
        brandId: input.brandId,
        name: input.name,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        type: SalonType.LADIES,
        cityId: input.cityId,
        addressLine: 'Block 4, Clifton',
        phone: '+923001112233',
        timezone: input.timezone ?? 'Asia/Karachi',
        currency: input.currency ?? 'PKR',
        hours: {
          create: ALL_WEEKDAYS.map((day) => ({
            day,
            opensAtMin: 9 * 60, // 09:00
            closesAtMin: 21 * 60, // 21:00
          })),
        },
      },
    });
    return branch.id;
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
    remindersService = app.get<BookingRemindersService>(BookingRemindersService);

    const now = new Date();
    todayKarachi = getLocalDateString(now, 'Asia/Karachi');
    futureDay1 = addDaysToDateString(todayKarachi, 1);
    futureDay2 = addDaysToDateString(todayKarachi, 2);
    futureDay3 = addDaysToDateString(todayKarachi, 3);
    futureDay4 = addDaysToDateString(todayKarachi, 4);
    futureDay5 = addDaysToDateString(todayKarachi, 5);
    futureDay6 = addDaysToDateString(todayKarachi, 6);
    futureDay7 = addDaysToDateString(todayKarachi, 7);

    // Cities & Categories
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
    rootCatId = catsRes.body.data[0].id;

    // Login as seeded Admin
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

    // Register actors with unique phones
    const oa = await registerAndVerify(ownerAEmail, 'Sarah Owner Alpha', 'OWNER', 'OwnerPass123!');
    ownerAToken = oa.token;
    ownerAId = oa.userId;

    const ob = await registerAndVerify(ownerBEmail, 'Bilal Owner Beta', 'OWNER', 'OwnerPass123!');
    ownerBToken = ob.token;
    ownerBId = ob.userId;

    const od = await registerAndVerify(ownerDelEmail, 'Danish Owner Delete', 'OWNER', 'OwnerPass123!');
    ownerDelToken = od.token;
    ownerDelId = od.userId;

    const c1 = await registerAndVerify(
      cust1Email,
      'Aiman Customer One',
      'CUSTOMER',
      'CustPass123!',
      `0301${String(runId).slice(-7)}`,
    );
    cust1Token = c1.token;
    cust1Id = c1.userId;

    const c2 = await registerAndVerify(
      cust2Email,
      'Bilquis Customer Two',
      'CUSTOMER',
      'CustPass123!',
      `0302${String(runId).slice(-7)}`,
    );
    cust2Token = c2.token;
    cust2Id = c2.userId;

    const c3 = await registerAndVerify(
      cust3Email,
      'Mehwish Customer Three',
      'CUSTOMER',
      'CustPass123!',
      `0303${String(runId).slice(-7)}`,
    );
    cust3Token = c3.token;
    cust3Id = c3.userId;

    // Seed Brand A + 2 Approved Branches
    const brandALogoId = await seedMediaAsset(ownerAId, MediaPurpose.BRAND_LOGO);
    const brandA = await prisma.brand.create({
      data: {
        ownerId: ownerAId,
        name: `Sprint4 Studio ${runId}`,
        logoId: brandALogoId,
        isTrusted: true,
        currency: 'PKR',
      },
    });
    brandAId = brandA.id;
    branchA1Id = await createApprovedBranchDirect({
      brandId: brandAId,
      name: 'Clifton Flagship',
      cityId: karachiCityId,
    });
    branchA2Id = await createApprovedBranchDirect({
      brandId: brandAId,
      name: 'DHA Phase 6',
      cityId: karachiCityId,
    });

    // Seed Brand B + 1 Approved Branch
    const brandB = await prisma.brand.create({
      data: {
        ownerId: ownerBId,
        name: `Sprint4 Rival ${runId}`,
        isTrusted: true,
        currency: 'PKR',
      },
    });
    brandBId = brandB.id;
    branchB1Id = await createApprovedBranchDirect({
      brandId: brandBId,
      name: 'Rival Gulshan',
      cityId: karachiCityId,
    });

    // Create Brand A Services
    const sHair = await request(app.getHttpServer())
      .post('/api/v1/owner/services')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        categoryId: rootCatId,
        name: 'Signature Haircut',
        price: 2000,
        durationMin: 60,
      })
      .expect(201);
    svcHaircutId = sHair.body.id;

    const sBlow = await request(app.getHttpServer())
      .post('/api/v1/owner/services')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        categoryId: rootCatId,
        name: 'Luxury Blowout',
        price: 1500,
        durationMin: 30,
      })
      .expect(201);
    svcBlowoutId = sBlow.body.id;

    const sColor = await request(app.getHttpServer())
      .post('/api/v1/owner/services')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        categoryId: rootCatId,
        name: 'Balayage Color',
        price: 4000,
        durationMin: 60,
      })
      .expect(201);
    svcColorId = sColor.body.id;

    // Create Brand B Service & Staff
    const sB1 = await request(app.getHttpServer())
      .post('/api/v1/owner/services')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({
        categoryId: rootCatId,
        name: 'Rival Haircut',
        price: 1800,
        durationMin: 45,
      })
      .expect(201);
    svcB1Id = sB1.body.id;

    const stB1 = await request(app.getHttpServer())
      .post('/api/v1/owner/staff')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({
        branchId: branchB1Id,
        fullName: 'Rival Stylist',
        title: 'Senior Stylist',
        phone: '+923001110001',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 20,
        services: [{ serviceId: svcB1Id, commissionPercent: 20 }],
      })
      .expect(201);
    staffB1Id = stB1.body.id;

    // Create Brand A Staff on branchA1
    const stA1Comm = await request(app.getHttpServer())
      .post('/api/v1/owner/staff')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        branchId: branchA1Id,
        fullName: 'Nadia Comm Stylist',
        title: 'Master Stylist',
        phone: '+923001110002',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 20,
        services: [
          { serviceId: svcHaircutId, commissionPercent: 30 },
          { serviceId: svcBlowoutId, commissionPercent: 20 },
          { serviceId: svcColorId, commissionPercent: 25 },
        ],
      })
      .expect(201);
    staffA1CommId = stA1Comm.body.id;

    const stA1Hybrid = await request(app.getHttpServer())
      .post('/api/v1/owner/staff')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        branchId: branchA1Id,
        fullName: 'Saba Hybrid Stylist',
        title: 'Color Specialist',
        phone: '+923001110003',
        earningType: EarningType.HYBRID,
        baseSalary: 20000,
        defaultCommissionPercent: 10,
        services: [
          { serviceId: svcHaircutId, commissionPercent: 15 },
          { serviceId: svcBlowoutId, commissionPercent: 10 },
          { serviceId: svcColorId, commissionPercent: 10 },
        ],
      })
      .expect(201);
    staffA1HybridId = stA1Hybrid.body.id;

    const stA1Salary = await request(app.getHttpServer())
      .post('/api/v1/owner/staff')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        branchId: branchA1Id,
        fullName: 'Kiran Salary Stylist',
        title: 'Junior Stylist',
        phone: '+923001110004',
        earningType: EarningType.SALARY,
        baseSalary: 40000,
        services: [
          { serviceId: svcHaircutId, commissionPercent: 0 },
          { serviceId: svcBlowoutId, commissionPercent: 0 },
        ],
      })
      .expect(201);
    staffA1SalaryId = stA1Salary.body.id;

    const stA1Temp = await request(app.getHttpServer())
      .post('/api/v1/owner/staff')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        branchId: branchA1Id,
        fullName: 'Temp Leave Stylist',
        title: 'Guest Stylist',
        phone: '+923001110005',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 15,
        services: [
          { serviceId: svcHaircutId, commissionPercent: 15 },
          { serviceId: svcBlowoutId, commissionPercent: 15 },
        ],
      })
      .expect(201);
    staffA1TempId = stA1Temp.body.id;

    // Create Brand A Staff on branchA2 (clean branch for expenses, daily-summary, analytics & CSV security)
    const stA2Comm = await request(app.getHttpServer())
      .post('/api/v1/owner/staff')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        branchId: branchA2Id,
        fullName: 'Farah DHA Stylist',
        title: 'Senior Stylist',
        phone: '+923001110006',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 20,
        services: [
          { serviceId: svcHaircutId, commissionPercent: 20 },
          { serviceId: svcBlowoutId, commissionPercent: 20 },
          { serviceId: svcColorId, commissionPercent: 20 },
        ],
      })
      .expect(201);
    staffA2CommId = stA2Comm.body.id;

    // CSV formula-injection staff member
    const stA2Formula = await request(app.getHttpServer())
      .post('/api/v1/owner/staff')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        branchId: branchA2Id,
        fullName: '=SUM(1,1)',
        title: '+HYPERLINK("http://evil")',
        phone: '+923001110007',
        earningType: EarningType.HYBRID,
        baseSalary: 15000,
        defaultCommissionPercent: 10,
        services: [{ serviceId: svcBlowoutId, commissionPercent: 10 }],
      })
      .expect(201);
    staffA2FormulaId = stA2Formula.body.id;
  });

  afterAll(async () => {
    try {
      // Restore Privacy Policy if modified during tests
      if (originalPrivacyDoc) {
        await prisma.legalDocument.updateMany({
          where: { slug: 'privacy-policy' },
          data: {
            title: originalPrivacyDoc.title,
            version: originalPrivacyDoc.version,
            content: originalPrivacyDoc.content,
            effectiveDate: new Date(originalPrivacyDoc.effectiveDate),
          },
        });
      }

      const brandIds = [brandAId, brandBId].filter(Boolean);
      if (brandIds.length) {
        await prisma.booking.deleteMany({ where: { brandId: { in: brandIds } } });
        await prisma.brand.deleteMany({ where: { id: { in: brandIds } } });
      }

      const userIds = [ownerAId, ownerBId, ownerDelId, cust1Id, cust2Id, cust3Id].filter(Boolean);
      if (userIds.length) {
        await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.review.deleteMany({ where: { authorId: { in: userIds } } });
        await prisma.mediaAsset.deleteMany({ where: { ownerId: { in: userIds } } });
        await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
      await prisma.otpCode.deleteMany({
        where: { email: { in: [ownerAEmail, ownerBEmail, ownerDelEmail, cust1Email, cust2Email, cust3Email] } },
      });
    } finally {
      await app?.close();
    }
  });

  // =========================================================================
  // SECTION 1: BRANCH HOLIDAYS & STAFF TIME-OFF
  // =========================================================================
  describe('1. Branch Holidays & Staff Time-Off (CRUD, RBAC, Overlap, Slot & Booking Enforcement)', () => {
    let fullDayHolidayId = '';
    let partialHoliday1Id = '';
    let partialHoliday2Id = '';
    let timeOffLocalId = '';
    let timeOffIsoId = '';
    let existingBookingIdForTimeOff = '';

    it('1.1 RBAC & validation on branch holidays (customer 403, cross-owner 403, 404, invalid times 400)', async () => {
      // Customer blocked -> 403
      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ date: futureDay3, isFullDay: true })
        .expect(403);

      // Owner B cross-tenant IDOR -> 403
      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ date: futureDay3, isFullDay: true })
        .expect(403);

      await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // Non-existent branch -> 404
      await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${randomUUID()}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(404);

      // Partial holiday missing closedFrom/closedTo -> 400
      const missingTimes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ date: futureDay4, isFullDay: false })
        .expect(400);
      expect(missingTimes.body.code).toBe('INVALID_TIME_RANGE');

      // Partial holiday closedFrom >= closedTo -> 400
      const reversedTimes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ date: futureDay4, isFullDay: false, closedFrom: '15:00', closedTo: '13:00' })
        .expect(400);
      expect(reversedTimes.body.code).toBe('INVALID_TIME_RANGE');

      // Invalid calendar date -> 400
      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ date: '2026-02-30', isFullDay: true })
        .expect(400);
    });

    it('1.2 Full-day & partial-day holidays CRUD, overlap 409 HOLIDAY_OVERLAP, slot exclusion & booking 409 BRANCH_HOLIDAY', async () => {
      // Create full-day holiday on futureDay3
      const fullRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          date: futureDay3,
          isFullDay: true,
          reason: 'Annual Staff Retreat',
        })
        .expect(201);
      fullDayHolidayId = fullRes.body.id;
      expect(fullRes.body.isFullDay).toBe(true);
      expect(fullRes.body.reason).toBe('Annual Staff Retreat');

      // Overlapping holiday on full-day date -> 409 HOLIDAY_OVERLAP
      const overlapFull = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ date: futureDay3, isFullDay: false, closedFrom: '10:00', closedTo: '12:00' })
        .expect(409);
      expect(overlapFull.body.code).toBe('HOLIDAY_OVERLAP');

      // Create partial-day holiday 13:00..15:00 on futureDay4
      const p1 = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          date: futureDay4,
          isFullDay: false,
          closedFrom: '13:00',
          closedTo: '15:00',
          reason: 'Equipment Maintenance',
        })
        .expect(201);
      partialHoliday1Id = p1.body.id;
      expect(p1.body.closedFrom).toBe('13:00');
      expect(p1.body.closedTo).toBe('15:00');

      // Overlapping partial holiday 14:00..16:00 -> 409 HOLIDAY_OVERLAP
      const overlapPartial = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          date: futureDay4,
          isFullDay: false,
          closedFrom: '14:00',
          closedTo: '16:00',
        })
        .expect(409);
      expect(overlapPartial.body.code).toBe('HOLIDAY_OVERLAP');

      // Non-overlapping partial holiday 16:00..17:00 on same day -> 201
      const p2 = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          date: futureDay4,
          isFullDay: false,
          closedFrom: '16:00',
          closedTo: '17:00',
          reason: 'Team Briefing',
        })
        .expect(201);
      partialHoliday2Id = p2.body.id;

      // List holidays with date range
      const listRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/holidays?from=${futureDay3}&to=${futureDay4}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(listRes.body.total).toBe(3);

      // Verify GET /salons/:branchId/slots on full-day holiday -> isOpen: false, slots: [], closedReason
      const fullSlots = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=${futureDay3}&serviceIds=${svcHaircutId}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(fullSlots.body.isOpen).toBe(false);
      expect(fullSlots.body.slots).toEqual([]);
      expect(fullSlots.body.closedReason).toBe('Annual Staff Retreat');

      // Verify GET /salons/:branchId/slots on partial-day holiday excludes 13:00..15:00 & 16:00..17:00
      const partialSlots = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=${futureDay4}&serviceIds=${svcBlowoutId}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(partialSlots.body.isOpen).toBe(true);
      const startTimes = partialSlots.body.slots.map((s: any) => s.startTime);
      expect(startTimes).toContain('12:00');
      expect(startTimes).not.toContain('13:00');
      expect(startTimes).not.toContain('13:30');
      expect(startTimes).not.toContain('14:00');
      expect(startTimes).not.toContain('14:30');
      expect(startTimes).toContain('15:00');
      expect(startTimes).not.toContain('16:00');
      expect(startTimes).not.toContain('16:30');
      expect(startTimes).toContain('17:00');

      // POST /bookings during full-day holiday -> 409 BRANCH_HOLIDAY
      const appFullHoliday = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA1CommId,
          date: futureDay3,
          startTime: '11:00',
        })
        .expect(409);
      expect(appFullHoliday.body.code).toBe('BRANCH_HOLIDAY');

      // POST /bookings during partial-day holiday window -> 409 BRANCH_HOLIDAY
      const appPartialHoliday = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId], // 60m -> 12:30..13:30 overlaps 13:00..15:00
          staffId: staffA1CommId,
          date: futureDay4,
          startTime: '12:30',
        })
        .expect(409);
      expect(appPartialHoliday.body.code).toBe('BRANCH_HOLIDAY');

      // POST /owner/bookings/walk-in during holiday -> 409 BRANCH_HOLIDAY
      const walkInHoliday = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA1CommId,
          date: futureDay3,
          startTime: '14:00',
        })
        .expect(409);
      expect(walkInHoliday.body.code).toBe('BRANCH_HOLIDAY');

      // Cross-owner DELETE holiday -> 403
      await request(app.getHttpServer())
        .delete(`/api/v1/owner/branches/${branchA1Id}/holidays/${partialHoliday2Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // Owner A deletes partialHoliday2 -> 200, slots at 16:00 reopen!
      const delH = await request(app.getHttpServer())
        .delete(`/api/v1/owner/branches/${branchA1Id}/holidays/${partialHoliday2Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(delH.body).toEqual({ deleted: true, id: partialHoliday2Id });

      const reopenedSlots = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/slots?date=${futureDay4}&serviceIds=${svcBlowoutId}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(reopenedSlots.body.slots.map((s: any) => s.startTime)).toContain('16:00');
    });

    it('1.3 Staff time-off (local & ISO formats), overlap 409, active-booking conflict 409, slot exclusion & booking 409 STAFF_ON_TIME_OFF', async () => {
      // First create an active booking on futureDay5 10:00..11:00 for staffA1CommId
      const bk = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffA1CommId,
          date: futureDay5,
          startTime: '10:00',
          customerName: 'TimeOff Conflict Client',
        })
        .expect(201);
      existingBookingIdForTimeOff = bk.body.id;

      // Attempt time-off overlapping active booking -> 409 STAFF_HAS_CONFLICTING_BOOKINGS
      const conflictBk = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffA1CommId}/time-off`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          type: TimeOffType.LEAVE,
          date: futureDay5,
          startTime: '09:30',
          endTime: '11:30',
          reason: 'Doctor visit',
        })
        .expect(409);
      expect(conflictBk.body.code).toBe('STAFF_HAS_CONFLICTING_BOOKINGS');

      // Validation errors -> 400
      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffA1CommId}/time-off`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ type: TimeOffType.BREAK })
        .expect(400);

      // Cross-owner IDOR -> 403
      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffA1CommId}/time-off`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ date: futureDay5, startTime: '13:00', endTime: '14:00' })
        .expect(403);

      // Create local-time time-off: futureDay5 13:00..15:00
      const tLocal = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffA1CommId}/time-off`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          type: TimeOffType.BREAK,
          date: futureDay5,
          startTime: '13:00',
          endTime: '15:00',
          reason: 'Lunch & Prayer Break',
        })
        .expect(201);
      timeOffLocalId = tLocal.body.id;
      expect(tLocal.body.date).toBe(futureDay5);
      expect(tLocal.body.startTime).toBe('13:00');
      expect(tLocal.body.endTime).toBe('15:00');

      // Overlapping time-off -> 409 TIME_OFF_OVERLAP
      const overlapTo = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffA1CommId}/time-off`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          type: TimeOffType.PERSONAL,
          date: futureDay5,
          startTime: '14:00',
          endTime: '16:00',
        })
        .expect(409);
      expect(overlapTo.body.code).toBe('TIME_OFF_OVERLAP');

      // Create ISO timestamp time-off: futureDay5 17:00..18:00 Asia/Karachi
      const isoStart = localDateTimeToUtc(futureDay5, 17 * 60, 'Asia/Karachi').toISOString();
      const isoEnd = localDateTimeToUtc(futureDay5, 18 * 60, 'Asia/Karachi').toISOString();
      const tIso = await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffA1CommId}/time-off`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          type: TimeOffType.PERSONAL,
          startsAt: isoStart,
          endsAt: isoEnd,
          reason: 'Family errand',
        })
        .expect(201);
      timeOffIsoId = tIso.body.id;
      expect(tIso.body.startTime).toBe('17:00');
      expect(tIso.body.endTime).toBe('18:00');

      // GET /owner/staff/:staffId/time-off
      const listTo = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffA1CommId}/time-off?from=${futureDay5}&to=${futureDay5}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(listTo.body.total).toBe(2);

      // Verify slots exclude staffA1CommId during 13:00..15:00 and 17:00..18:00
      const staffSlots = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/${branchA1Id}/slots?date=${futureDay5}&serviceIds=${svcBlowoutId}&staffId=${staffA1CommId}`,
        )
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const times = staffSlots.body.slots.map((s: any) => s.startTime);
      expect(times).not.toContain('13:00');
      expect(times).not.toContain('14:00');
      expect(times).toContain('15:00');
      expect(times).not.toContain('17:00');
      expect(times).toContain('18:00');

      // Booking targeting staff on time-off -> 409 STAFF_ON_TIME_OFF (APP & Walk-In)
      const appTo = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA1CommId,
          date: futureDay5,
          startTime: '13:30',
        })
        .expect(409);
      expect(appTo.body.code).toBe('STAFF_ON_TIME_OFF');

      const walkInTo = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA1CommId,
          date: futureDay5,
          startTime: '17:00',
        })
        .expect(409);
      expect(walkInTo.body.code).toBe('STAFF_ON_TIME_OFF');

      // Delete ISO time-off -> 200 (keep local 13:00..15:00 for reschedule time-off test!)
      const delTo = await request(app.getHttpServer())
        .delete(`/api/v1/owner/staff/${staffA1CommId}/time-off/${timeOffIsoId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(delTo.body).toEqual({ deleted: true, id: timeOffIsoId });

      // Cancel helper booking so slot is clean
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${existingBookingIdForTimeOff}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Test cleanup' })
        .expect(200);
    });
  });

  // =========================================================================
  // SECTION 2: BOOKING PRO LIFECYCLE & AUTOMATED REMINDERS
  // =========================================================================
  describe('2. Booking Pro Lifecycle (Reschedule, Reassign-Staff, No-Show, Payment, Reminders)', () => {
    let rescheduleBookingId = '';
    let blockerBookingId = '';
    let noShowBookingId = '';
    let paymentBookingId = '';

    it('2.1 PATCH /owner/bookings/:id/reschedule moves slot, increments rescheduleCount, recalculates commission, notifies customer & blocks conflicts/holiday/time-off/terminal', async () => {
      // Create APP booking on futureDay5 11:00 with staffA1CommId (Haircut 2000, 30% comm = 600)
      const created = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffA1CommId,
          date: futureDay5,
          startTime: '11:00',
        })
        .expect(201);
      rescheduleBookingId = created.body.id;

      // Accept booking
      const accepted = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rescheduleBookingId}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(accepted.body.commissionTotal).toBe(600);
      expect(accepted.body.rescheduleCount).toBe(0);

      // Create blocker booking on futureDay5 15:30 for staffA1HybridId
      const blocker = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffA1HybridId,
          date: futureDay5,
          startTime: '15:30',
        })
        .expect(201);
      blockerBookingId = blocker.body.id;

      // Blocked: holiday (futureDay3) -> 409 BRANCH_HOLIDAY
      const onHoliday = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rescheduleBookingId}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ date: futureDay3, startTime: '11:00' })
        .expect(409);
      expect(onHoliday.body.code).toBe('BRANCH_HOLIDAY');

      // Blocked: staff time-off (futureDay5 13:00..15:00 on staffA1CommId) -> 409 STAFF_ON_TIME_OFF
      const onTimeOff = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rescheduleBookingId}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ date: futureDay5, startTime: '13:30' })
        .expect(409);
      expect(onTimeOff.body.code).toBe('STAFF_ON_TIME_OFF');

      // Blocked: overlapping booking on target staff (futureDay5 15:30 on staffA1HybridId) -> 409 SLOT_ALREADY_BOOKED
      const onOverlap = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rescheduleBookingId}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ date: futureDay5, startTime: '15:30', staffId: staffA1HybridId })
        .expect(409);
      expect(onOverlap.body.code).toBe('SLOT_ALREADY_BOOKED');

      // Cross-owner & customer blocked -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rescheduleBookingId}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ date: futureDay5, startTime: '17:00' })
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rescheduleBookingId}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ date: futureDay5, startTime: '17:00' })
        .expect(403);

      // Happy path: reschedule to futureDay5 17:00 AND switch to staffA1HybridId (15% haircut comm -> 300 PKR!)
      const resched = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rescheduleBookingId}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          date: futureDay5,
          startTime: '17:00',
          staffId: staffA1HybridId,
          reason: 'Client requested evening slot',
        })
        .expect(200);
      expect(resched.body.startTime).toBe('17:00');
      expect(resched.body.rescheduleCount).toBe(1);
      expect(resched.body.rescheduledAt).toBeTruthy();
      expect(resched.body.staff.id).toBe(staffA1HybridId);
      expect(resched.body.earningTypeSnapshot).toBe(EarningType.HYBRID);
      expect(resched.body.commissionTotal).toBe(300); // 15% of 2000

      // Verify BOOKING_RESCHEDULED notification emitted to cust1
      const notif = await prisma.notification.findFirst({
        where: {
          userId: cust1Id,
          type: NotificationType.BOOKING_RESCHEDULED,
        },
        orderBy: { createdAt: 'desc' },
      });
      expect(notif).toBeTruthy();

      // Cancel booking -> attempting reschedule on terminal CANCELLED status -> 409 INVALID_BOOKING_TRANSITION
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rescheduleBookingId}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Terminal test' })
        .expect(200);

      const terminalResched = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${rescheduleBookingId}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ date: futureDay5, startTime: '18:00' })
        .expect(409);
      expect(terminalResched.body.code).toBe('INVALID_BOOKING_TRANSITION');
    });

    it('2.2 PATCH /owner/bookings/:id/reassign-staff swaps staff, recalculates commission, blocks overlap & unblocks DELETE /owner/staff/:oldStaffId', async () => {
      // Create confirmed walk-in assigned to staffA1TempId (15% comm on Haircut 2000 => 300) at futureDay5 15:30
      const tempBk = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffA1TempId,
          date: futureDay5,
          startTime: '15:30',
          customerName: 'Reassign Test Guest',
        })
        .expect(201);
      expect(tempBk.body.commissionTotal).toBe(300);

      // Deleting staffA1TempId while holding upcoming booking -> 409 STAFF_HAS_UPCOMING_BOOKINGS
      const blockedDel = await request(app.getHttpServer())
        .delete(`/api/v1/owner/staff/${staffA1TempId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(409);
      expect(blockedDel.body.code).toBe('STAFF_HAS_UPCOMING_BOOKINGS');

      // Reassign to staffA1HybridId who has blockerBookingId at 15:30 -> 409 SLOT_ALREADY_BOOKED
      const overlapReassign = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${tempBk.body.id}/reassign-staff`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ staffId: staffA1HybridId })
        .expect(409);
      expect(overlapReassign.body.code).toBe('SLOT_ALREADY_BOOKED');

      // Reassign to staffA1SalaryId (SALARY -> 0% commission!) -> 200
      const reassigned = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${tempBk.body.id}/reassign-staff`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ staffId: staffA1SalaryId, reason: 'Original stylist leaving' })
        .expect(200);
      expect(reassigned.body.staff.id).toBe(staffA1SalaryId);
      expect(reassigned.body.earningTypeSnapshot).toBe(EarningType.SALARY);
      expect(reassigned.body.commissionTotal).toBe(0);

      // Now DELETE /owner/staff/:staffA1TempId succeeds cleanly!
      const delOk = await request(app.getHttpServer())
        .delete(`/api/v1/owner/staff/${staffA1TempId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(delOk.body.deleted).toBe(true);
    });

    it('2.3 PATCH /owner/bookings/:id/no-show transitions CONFIRMED -> NO_SHOW, increments SalonClient.noShowCount, emits BOOKING_NO_SHOW, blocks invalid statuses', async () => {
      const created = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA1CommId,
          date: futureDay5,
          startTime: '18:30',
        })
        .expect(201);
      noShowBookingId = created.body.id;

      // Cannot mark PENDING as NO_SHOW -> 409 INVALID_BOOKING_TRANSITION
      const pendingNoShow = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${noShowBookingId}/no-show`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Did not arrive' })
        .expect(409);
      expect(pendingNoShow.body.code).toBe('INVALID_BOOKING_TRANSITION');

      // Accept -> CONFIRMED
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${noShowBookingId}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      const clientBefore = await prisma.salonClient.findUniqueOrThrow({
        where: { brandId_customerId: { brandId: brandAId, customerId: cust1Id } },
      });

      // Mark NO_SHOW -> 200
      const marked = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${noShowBookingId}/no-show`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Customer did not show up after 20 min' })
        .expect(200);
      expect(marked.body.status).toBe(BookingStatus.NO_SHOW);
      expect(marked.body.noShowAt).toBeTruthy();

      const clientAfter = await prisma.salonClient.findUniqueOrThrow({
        where: { brandId_customerId: { brandId: brandAId, customerId: cust1Id } },
      });
      expect(clientAfter.noShowCount).toBe(clientBefore.noShowCount + 1);

      const noShowNotif = await prisma.notification.findFirst({
        where: { userId: cust1Id, type: NotificationType.BOOKING_NO_SHOW },
        orderBy: { createdAt: 'desc' },
      });
      expect(noShowNotif).toBeTruthy();

      // Double NO_SHOW blocked -> 409
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${noShowBookingId}/no-show`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Duplicate' })
        .expect(409);

      // Filter GET /owner/bookings?status=no_show includes it & statusCounts.noShow >= 1
      const listNoShow = await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings?branchId=${branchA1Id}&status=no_show`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(listNoShow.body.statusCounts.noShow).toBeGreaterThanOrEqual(1);
      expect(listNoShow.body.data.some((b: any) => b.id === noShowBookingId)).toBe(true);
    });

    it('2.4 PATCH /owner/bookings/:id/payment (UNPAID -> PAID -> REFUNDED) syncs totalSpent, dashboard, revenue, earnings, daily-summary & emits PAYMENT_RECEIVED', async () => {
      // Create APP booking on futureDay1 for cust2 (Haircut 2000, staffA1CommId 30% comm = 600)
      const bk = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust2Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffA1CommId,
          date: futureDay1,
          startTime: '10:00',
        })
        .expect(201);
      paymentBookingId = bk.body.id;

      // Accept -> CONFIRMED
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${paymentBookingId}/accept`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      // Payment update while CONFIRMED (not COMPLETED) -> 409
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${paymentBookingId}/payment`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.PAID })
        .expect(409);

      // Baseline metrics BEFORE completing UNPAID
      const dashBefore = await request(app.getHttpServer())
        .get(`/api/v1/owner/dashboard?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      const revBefore = await request(app.getHttpServer())
        .get(`/api/v1/owner/revenue?branchId=${branchA1Id}&period=today`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      const earnBefore = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffA1CommId}/earnings?period=today`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      const dsBefore = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=${todayKarachi}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      // Complete booking as UNPAID -> totalVisits increments, totalSpent & revenue stay UNCHANGED
      const compUnpaid = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${paymentBookingId}/complete`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.UNPAID })
        .expect(200);
      expect(compUnpaid.body.paymentStatus).toBe(PaymentStatus.UNPAID);
      expect(compUnpaid.body.paidAt).toBeNull();

      const clientUnpaid = await prisma.salonClient.findUniqueOrThrow({
        where: { brandId_customerId: { brandId: brandAId, customerId: cust2Id } },
      });
      expect(clientUnpaid.totalVisits).toBe(1);
      expect(Number(clientUnpaid.totalSpent)).toBe(0);

      const dashUnpaid = await request(app.getHttpServer())
        .get(`/api/v1/owner/dashboard?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(dashUnpaid.body.revenue.fromBookings).toBe(dashBefore.body.revenue.fromBookings);

      // Settle payment UNPAID -> PAID (CARD)
      const settled = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${paymentBookingId}/payment`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.PAID, paymentMethod: PaymentMethod.CARD })
        .expect(200);
      expect(settled.body.paymentStatus).toBe(PaymentStatus.PAID);
      expect(settled.body.paymentMethod).toBe(PaymentMethod.CARD);
      expect(settled.body.paidAt).toBeTruthy();

      // Double-settlement PAID -> PAID -> 409
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${paymentBookingId}/payment`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.PAID })
        .expect(409);

      // Verify totalSpent, dashboard, revenue, staff earnings, daily-summary ALL increased by 2000 (comm 600)
      const clientPaid = await prisma.salonClient.findUniqueOrThrow({
        where: { brandId_customerId: { brandId: brandAId, customerId: cust2Id } },
      });
      expect(Number(clientPaid.totalSpent)).toBe(2000);

      const dashPaid = await request(app.getHttpServer())
        .get(`/api/v1/owner/dashboard?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(dashPaid.body.revenue.fromBookings).toBe(dashBefore.body.revenue.fromBookings + 2000);

      const revPaid = await request(app.getHttpServer())
        .get(`/api/v1/owner/revenue?branchId=${branchA1Id}&period=today`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(revPaid.body.fromBookings).toBe(revBefore.body.fromBookings + 2000);

      const earnPaid = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffA1CommId}/earnings?period=today`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(earnPaid.body.earnings.grossRevenue).toBe(earnBefore.body.earnings.grossRevenue + 2000);
      expect(earnPaid.body.earnings.commissionEarned).toBe(
        earnBefore.body.earnings.commissionEarned + 600,
      );

      const dsPaid = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=${todayKarachi}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(dsPaid.body.totals.totalRevenue).toBe(dsBefore.body.totals.totalRevenue + 2000);
      expect(dsPaid.body.totals.cardTotal).toBe(dsBefore.body.totals.cardTotal + 2000);

      // Verify PAYMENT_RECEIVED notification emitted to cust2
      const payNotif = await prisma.notification.findFirst({
        where: { userId: cust2Id, type: NotificationType.PAYMENT_RECEIVED },
        orderBy: { createdAt: 'desc' },
      });
      expect(payNotif).toBeTruthy();

      // Refund payment PAID -> REFUNDED: decrements totalSpent & removes from dashboard/revenue/earnings/daily-summary!
      const refunded = await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${paymentBookingId}/payment`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.REFUNDED })
        .expect(200);
      expect(refunded.body.paymentStatus).toBe(PaymentStatus.REFUNDED);
      expect(refunded.body.paidAt).toBeNull();

      // Double-refund -> 409
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${paymentBookingId}/payment`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.REFUNDED })
        .expect(409);

      const clientRefunded = await prisma.salonClient.findUniqueOrThrow({
        where: { brandId_customerId: { brandId: brandAId, customerId: cust2Id } },
      });
      expect(Number(clientRefunded.totalSpent)).toBe(0);

      const dashRefunded = await request(app.getHttpServer())
        .get(`/api/v1/owner/dashboard?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(dashRefunded.body.revenue.fromBookings).toBe(dashBefore.body.revenue.fromBookings);

      const earnRefunded = await request(app.getHttpServer())
        .get(`/api/v1/owner/staff/${staffA1CommId}/earnings?period=today`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(earnRefunded.body.earnings.commissionEarned).toBe(
        earnBefore.body.earnings.commissionEarned,
      );

      const revRefunded = await request(app.getHttpServer())
        .get(`/api/v1/owner/revenue?branchId=${branchA1Id}&period=today`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(revRefunded.body.fromBookings).toBe(revBefore.body.fromBookings);

      const dsRefunded = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}/daily-summary?date=${todayKarachi}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(dsRefunded.body.totals.totalRevenue).toBe(dsBefore.body.totals.totalRevenue);
    });

    it('2.5 BookingRemindersService.processDueReminders() sends 24h & 2h reminders once and is strictly idempotent', async () => {
      const anchorNow = new Date();
      const in12h = new Date(anchorNow.getTime() + 12 * 60 * 60 * 1000);
      const in1h = new Date(anchorNow.getTime() + 60 * 60 * 1000);

      const bk24h = await prisma.booking.create({
        data: {
          bookingCode: `B4U-R24${String(runId).slice(-3)}`,
          brandId: brandAId,
          branchId: branchA1Id,
          staffId: staffA1CommId,
          customerId: cust1Id,
          customerName: 'Aiman Customer One',
          source: BookingSource.APP,
          status: BookingStatus.CONFIRMED,
          startsAt: in12h,
          endsAt: new Date(in12h.getTime() + 30 * 60_000),
          totalDurationMin: 30,
          totalPrice: 1500,
          currency: 'PKR',
          earningTypeSnapshot: EarningType.COMMISSION,
          commissionTotal: 300,
          paymentMethod: PaymentMethod.CASH,
          paymentStatus: PaymentStatus.UNPAID,
        },
      });

      const bk2h = await prisma.booking.create({
        data: {
          bookingCode: `B4U-R02${String(runId).slice(-3)}`,
          brandId: brandAId,
          branchId: branchA1Id,
          staffId: staffA1HybridId,
          customerId: cust2Id,
          customerName: 'Bilquis Customer Two',
          source: BookingSource.APP,
          status: BookingStatus.CONFIRMED,
          startsAt: in1h,
          endsAt: new Date(in1h.getTime() + 30 * 60_000),
          totalDurationMin: 30,
          totalPrice: 1500,
          currency: 'PKR',
          earningTypeSnapshot: EarningType.HYBRID,
          commissionTotal: 150,
          paymentMethod: PaymentMethod.CASH,
          paymentStatus: PaymentStatus.UNPAID,
        },
      });

      // First run -> sends both reminders
      const run1 = await remindersService.processDueReminders(anchorNow);
      expect(run1.sent24h).toBeGreaterThanOrEqual(1);
      expect(run1.sent2h).toBeGreaterThanOrEqual(1);

      const [updated24, updated2] = await Promise.all([
        prisma.booking.findUniqueOrThrow({ where: { id: bk24h.id } }),
        prisma.booking.findUniqueOrThrow({ where: { id: bk2h.id } }),
      ]);
      expect(updated24.reminder24hSentAt).not.toBeNull();
      expect(updated2.reminder2hSentAt).not.toBeNull();

      const notifCountAfterRun1 = await prisma.notification.count({
        where: {
          userId: { in: [cust1Id, cust2Id] },
          type: NotificationType.BOOKING_REMINDER,
        },
      });
      expect(notifCountAfterRun1).toBeGreaterThanOrEqual(2);

      // Second run at same time -> strictly idempotent (0 duplicates!)
      const run2 = await remindersService.processDueReminders(anchorNow);
      expect(run2).toEqual({ sent24h: 0, sent2h: 0 });

      const notifCountAfterRun2 = await prisma.notification.count({
        where: {
          userId: { in: [cust1Id, cust2Id] },
          type: NotificationType.BOOKING_REMINDER,
        },
      });
      expect(notifCountAfterRun2).toBe(notifCountAfterRun1);
    });
  });

  // =========================================================================
  // SECTION 3: OWNER REVIEW REPLIES
  // =========================================================================
  describe('3. Owner Review Replies (GET /owner/reviews, PATCH/DELETE reply, Public visibility & IDOR)', () => {
    let review1Id = '';
    let review2Id = '';

    it('3.1 Full owner review reply lifecycle, filters, summary, notification, public visibility & cross-owner IDOR', async () => {
      // Customer 1 posts 5-star review on branchA1
      const r1 = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ rating: 5, comment: 'Amazing haircut and warm atmosphere!', serviceId: svcHaircutId })
        .expect(201);
      review1Id = r1.body.id;

      // Customer 2 posts 3-star review on branchA2
      const r2 = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA2Id}/reviews`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust2Token}`)
        .send({ rating: 3, comment: 'Good service but slight wait time.' })
        .expect(201);
      review2Id = r2.body.id;

      // Owner A lists all reviews -> summary total=2, unrepliedCount=2, avgRating=4
      const allReviews = await request(app.getHttpServer())
        .get('/api/v1/owner/reviews')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(allReviews.body.summary).toEqual({ total: 2, unrepliedCount: 2, avgRating: 4 });
      expect(allReviews.body.total).toBe(2);

      // Filter by branchId, rating, replied=unreplied
      const filtered = await request(app.getHttpServer())
        .get(`/api/v1/owner/reviews?branchId=${branchA1Id}&rating=5&replied=unreplied`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(filtered.body.total).toBe(1);
      expect(filtered.body.data[0].id).toBe(review1Id);

      // Cross-owner IDOR & Customer RBAC blocked -> 403
      await request(app.getHttpServer())
        .get(`/api/v1/owner/reviews?branchId=${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/reviews/${review1Id}/reply`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ reply: 'Rival hijacking reply' })
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/reviews/${review1Id}/reply`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ reply: 'Customer self reply' })
        .expect(403);

      // Empty reply validation -> 400
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/reviews/${review1Id}/reply`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reply: '   ' })
        .expect(400);

      // Owner A replies to review1 -> 200 + REVIEW_REPLIED notification
      const replyRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/reviews/${review1Id}/reply`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reply: 'Thank you so much Aiman! We look forward to seeing you again.' })
        .expect(200);
      expect(replyRes.body.ownerReply).toBe(
        'Thank you so much Aiman! We look forward to seeing you again.',
      );
      expect(replyRes.body.ownerRepliedAt).toBeTruthy();

      const reviewNotif = await prisma.notification.findFirst({
        where: { userId: cust1Id, type: NotificationType.REVIEW_REPLIED },
        orderBy: { createdAt: 'desc' },
      });
      expect(reviewNotif).toBeTruthy();

      // Verify replied filter & updated unrepliedCount
      const repliedOnly = await request(app.getHttpServer())
        .get('/api/v1/owner/reviews?replied=replied')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(repliedOnly.body.total).toBe(1);
      expect(repliedOnly.body.summary.unrepliedCount).toBe(1);

      // Verify public visibility on BOTH GET /salons/:branchId/reviews AND GET /salons/:branchId
      const pubReviews = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const foundInList = pubReviews.body.data.find((r: any) => r.id === review1Id);
      expect(foundInList.ownerReply).toBe(
        'Thank you so much Aiman! We look forward to seeing you again.',
      );

      const pubSalon = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const foundInDetail = pubSalon.body.recentReviews.find((r: any) => r.id === review1Id);
      expect(foundInDetail.ownerReply).toBe(
        'Thank you so much Aiman! We look forward to seeing you again.',
      );

      // Cross-owner DELETE reply -> 403
      await request(app.getHttpServer())
        .delete(`/api/v1/owner/reviews/${review1Id}/reply`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // Owner A deletes reply -> clears ownerReply & ownerRepliedAt
      const delReply = await request(app.getHttpServer())
        .delete(`/api/v1/owner/reviews/${review1Id}/reply`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(delReply.body.ownerReply).toBeNull();
      expect(delReply.body.ownerRepliedAt).toBeNull();
    });
  });

  // =========================================================================
  // SECTION 4: PRIVATE OWNER CLIENT CRM & BLOCKLIST
  // =========================================================================
  describe('4. Private Owner Client CRM (Auto-Sync, CRUD, Privacy, Blocklist & Accounting Accuracy)', () => {
    let manualClientId = '';
    let accountingClientId = '';
    let blockedCust3ClientId = '';

    it('4.1 Anonymous walk-in does NOT create junk CRM row; named/phone walk-in DOES auto-sync; CRUD, search/tags/sort, duplicate phone 409 & cross-brand IDOR 404', async () => {
      const beforeCount = await prisma.salonClient.count({ where: { brandId: brandAId } });

      // Anonymous Walk-In (no name, no phone, no email) -> clientId MUST be null & CRM count unchanged!
      const anonWalkIn = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA1SalaryId,
          date: futureDay7,
          startTime: '09:00',
        })
        .expect(201);
      expect(anonWalkIn.body.clientId).toBeNull();

      const afterAnonCount = await prisma.salonClient.count({ where: { brandId: brandAId } });
      expect(afterAnonCount).toBe(beforeCount);

      // Named/phone Walk-In -> auto-syncs CRM client!
      const acctPhone = `+92333${String(runId).slice(-7)}`;
      const namedWalkIn = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId], // 2000
          staffId: staffA1CommId,
          date: futureDay7,
          startTime: '10:00',
          customerName: 'Noreen VIP WalkIn',
          customerPhone: acctPhone,
          completeImmediately: true,
        })
        .expect(201);
      expect(namedWalkIn.body.clientId).toBeTruthy();
      accountingClientId = namedWalkIn.body.clientId;

      // Manual CRM create with private notes, formulas, allergies, tags, preferredStaffId
      const manualPhone = `+92345${String(runId).slice(-7)}`;
      const createdClient = await request(app.getHttpServer())
        .post('/api/v1/owner/clients')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          fullName: 'Sadia Formula Client',
          phone: manualPhone,
          email: 'sadia.crm@example.com',
          notes: 'Prefers quiet corner chair',
          formulas: '6N + 20vol developer 30m + ash toner',
          allergies: 'Ammonia sensitive',
          tags: ['VIP', 'Bridal'],
          preferredStaffId: staffA1CommId,
        })
        .expect(201);
      manualClientId = createdClient.body.id;
      expect(createdClient.body.formulas).toBe('6N + 20vol developer 30m + ash toner');
      expect(createdClient.body.tags).toEqual(['VIP', 'Bridal']);

      // Duplicate phone in same brand -> 409 CLIENT_ALREADY_EXISTS
      const dupPhone = await request(app.getHttpServer())
        .post('/api/v1/owner/clients')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ fullName: 'Duplicate Phone', phone: manualPhone })
        .expect(409);
      expect(dupPhone.body.code).toBe('CLIENT_ALREADY_EXISTS');

      // Invalid preferredStaffId (belongs to Brand B) -> 400 INVALID_PREFERRED_STAFF
      const badStaff = await request(app.getHttpServer())
        .post('/api/v1/owner/clients')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ fullName: 'Wrong Staff', preferredStaffId: staffB1Id })
        .expect(400);
      expect(badStaff.body.code).toBe('INVALID_PREFERRED_STAFF');

      // Search, tag filter & sort modes (recent, top_spent, most_visits, no_shows)
      const searchRes = await request(app.getHttpServer())
        .get('/api/v1/owner/clients?search=Sadia&tag=VIP&sort=top_spent')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(searchRes.body.total).toBe(1);
      expect(searchRes.body.data[0].id).toBe(manualClientId);

      for (const sort of ['recent', 'top_spent', 'most_visits', 'no_shows']) {
        await request(app.getHttpServer())
          .get(`/api/v1/owner/clients?sort=${sort}`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200);
      }

      // Cross-brand IDOR: Owner B GET/PATCH/DELETE Owner A's client -> 404 CLIENT_NOT_FOUND
      await request(app.getHttpServer())
        .get(`/api/v1/owner/clients/${manualClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/clients/${manualClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ notes: 'Hacked' })
        .expect(404);

      await request(app.getHttpServer())
        .delete(`/api/v1/owner/clients/${manualClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(404);

      // Customer role blocked -> 403
      await request(app.getHttpServer())
        .get('/api/v1/owner/clients')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(403);
    });

    it('4.2 Private notes/formulas/allergies/blockReason NEVER leak to customer; isBlocked blocks Brand A booking (403 CLIENT_BLOCKED_BY_SALON) while Brand B booking succeeds', async () => {
      // Customer 3 creates an initial booking at Brand A to auto-sync her CRM profile
      const c3Bk = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust3Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA1CommId,
          date: futureDay7,
          startTime: '12:00',
        })
        .expect(201);
      blockedCust3ClientId = c3Bk.body.clientId;
      expect(blockedCust3ClientId).toBeTruthy();

      // Owner A adds private notes/formulas/allergies & blocks Customer 3 with a secret blockReason
      const secretReason = 'INTERNAL_SECRET_DISPUTE_DO_NOT_LEAK';
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/clients/${blockedCust3ClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          notes: 'INTERNAL_PRIVATE_NOTE_XYZ',
          formulas: 'INTERNAL_FORMULA_XYZ',
          allergies: 'INTERNAL_ALLERGY_XYZ',
          isBlocked: true,
          blockReason: secretReason,
        })
        .expect(200);

      // Verify Customer 3's GET /bookings/:id does NOT expose private CRM fields
      const custView = await request(app.getHttpServer())
        .get(`/api/v1/bookings/${c3Bk.body.id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust3Token}`)
        .expect(200);
      const custViewJson = JSON.stringify(custView.body);
      expect(custViewJson).not.toContain('INTERNAL_PRIVATE_NOTE_XYZ');
      expect(custViewJson).not.toContain('INTERNAL_FORMULA_XYZ');
      expect(custViewJson).not.toContain('INTERNAL_ALLERGY_XYZ');
      expect(custViewJson).not.toContain(secretReason);

      // Blocked Customer 3 tries to book at Brand A -> 403 CLIENT_BLOCKED_BY_SALON without leaking blockReason!
      const blockedAttempt = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust3Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA1CommId,
          date: futureDay7,
          startTime: '13:00',
        })
        .expect(403);
      expect(blockedAttempt.body.code).toBe('CLIENT_BLOCKED_BY_SALON');
      expect(JSON.stringify(blockedAttempt.body)).not.toContain(secretReason);

      // Same Customer 3 books at Brand B -> SUCCEEDS (201)!
      const brandBBk = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust3Token}`)
        .send({
          branchId: branchB1Id,
          serviceIds: [svcB1Id],
          staffId: staffB1Id,
          date: futureDay7,
          startTime: '14:00',
        })
        .expect(201);
      expect(brandBBk.body.branchId).toBe(branchB1Id);
    });

    it('4.3 Exact totalVisits, totalSpent, noShowCount with ZERO double-counting across walk-in, complete, settle, refund & no-show + clean delete', async () => {
      // accountingClientId already had 1 immediate completed+paid walk-in for 2000 PKR
      const step1 = await request(app.getHttpServer())
        .get(`/api/v1/owner/clients/${accountingClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(step1.body.totalVisits).toBe(1);
      expect(step1.body.totalSpent).toBe(2000);
      expect(step1.body.noShowCount).toBe(0);
      expect(step1.body.recentBookings.length).toBe(1);

      const clientPhone = step1.body.phone;

      // Step 2: Scheduled walk-in (CONFIRMED, 1500 PKR) -> complete as UNPAID
      const bk2 = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId], // 1500
          staffId: staffA1HybridId,
          date: futureDay7,
          startTime: '15:00',
          customerName: 'Noreen VIP WalkIn',
          customerPhone: clientPhone,
        })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${bk2.body.id}/complete`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.UNPAID })
        .expect(200);

      const step2 = await request(app.getHttpServer())
        .get(`/api/v1/owner/clients/${accountingClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(step2.body.totalVisits).toBe(2);
      expect(step2.body.totalSpent).toBe(2000); // UNPAID not added yet!

      // Step 3: Settle bk2 UNPAID -> PAID -> totalSpent becomes 3500, totalVisits stays 2!
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${bk2.body.id}/payment`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.PAID })
        .expect(200);

      const step3 = await request(app.getHttpServer())
        .get(`/api/v1/owner/clients/${accountingClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(step3.body.totalVisits).toBe(2);
      expect(step3.body.totalSpent).toBe(3500);

      // Step 4: Refund bk2 PAID -> REFUNDED -> totalSpent reverts to 2000!
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${bk2.body.id}/payment`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ paymentStatus: PaymentStatus.REFUNDED })
        .expect(200);

      const step4 = await request(app.getHttpServer())
        .get(`/api/v1/owner/clients/${accountingClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(step4.body.totalVisits).toBe(2);
      expect(step4.body.totalSpent).toBe(2000);

      // Step 5: Another CONFIRMED walk-in -> NO_SHOW -> noShowCount becomes 1, totalVisits=2, totalSpent=2000
      const bk3 = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcBlowoutId],
          staffId: staffA1HybridId,
          date: futureDay7,
          startTime: '16:30',
          customerName: 'Noreen VIP WalkIn',
          customerPhone: clientPhone,
        })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${bk3.body.id}/no-show`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Did not arrive' })
        .expect(200);

      const step5 = await request(app.getHttpServer())
        .get(`/api/v1/owner/clients/${accountingClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(step5.body.totalVisits).toBe(2);
      expect(step5.body.totalSpent).toBe(2000);
      expect(step5.body.noShowCount).toBe(1);

      // Delete manualClientId -> 200
      const delC = await request(app.getHttpServer())
        .delete(`/api/v1/owner/clients/${manualClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(delC.body).toEqual({ deleted: true, id: manualClientId });
    });
  });

  // =========================================================================
  // SECTION 5: PROMO CODES & CONCURRENCY RACE TEST
  // =========================================================================
  describe('5. Promo Codes (CRUD, Public Validation, Checkout Commission Scaling & Concurrency Race)', () => {
    let pctPromoId = '';
    let fixedPromoId = '';
    let unusedPromoId = '';
    let expiredPromoId = '';
    let branchA2OnlyPromoId = '';
    let racePromoId = '';

    it('5.1 Owner promo CRUD, validation (pct > 100 -> 400, duplicate -> 409), cross-owner IDOR & unused hard-delete vs used soft-deactivate', async () => {
      // Percentage > 100 -> 400
      const badPct = await request(app.getHttpServer())
        .post('/api/v1/owner/promos')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          code: 'BAD150',
          title: 'Invalid 150% Promo',
          discountType: PromoDiscountType.PERCENTAGE,
          discountValue: 150,
        })
        .expect(400);
      expect(badPct.body.code).toBe('INVALID_DISCOUNT_VALUE');

      // Create Percentage Promo: 25% off, maxDiscountAmount 500, minOrderAmount 1500, maxUsesPerCustomer 1
      const pPct = await request(app.getHttpServer())
        .post('/api/v1/owner/promos')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          code: 'glam25',
          title: 'Glam 25% Off (Cap 500)',
          discountType: PromoDiscountType.PERCENTAGE,
          discountValue: 25,
          minOrderAmount: 1500,
          maxDiscountAmount: 500,
          maxUses: 50,
          maxUsesPerCustomer: 1,
        })
        .expect(201);
      pctPromoId = pPct.body.id;
      expect(pPct.body.code).toBe('GLAM25');

      // Duplicate code in same brand -> 409 PROMO_CODE_EXISTS
      const dup = await request(app.getHttpServer())
        .post('/api/v1/owner/promos')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          code: 'GLAM25',
          title: 'Duplicate Promo',
          discountType: PromoDiscountType.FIXED,
          discountValue: 200,
        })
        .expect(409);
      expect(dup.body.code).toBe('PROMO_CODE_EXISTS');

      // Create Fixed Promo: 400 PKR off
      const pFixed = await request(app.getHttpServer())
        .post('/api/v1/owner/promos')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          code: 'SAVE400',
          title: 'Flat 400 Off',
          discountType: PromoDiscountType.FIXED,
          discountValue: 400,
          minOrderAmount: 1000,
        })
        .expect(201);
      fixedPromoId = pFixed.body.id;

      // Create Expired Promo
      const pExp = await request(app.getHttpServer())
        .post('/api/v1/owner/promos')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          code: 'EXPIRED10',
          title: 'Expired Promo',
          discountType: PromoDiscountType.PERCENTAGE,
          discountValue: 10,
          startsAt: '2020-01-01T00:00:00.000Z',
          expiresAt: '2020-12-31T23:59:59.000Z',
        })
        .expect(201);
      expiredPromoId = pExp.body.id;

      // Create Branch A2-only Promo
      const pB2 = await request(app.getHttpServer())
        .post('/api/v1/owner/promos')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          code: 'DHAONLY',
          title: 'DHA Branch Only',
          discountType: PromoDiscountType.FIXED,
          discountValue: 300,
          branchId: branchA2Id,
        })
        .expect(201);
      branchA2OnlyPromoId = pB2.body.id;

      // Create Unused Promo -> PATCH then hard DELETE
      const pUnused = await request(app.getHttpServer())
        .post('/api/v1/owner/promos')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          code: 'TEMP99',
          title: 'Temp Promo',
          discountType: PromoDiscountType.FIXED,
          discountValue: 100,
        })
        .expect(201);
      unusedPromoId = pUnused.body.id;

      // PATCH promo
      const patched = await request(app.getHttpServer())
        .patch(`/api/v1/owner/promos/${unusedPromoId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ title: 'Temp Promo Updated', discountValue: 150 })
        .expect(200);
      expect(patched.body.discountValue).toBe(150);

      // Cross-owner IDOR -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/promos/${pctPromoId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ isActive: false })
        .expect(403);

      await request(app.getHttpServer())
        .delete(`/api/v1/owner/promos/${unusedPromoId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // List promos
      const listRes = await request(app.getHttpServer())
        .get('/api/v1/owner/promos?activeOnly=true')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(listRes.body.data.some((p: any) => p.code === 'EXPIRED10')).toBe(false);
      expect(listRes.body.data.some((p: any) => p.code === 'GLAM25')).toBe(true);

      // Delete UNUSED promo -> hard deleted
      const delUnused = await request(app.getHttpServer())
        .delete(`/api/v1/owner/promos/${unusedPromoId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(delUnused.body.deleted).toBe(true);
      expect(delUnused.body.deactivated).toBe(false);
    });

    it('5.2 Public validation (cap, fixed, minOrder, expired, branch mismatch, maxUsesPerCustomer) + checkout redemption & proportional commission scaling + soft-deactivate used promo', async () => {
      // Percentage with maxDiscountAmount cap: 25% of 4000 = 1000 -> capped at 500 -> final 3500
      const valPct = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/promos/validate`)
        .set('X-Forwarded-For', nextIp())
        .send({ code: 'glam25', orderAmount: 4000 })
        .expect(200);
      expect(valPct.body.valid).toBe(true);
      expect(valPct.body.discountAmount).toBe(500);
      expect(valPct.body.finalAmount).toBe(3500);

      // Fixed discount: 400 off 2000 -> 1600
      const valFixed = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/promos/validate`)
        .set('X-Forwarded-For', nextIp())
        .send({ code: 'SAVE400', orderAmount: 2000 })
        .expect(200);
      expect(valFixed.body.discountAmount).toBe(400);
      expect(valFixed.body.finalAmount).toBe(1600);

      // minOrderAmount fail (1000 < 1500) -> 400 PROMO_MIN_ORDER_NOT_MET
      const minFail = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/promos/validate`)
        .set('X-Forwarded-For', nextIp())
        .send({ code: 'GLAM25', orderAmount: 1000 })
        .expect(400);
      expect(minFail.body.code).toBe('PROMO_MIN_ORDER_NOT_MET');

      // Expired fail -> 400 PROMO_EXPIRED
      const expFail = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/promos/validate`)
        .set('X-Forwarded-For', nextIp())
        .send({ code: 'EXPIRED10', orderAmount: 2000 })
        .expect(400);
      expect(expFail.body.code).toBe('PROMO_EXPIRED');

      // Branch mismatch fail (DHAONLY on branchA1) -> 400 PROMO_NOT_VALID_FOR_BRANCH
      const branchFail = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/promos/validate`)
        .set('X-Forwarded-For', nextIp())
        .send({ code: 'DHAONLY', orderAmount: 2000 })
        .expect(400);
      expect(branchFail.body.code).toBe('PROMO_NOT_VALID_FOR_BRANCH');

      // APP Booking redemption with GLAM25 on Haircut (2000 PKR, staffA1CommId 30% comm = 600):
      // 25% of 2000 = 500 -> finalTotalPrice = 1500 -> scaled commission = round(600 * 1500 / 2000) = 450!
      const appPromoBk = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffA1CommId,
          date: futureDay2,
          startTime: '10:00',
          promoCode: 'glam25',
        })
        .expect(201);
      expect(appPromoBk.body.discountAmount).toBe(500);
      expect(appPromoBk.body.totalPrice).toBe(1500);
      expect(appPromoBk.body.promoCodeId).toBe(pctPromoId);

      // Verify proportional commission scaling on owner view!
      const ownerView = await request(app.getHttpServer())
        .get(`/api/v1/owner/bookings/${appPromoBk.body.id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(ownerView.body.commissionTotal).toBe(450);

      // Customer 1 validating GLAM25 again -> 409 PROMO_CUSTOMER_LIMIT_REACHED (maxUsesPerCustomer=1)
      const limitFail = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/promos/validate`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ code: 'GLAM25', orderAmount: 2000 })
        .expect(409);
      expect(limitFail.body.code).toBe('PROMO_CUSTOMER_LIMIT_REACHED');

      // Walk-In redemption with SAVE400 on Haircut (2000 PKR, staffA1CommId 30%):
      // discount=400, totalPrice=1600, scaled commission = round(600 * 1600 / 2000) = 480!
      const walkInPromo = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          serviceIds: [svcHaircutId],
          staffId: staffA1CommId,
          date: futureDay2,
          startTime: '12:00',
          promoCode: 'SAVE400',
          customerName: 'Promo WalkIn Guest',
        })
        .expect(201);
      expect(walkInPromo.body.discountAmount).toBe(400);
      expect(walkInPromo.body.totalPrice).toBe(1600);
      expect(walkInPromo.body.commissionTotal).toBe(480);

      // Delete USED promo (SAVE400) -> soft-deactivated, NOT hard deleted!
      const delUsed = await request(app.getHttpServer())
        .delete(`/api/v1/owner/promos/${fixedPromoId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(delUsed.body.deleted).toBe(false);
      expect(delUsed.body.deactivated).toBe(true);

      const dbPromo = await prisma.promoCode.findUnique({ where: { id: fixedPromoId } });
      expect(dbPromo).not.toBeNull();
      expect(dbPromo!.isActive).toBe(false);
    });

    it('5.3 Concurrency Race Test (Promise.all): maxUses=1 hit by 3 parallel bookings -> strictly 1 succeeds (201) & 2 fail with 409 PROMO_EXHAUSTED', async () => {
      const pRace = await request(app.getHttpServer())
        .post('/api/v1/owner/promos')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          code: 'RACE1ONLY',
          title: 'First Come First Served',
          discountType: PromoDiscountType.FIXED,
          discountValue: 250,
          maxUses: 1,
          maxUsesPerCustomer: 5,
        })
        .expect(201);
      racePromoId = pRace.body.id;

      // 3 distinct non-overlapping slots & distinct staff so ONLY the promo maxUses=1 is contended!
      const results = await Promise.all([
        request(app.getHttpServer())
          .post('/api/v1/bookings')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${cust1Token}`)
          .send({
            branchId: branchA1Id,
            serviceIds: [svcBlowoutId],
            staffId: staffA1CommId,
            date: futureDay6,
            startTime: '09:30',
            promoCode: 'RACE1ONLY',
          }),
        request(app.getHttpServer())
          .post('/api/v1/bookings')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${cust2Token}`)
          .send({
            branchId: branchA1Id,
            serviceIds: [svcBlowoutId],
            staffId: staffA1HybridId,
            date: futureDay6,
            startTime: '11:00',
            promoCode: 'RACE1ONLY',
          }),
        request(app.getHttpServer())
          .post('/api/v1/owner/bookings/walk-in')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({
            branchId: branchA1Id,
            serviceIds: [svcBlowoutId],
            staffId: staffA1SalaryId,
            date: futureDay6,
            startTime: '13:00',
            promoCode: 'RACE1ONLY',
            customerName: 'Race WalkIn',
          }),
      ]);

      const successes = results.filter((r) => r.status === 201);
      const conflicts = results.filter((r) => r.status === 409);

      expect(successes.length).toBe(1);
      expect(conflicts.length).toBe(2);
      for (const c of conflicts) {
        expect(c.body.code).toBe('PROMO_EXHAUSTED');
      }

      const promoAfter = await prisma.promoCode.findUniqueOrThrow({ where: { id: racePromoId } });
      expect(promoAfter.usedCount).toBe(1);
    });
  });

  // =========================================================================
  // SECTION 6: BRANCH DAILY EXPENSES & SHOP CLOSE NET CASH
  // =========================================================================
  describe('6. Branch Daily Expenses & Shop Close Net Cash (branchA2 Clean Accounting)', () => {
    let cashExpId = '';
    let bankExpId = '';
    let voidedExpId = '';

    it('6.1 Expenses CRUD, void, double-void 409, cross-owner IDOR & exact daily-summary netCashInDrawer + netProfitAfterExpenses', async () => {
      // Seed exact today revenue on clean branchA2:
      // 1) Immediate walk-in CASH: Haircut 2000 (staffA2CommId 20% = 400 comm)
      await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA2Id,
          serviceIds: [svcHaircutId], // 2000
          staffId: staffA2CommId,
          startNow: true,
          paymentMethod: PaymentMethod.CASH,
          completeImmediately: true,
          customerName: 'DHA Cash Client',
          customerPhone: `+92321${String(runId).slice(-7)}`,
        })
        .expect(201);

      // 2) Immediate walk-in CARD with DHAONLY promo (-300): Blowout 1500 -> totalPrice 1200 (comm 20% = 240)
      const cardWalkIn = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA2Id,
          serviceIds: [svcBlowoutId], // 1500 - 300 = 1200
          staffId: staffA2CommId,
          startNow: true,
          paymentMethod: PaymentMethod.CARD,
          completeImmediately: true,
          promoCode: 'DHAONLY',
          customerName: 'DHA Card Client',
        })
        .expect(201);
      expect(cardWalkIn.body.totalPrice).toBe(1200);
      expect(cardWalkIn.body.discountAmount).toBe(300);
      expect(cardWalkIn.body.commissionTotal).toBe(240);

      // 3) Manual StaffWorkLog CASH on branchA2: 1000 (staffA2CommId 20% = 200 comm)
      await request(app.getHttpServer())
        .post(`/api/v1/owner/staff/${staffA2CommId}/work-logs`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          customServiceName: 'Express Brow Threading',
          amount: 1000,
          paymentMethod: PaymentMethod.CASH,
        })
        .expect(201);

      // Totals so far on branchA2 today:
      // totalRevenue = 2000 + 1200 + 1000 = 4200
      // cashTotal = 2000 + 1000 = 3000; cardTotal = 1200
      // totalStaffCommissionPayable = 400 + 240 + 200 = 840
      // netOwnerRevenue = 4200 - 840 = 3360

      // Cross-owner & customer RBAC on expenses -> 403
      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA2Id}/expenses`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ category: ExpenseCategory.SUPPLIES, title: 'Rival Expense', amount: 100 })
        .expect(403);

      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA2Id}/expenses`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ category: ExpenseCategory.SUPPLIES, title: 'Cust Expense', amount: 100 })
        .expect(403);

      // Record 3 expenses for today on branchA2
      const e1 = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA2Id}/expenses`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          category: ExpenseCategory.SUPPLIES,
          title: 'Shampoo & Toner Restock',
          amount: 500,
          paymentMethod: PaymentMethod.CASH,
        })
        .expect(201);
      cashExpId = e1.body.id;

      const e2 = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA2Id}/expenses`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          category: ExpenseCategory.UTILITIES,
          title: 'Electricity Bill Share',
          amount: 700,
          paymentMethod: PaymentMethod.BANK_TRANSFER,
        })
        .expect(201);
      bankExpId = e2.body.id;

      const e3 = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA2Id}/expenses`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          category: ExpenseCategory.OTHER,
          title: 'Duplicate Tea Entry',
          amount: 350,
          paymentMethod: PaymentMethod.CASH,
        })
        .expect(201);
      voidedExpId = e3.body.id;

      // Cross-owner void -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/expenses/${voidedExpId}/void`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ reason: 'Unauthorized void' })
        .expect(403);

      // Void e3 -> 200
      const voidRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/expenses/${voidedExpId}/void`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Entered twice by mistake' })
        .expect(200);
      expect(voidRes.body.isVoided).toBe(true);
      expect(voidRes.body.voidReason).toBe('Entered twice by mistake');

      // Double-void -> 409 EXPENSE_ALREADY_VOIDED
      const doubleVoid = await request(app.getHttpServer())
        .patch(`/api/v1/owner/expenses/${voidedExpId}/void`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: 'Again' })
        .expect(409);
      expect(doubleVoid.body.code).toBe('EXPENSE_ALREADY_VOIDED');

      // GET /owner/branches/:branchId/expenses (default excludes voided)
      const expList = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA2Id}/expenses?date=${todayKarachi}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(expList.body.total).toBe(2);
      expect(expList.body.summary).toEqual({
        totalExpenses: 1200,
        cashExpenses: 500,
        nonCashExpenses: 700,
        count: 2,
        byCategory: {
          SUPPLIES: 500,
          UTILITIES: 700,
        },
      });

      // includeVoided=true returns 3 items, while summary STILL excludes voided!
      const expWithVoided = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA2Id}/expenses?date=${todayKarachi}&includeVoided=true`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(expWithVoided.body.total).toBe(3);
      expect(expWithVoided.body.summary.totalExpenses).toBe(1200);

      // Verify GET /owner/branches/:branchId/daily-summary exact shop-close accounting!
      const daily = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA2Id}/daily-summary?date=${todayKarachi}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(daily.body.totals).toEqual({
        totalJobs: 3,
        totalRevenue: 4200,
        cashTotal: 3000,
        cardTotal: 1200,
        onlineTotal: 0,
        bankTransferTotal: 0,
        totalStaffCommissionPayable: 840,
        netOwnerRevenue: 3360,
        totalExpenses: 1200,
        cashExpenses: 500,
        expensesCount: 2,
        netCashInDrawer: 2500, // 3000 cashTotal - 500 cashExpenses
        netProfitAfterExpenses: 2160, // 3360 netOwnerRevenue - 1200 totalExpenses
      });
    });
  });

  // =========================================================================
  // SECTION 7: BUSINESS ANALYTICS, MONTHLY PAYROLL (JSON + CSV) & MULTI-BRANCH SCOPE
  // =========================================================================
  describe('7. Business Analytics, Monthly Payroll (JSON + CSV Injection Protection) & Multi-Branch Dashboard/Schedule Scope', () => {
    it('7.1 GET /owner/analytics verifies all-branches vs single-branch scope, unified revenue, discounts, expenses, netProfit, topServices, peakHours, byWeekday, clientRetention & staffLeaderboard', async () => {
      // Single-branch analytics on clean branchA2 (today)
      const single = await request(app.getHttpServer())
        .get(`/api/v1/owner/analytics?period=today&branchId=${branchA2Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(single.body.scope.branchId).toBe(branchA2Id);
      expect(single.body.scope.branchCount).toBe(1);
      expect(single.body.overview.fromBookings).toBe(3200); // 2000 + 1200
      expect(single.body.overview.fromWalkInLogs).toBe(1000);
      expect(single.body.overview.totalRevenue).toBe(4200);
      expect(single.body.overview.totalDiscounts).toBe(300);
      expect(single.body.overview.totalExpenses).toBe(1200);
      expect(single.body.overview.commissionPayable).toBe(840);
      expect(single.body.overview.netOwnerRevenue).toBe(3360);
      expect(single.body.overview.netProfitAfterExpenses).toBe(2160);
      expect(single.body.topServices.length).toBeGreaterThanOrEqual(3);
      expect(single.body.peakHours.length).toBe(24);
      expect(single.body.byWeekday.length).toBe(7);
      expect(single.body.clientRetention).toEqual(
        expect.objectContaining({
          uniqueClients: expect.any(Number),
          returningClients: expect.any(Number),
          newClients: expect.any(Number),
          retentionRatePct: expect.any(Number),
        }),
      );
      expect(single.body.staffLeaderboard.length).toBeGreaterThanOrEqual(2);
      expect(single.body.staffLeaderboard[0].staffId).toBe(staffA2CommId);
      expect(single.body.staffLeaderboard[0].revenueGenerated).toBe(4200);

      // All-branches analytics (branchId omitted -> aggregates branchA1 + branchA2)
      const allBranches = await request(app.getHttpServer())
        .get('/api/v1/owner/analytics?period=this_month')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(allBranches.body.scope.branchId).toBeNull();
      expect(allBranches.body.scope.branchCount).toBe(2);
      expect(allBranches.body.overview.totalRevenue).toBeGreaterThanOrEqual(
        single.body.overview.totalRevenue,
      );

      // Cross-owner IDOR & Customer RBAC -> 403
      await request(app.getHttpServer())
        .get(`/api/v1/owner/analytics?branchId=${branchB1Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get('/api/v1/owner/analytics')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(403);
    });

    it('7.2 GET /owner/payroll verifies JSON accounting (salary + booking & work-log commissions) AND CSV download with formula-injection neutralization', async () => {
      const currentMonth = todayKarachi.slice(0, 7); // YYYY-MM

      // JSON format scoped to branchA2
      const jsonRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/payroll?month=${currentMonth}&branchId=${branchA2Id}&format=json`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(jsonRes.body.scope.month).toBe(currentMonth);
      expect(jsonRes.body.scope.isFullMonth).toBe(true);
      expect(jsonRes.body.summary.totalStaff).toBe(2);
      expect(jsonRes.body.summary.totalBaseSalary).toBe(15000); // staffA2FormulaId HYBRID 15000, staffA2CommId 0
      expect(jsonRes.body.summary.totalCommissionEarned).toBe(840); // 400 + 240 + 200
      expect(jsonRes.body.summary.totalGrossPayable).toBe(15840);

      const commRow = jsonRes.body.staff.find((s: any) => s.staffId === staffA2CommId);
      expect(commRow.fromBookingsJobs).toBe(2);
      expect(commRow.fromManualLogsJobs).toBe(1);
      expect(commRow.completedJobs).toBe(3);
      expect(commRow.commissionEarned).toBe(840);
      expect(commRow.grossPayable).toBe(840);

      const formulaRow = jsonRes.body.staff.find((s: any) => s.staffId === staffA2FormulaId);
      expect(formulaRow.baseSalary).toBe(15000);
      expect(formulaRow.grossPayable).toBe(15000);

      // CSV format with Formula Injection security check!
      const csvRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/payroll?month=${currentMonth}&branchId=${branchA2Id}&format=csv`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(csvRes.headers['content-type']).toContain('text/csv');
      expect(csvRes.headers['content-disposition']).toContain('attachment; filename="payroll-');
      expect(csvRes.headers['content-disposition']).toContain('.csv"');

      const csvBody = csvRes.text;
      // Neutralized cells MUST be prefixed with leading single-quote (and quoted if containing commas/quotes)
      expect(csvBody).toContain("'=SUM(1,1)");
      expect(csvBody).toContain("'+HYPERLINK");
      // Raw un-neutralized formula cell MUST NOT appear right after comma
      expect(csvBody).not.toContain(',=SUM(1,1)');
      expect(csvBody).not.toContain(',+HYPERLINK');
    });

    it('7.3 Multi-branch vs single-branch ?branchId= scope on GET /owner/dashboard and GET /owner/schedule', async () => {
      // Dashboard all-branches (no branchId)
      const dashAll = await request(app.getHttpServer())
        .get('/api/v1/owner/dashboard')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(dashAll.body.scope).toEqual({
        branchId: null,
        branchCount: 2,
        allBranches: true,
      });
      expect(dashAll.body.branch).toBeNull();
      expect(dashAll.body.revenue.todayTotal).toBeGreaterThanOrEqual(4200);

      // Dashboard single-branch (?branchId=branchA2Id)
      const dashSingle = await request(app.getHttpServer())
        .get(`/api/v1/owner/dashboard?branchId=${branchA2Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(dashSingle.body.scope).toEqual({
        branchId: branchA2Id,
        branchCount: 1,
        allBranches: false,
      });
      expect(dashSingle.body.branch.id).toBe(branchA2Id);
      expect(dashSingle.body.revenue.todayTotal).toBe(4200);

      // Schedule all-branches vs single-branch
      const schedAll = await request(app.getHttpServer())
        .get(`/api/v1/owner/schedule?date=${todayKarachi}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(schedAll.body.scope).toEqual({
        branchId: null,
        branchCount: 2,
        allBranches: true,
      });
      expect(schedAll.body.branch).toBeNull();

      const schedSingle = await request(app.getHttpServer())
        .get(`/api/v1/owner/schedule?date=${todayKarachi}&branchId=${branchA2Id}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(schedSingle.body.scope).toEqual({
        branchId: branchA2Id,
        branchCount: 1,
        allBranches: false,
      });
      expect(schedSingle.body.branch.id).toBe(branchA2Id);
      expect(schedSingle.body.summary.completed).toBe(2);
    });
  });

  // =========================================================================
  // SECTION 8: USER SETTINGS, LEGAL DOCUMENTS & OWNER ACCOUNT DELETION SAFETY
  // =========================================================================
  describe('8. User Settings, Legal Documents & Owner Account Deletion Safety', () => {
    it('8.1 GET/PATCH /users/settings works for OWNER & CUSTOMER with exact defaults, persistence, 400 & 401 guards', async () => {
      // Unauthenticated -> 401
      await request(app.getHttpServer())
        .get('/api/v1/users/settings')
        .set('X-Forwarded-For', nextIp())
        .expect(401);

      // OWNER defaults
      const ownerDef = await request(app.getHttpServer())
        .get('/api/v1/users/settings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(ownerDef.body).toEqual(
        expect.objectContaining({
          pushNotificationsEnabled: true,
          promotionalEmailsEnabled: false,
          hasPassword: true,
          email: ownerAEmail,
          role: 'OWNER',
        }),
      );

      // CUSTOMER defaults
      const custDef = await request(app.getHttpServer())
        .get('/api/v1/users/settings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(custDef.body.pushNotificationsEnabled).toBe(true);
      expect(custDef.body.promotionalEmailsEnabled).toBe(false);
      expect(custDef.body.role).toBe('CUSTOMER');

      // Toggle settings for OWNER
      const ownerUpdated = await request(app.getHttpServer())
        .patch('/api/v1/users/settings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ pushNotificationsEnabled: false, promotionalEmailsEnabled: true })
        .expect(200);
      expect(ownerUpdated.body.pushNotificationsEnabled).toBe(false);
      expect(ownerUpdated.body.promotionalEmailsEnabled).toBe(true);

      // Verify persistence on re-fetch
      const ownerRefetch = await request(app.getHttpServer())
        .get('/api/v1/users/settings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(ownerRefetch.body.pushNotificationsEnabled).toBe(false);
      expect(ownerRefetch.body.promotionalEmailsEnabled).toBe(true);

      // Toggle settings for CUSTOMER
      const custUpdated = await request(app.getHttpServer())
        .patch('/api/v1/users/settings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ promotionalEmailsEnabled: true })
        .expect(200);
      expect(custUpdated.body.pushNotificationsEnabled).toBe(true);
      expect(custUpdated.body.promotionalEmailsEnabled).toBe(true);

      // Validation error (non-boolean) -> 400
      await request(app.getHttpServer())
        .patch('/api/v1/users/settings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ pushNotificationsEnabled: 'yes' })
        .expect(400);
    });

    it('8.2 Public GET /legal, /legal/privacy-policy, /legal/terms-of-service & Admin PUT /admin/legal/:slug (with restoration)', async () => {
      // Public GET /legal
      const listRes = await request(app.getHttpServer())
        .get('/api/v1/legal')
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(Array.isArray(listRes.body.documents)).toBe(true);
      const slugs = listRes.body.documents.map((d: any) => d.slug);
      expect(slugs).toContain('privacy-policy');
      expect(slugs).toContain('terms-of-service');

      // Public GET /legal/privacy-policy
      const ppRes = await request(app.getHttpServer())
        .get('/api/v1/legal/privacy-policy')
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(ppRes.body.slug).toBe('privacy-policy');
      expect(ppRes.body.content).toContain('support@beautie4u.com');

      // Save original for clean restore
      originalPrivacyDoc = {
        title: ppRes.body.title,
        version: ppRes.body.version,
        content: ppRes.body.content,
        effectiveDate: ppRes.body.effectiveDate,
      };

      // Public GET /legal/terms-of-service
      const tosRes = await request(app.getHttpServer())
        .get('/api/v1/legal/terms-of-service')
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(tosRes.body.slug).toBe('terms-of-service');
      expect(tosRes.body.content).toContain('support@beautie4u.com');

      // RBAC: unauthenticated -> 401; OWNER -> 403; CUSTOMER -> 403
      await request(app.getHttpServer())
        .put('/api/v1/admin/legal/privacy-policy')
        .set('X-Forwarded-For', nextIp())
        .send({
          title: 'Privacy Policy',
          version: '9.9.9',
          content: '# Unauthorized update attempt content that is long enough',
        })
        .expect(401);

      await request(app.getHttpServer())
        .put('/api/v1/admin/legal/privacy-policy')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          title: 'Privacy Policy',
          version: '9.9.9',
          content: '# Owner unauthorized update attempt content that is long enough',
        })
        .expect(403);

      await request(app.getHttpServer())
        .put('/api/v1/admin/legal/privacy-policy')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          title: 'Privacy Policy',
          version: '9.9.9',
          content: '# Customer unauthorized update attempt content that is long enough',
        })
        .expect(403);

      // Invalid slug -> 400 INVALID_LEGAL_DOCUMENT
      const badSlug = await request(app.getHttpServer())
        .put('/api/v1/admin/legal/cookie-policy')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          title: 'Cookie Policy',
          version: '1.0.0',
          content: '# Cookie Policy content long enough for validation pass',
        })
        .expect(400);
      expect(badSlug.body.code).toBe('INVALID_LEGAL_DOCUMENT');

      // Admin updates privacy-policy -> 200
      const updatedPP = await request(app.getHttpServer())
        .put('/api/v1/admin/legal/privacy-policy')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          title: 'Privacy Policy (QA Test)',
          version: '1.1.0-qa',
          content:
            '# Beauty4U Privacy Policy (QA)\n\nTemporary QA update. Contact support@beautie4u.com for questions.',
        })
        .expect(200);
      expect(updatedPP.body.version).toBe('1.1.0-qa');

      // Public reflects updated version
      const ppAfter = await request(app.getHttpServer())
        .get('/api/v1/legal/privacy-policy')
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(ppAfter.body.version).toBe('1.1.0-qa');

      // Restore original immediately
      const restored = await request(app.getHttpServer())
        .put('/api/v1/admin/legal/privacy-policy')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send(originalPrivacyDoc)
        .expect(200);
      expect(restored.body.version).toBe(originalPrivacyDoc.version);
      originalPrivacyDoc = null;
    });

    it('8.3 DELETE /users/me for OWNER blocks with 409 OWNER_HAS_UPCOMING_BOOKINGS when active upcoming booking exists, then deletes cleanly (200, zero FK 500) after cancellation', async () => {
      // Setup ownerDel with Brand, Approved Branch, Service, Staff, Holiday, Promo, Client, Expense & Upcoming CONFIRMED Booking
      const delLogoId = await seedMediaAsset(ownerDelId, MediaPurpose.BRAND_LOGO);
      const delBrand = await prisma.brand.create({
        data: {
          ownerId: ownerDelId,
          name: `OwnerDel Studio ${runId}`,
          logoId: delLogoId,
          isTrusted: true,
          currency: 'PKR',
        },
      });
      const delBranchId = await createApprovedBranchDirect({
        brandId: delBrand.id,
        name: 'Del Branch',
        cityId: karachiCityId,
      });

      const delSvc = await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerDelToken}`)
        .send({ categoryId: rootCatId, name: 'Del Haircut', price: 1200, durationMin: 30 })
        .expect(201);

      const delStaff = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerDelToken}`)
        .send({
          branchId: delBranchId,
          fullName: 'Del Stylist',
          title: 'Stylist',
          phone: '+923001110008',
          earningType: EarningType.COMMISSION,
          defaultCommissionPercent: 20,
          services: [{ serviceId: delSvc.body.id, commissionPercent: 20 }],
        })
        .expect(201);

      // Add Sprint 4 child records (holiday, promo, client, expense) to stress-test FK cascade safety!
      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${delBranchId}/holidays`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerDelToken}`)
        .send({ date: futureDay7, isFullDay: true, reason: 'Del Holiday' })
        .expect(201);

      await request(app.getHttpServer())
        .post('/api/v1/owner/promos')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerDelToken}`)
        .send({
          code: 'DELPROMO',
          title: 'Del Promo',
          discountType: PromoDiscountType.FIXED,
          discountValue: 100,
        })
        .expect(201);

      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${delBranchId}/expenses`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerDelToken}`)
        .send({ category: ExpenseCategory.SUPPLIES, title: 'Del Supplies', amount: 250 })
        .expect(201);

      // Create upcoming CONFIRMED walk-in booking on futureDay2
      const upcomingBk = await request(app.getHttpServer())
        .post('/api/v1/owner/bookings/walk-in')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerDelToken}`)
        .send({
          branchId: delBranchId,
          serviceIds: [delSvc.body.id],
          staffId: delStaff.body.id,
          date: futureDay2,
          startTime: '14:00',
          customerName: 'Upcoming Client',
          customerPhone: `+92311${String(runId).slice(-7)}`,
        })
        .expect(201);

      // Attempt DELETE /users/me with active upcoming booking -> 409 OWNER_HAS_UPCOMING_BOOKINGS!
      const blockedDel = await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerDelToken}`)
        .send({ password: 'OwnerPass123!' })
        .expect(409);
      expect(blockedDel.body.code).toBe('OWNER_HAS_UPCOMING_BOOKINGS');

      // Cancel upcoming booking
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${upcomingBk.body.id}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerDelToken}`)
        .send({ reason: 'Closing salon permanently' })
        .expect(200);

      // Retry DELETE /users/me -> 200 OK with ZERO FK 500 errors!
      const deletedRes = await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerDelToken}`)
        .send({ password: 'OwnerPass123!' })
        .expect(200);
      expect(deletedRes.body.message).toBe('Account permanently deleted');

      // Verify user & brand are completely gone from DB
      const [userGone, brandGone] = await Promise.all([
        prisma.user.findUnique({ where: { id: ownerDelId } }),
        prisma.brand.findUnique({ where: { id: delBrand.id } }),
      ]);
      expect(userGone).toBeNull();
      expect(brandGone).toBeNull();
      ownerDelId = '';
    });
  });
});
