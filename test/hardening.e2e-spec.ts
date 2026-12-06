import { ValidationPipe, VersioningType } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BranchStatus,
  DevicePlatform,
  EarningType,
  PromoDiscountType,
  SalonType,
  Weekday,
} from '@prisma/client';
import cookieParser from 'cookie-parser';
import { createHmac } from 'crypto';
import helmet from 'helmet';
import { performance } from 'perf_hooks';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import { addDaysToDateString, getLocalDateString } from '../src/common/utils/time.util';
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

describe('Production Security & Scalability Hardening — Regression E2E Suite', () => {
  jest.setTimeout(90000);

  let app: NestExpressApplication;
  let prisma: PrismaService;
  let redis: RedisService;

  const runId = Date.now();
  const otpSecret =
    process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

  const ownerEmail = `hardening_owner_${runId}@example.com`;
  const customerEmail = `hardening_cust_${runId}@example.com`;

  let ownerToken = '';
  let ownerId = '';
  let customerToken = '';
  let customerId = '';

  let karachiCityId = '';
  let rootCatId = '';
  let brandId = '';
  let branchId = '';
  let serviceId = '';
  let staff1Id = '';
  let staff2Id = '';
  let staff3Id = '';
  let formulaStaffId = '';
  let promoCode = '';

  let todayKarachi = '';
  let futureDay = '';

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
          dateOfBirth: '1996-04-12',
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

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(MailService)
      .useValue({ sendOtp: jest.fn().mockResolvedValue(undefined) })
      .compile();

    // Mirror src/main.ts bodyParser configuration 1-to-1
    app = moduleFixture.createNestApplication<NestExpressApplication>({
      bodyParser: false,
    });
    app.useBodyParser('json', { limit: '256kb' });
    app.useBodyParser('urlencoded', { extended: true, limit: '100kb' });
    app.set('trust proxy', 1);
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

    todayKarachi = getLocalDateString(new Date(), 'Asia/Karachi');
    futureDay = addDaysToDateString(todayKarachi, 3);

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

    const owner = await registerAndVerify(ownerEmail, 'Hardening Owner', 'OWNER', 'OwnerPass123!');
    ownerToken = owner.token;
    ownerId = owner.userId;

    const customer = await registerAndVerify(
      customerEmail,
      'Hardening Customer',
      'CUSTOMER',
      'CustPass123!',
      `0309${String(runId).slice(-7)}`,
    );
    customerToken = customer.token;
    customerId = customer.userId;

    const brand = await prisma.brand.create({
      data: {
        ownerId,
        name: `Hardening Salon ${runId}`,
      },
    });
    brandId = brand.id;

    const branch = await prisma.branch.create({
      data: {
        brandId,
        name: 'Clifton Hardening Branch',
        status: BranchStatus.APPROVED,
        type: SalonType.LADIES,
        cityId: karachiCityId,
        addressLine: 'Block 5 Clifton, Karachi',
        phone: '+923001119999',
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        approvedAt: new Date(),
        hours: {
          create: ALL_WEEKDAYS.map((day) => ({
            day,
            opensAtMin: 9 * 60,
            closesAtMin: 21 * 60,
          })),
        },
      },
    });
    branchId = branch.id;

    const svcRes = await request(app.getHttpServer())
      .post('/api/v1/owner/services')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        categoryId: rootCatId,
        name: 'Hardening Signature Cut',
        price: 2000,
        durationMin: 60,
      })
      .expect(201);
    serviceId = svcRes.body.id;

    // Create 3 online staff members for the cross-staff promo concurrency race
    const createStaff = async (name: string, phoneSuffix: string) => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          branchId,
          fullName: name,
          title: 'Senior Stylist',
          phone: `+92300999${phoneSuffix}`,
          earningType: EarningType.COMMISSION,
          defaultCommissionPercent: 20,
          services: [{ serviceId, commissionPercent: 20 }],
        })
        .expect(201);
      return res.body.id as string;
    };

    staff1Id = await createStaff('Race Stylist One', '0001');
    staff2Id = await createStaff('Race Stylist Two', '0002');
    staff3Id = await createStaff('Race Stylist Three', '0003');

    // Seed a staff member whose name has a leading space + formula (" =1+1")
    // directly in Prisma so DTO trimming doesn't mask sanitizeCsvCell() behavior
    const formulaStaff = await prisma.staff.create({
      data: {
        brandId,
        branchId,
        fullName: ' =1+1',
        title: 'Formula Tester',
        phone: '+923009990004',
        earningType: EarningType.SALARY,
        baseSalary: 15000,
        isOnline: false,
      },
    });
    formulaStaffId = formulaStaff.id;

    // Create promo code with maxUsesPerCustomer = 1, maxTotalUses = 10
    promoCode = `RACE${String(runId).slice(-6)}`;
    await request(app.getHttpServer())
      .post('/api/v1/owner/promos')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        code: promoCode,
        title: 'Single Use Per Customer Race Promo',
        discountType: PromoDiscountType.FIXED,
        discountValue: 300,
        minOrderAmount: 1000,
        maxUses: 10,
        maxUsesPerCustomer: 1,
      })
      .expect(201);
  });

  afterAll(async () => {
    try {
      if (brandId) {
        await prisma.brand.deleteMany({ where: { id: brandId } });
      }
      const userIds = [ownerId, customerId].filter(Boolean);
      if (userIds.length > 0) {
        await prisma.deviceToken.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
      await prisma.otpCode.deleteMany({
        where: { email: { in: [ownerEmail, customerEmail] } },
      });
    } finally {
      if (app) {
        await app.close();
      }
    }
  });

  it('1. Rejects > 366-day custom date ranges on GET /owner/analytics and GET /owner/payroll with 400 DATE_RANGE_TOO_LARGE', async () => {
    const analyticsRes = await request(app.getHttpServer())
      .get('/api/v1/owner/analytics?period=custom&from=2024-01-01&to=2026-01-01')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(400);
    expect(analyticsRes.body.code).toBe('DATE_RANGE_TOO_LARGE');

    const payrollRes = await request(app.getHttpServer())
      .get('/api/v1/owner/payroll?from=2024-01-01&to=2026-01-01')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(400);
    expect(payrollRes.body.code).toBe('DATE_RANGE_TOO_LARGE');
  });

  it('2. Neutralizes leading-space CSV formula injection (" =1+1" -> "\' =1+1") in GET /owner/payroll?format=csv', async () => {
    const csvRes = await request(app.getHttpServer())
      .get('/api/v1/owner/payroll?format=csv')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    expect(csvRes.headers['content-type']).toContain('text/csv');
    const lines = (csvRes.text as string).split(/\r?\n/).filter(Boolean);
    const formulaRow = lines.find((line) => line.includes(formulaStaffId));
    expect(formulaRow).toBeDefined();
    // Cell must be prefixed with a single quote so spreadsheet engines cannot execute it
    expect(formulaRow).toContain(`' =1+1`);
    // Ensure unescaped ", =1+1," does NOT appear
    expect(formulaRow).not.toContain(', =1+1,');
  });

  it('3. Rejects pagination ?page=1001 with 400 across paginated endpoints', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/salons/explore?page=1001')
      .set('X-Forwarded-For', nextIp())
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/v1/owner/bookings?page=1001')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/v1/notifications?page=1001')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(400);
  });

  it('4. Rejects oversized JSON payloads (> 256kb) with 413 Payload Too Large', async () => {
    const hugePayload = {
      notes: 'A'.repeat(300 * 1024), // ~300 KB > 256 KB limit
    };

    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', nextIp())
      .set('Content-Type', 'application/json')
      .send(hugePayload);

    expect(res.status).toBe(413);
  });

  it('5. Enforces promo maxUsesPerCustomer=1 atomically under 3 parallel POST /bookings against DIFFERENT staff (1x 201, 2x 409)', async () => {
    const staffIds = [staff1Id, staff2Id, staff3Id];

    const responses = await Promise.all(
      staffIds.map((staffId, idx) =>
        request(app.getHttpServer())
          .post('/api/v1/bookings')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${customerToken}`)
          .send({
            branchId,
            serviceIds: [serviceId],
            staffId,
            date: futureDay,
            startTime: `${10 + idx}:00`,
            promoCode,
          }),
      ),
    );

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409, 409]);

    const conflicts = responses.filter((r) => r.status === 409);
    for (const c of conflicts) {
      expect(c.body.code).toBe('PROMO_CUSTOMER_LIMIT_REACHED');
    }

    // Verify DB promo usedCount === 1
    const promo = await prisma.promoCode.findFirst({
      where: { brandId, code: promoCode },
      select: { usedCount: true },
    });
    expect(promo?.usedCount).toBe(1);
  });

  it('6. Caps push notification device tokens at strictly 10 per user when registering 12 tokens', async () => {
    const tokens = Array.from(
      { length: 12 },
      (_, idx) => `fcm_hardening_token_${runId}_${String(idx + 1).padStart(2, '0')}`,
    );

    for (const token of tokens) {
      await request(app.getHttpServer())
        .post('/api/v1/notifications/device-token')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          token,
          platform: DevicePlatform.ANDROID,
        })
        .expect(201);
    }

    const stored = await prisma.deviceToken.findMany({
      where: { userId: customerId },
      orderBy: { createdAt: 'asc' },
      select: { token: true },
    });

    expect(stored.length).toBe(10);
    // The 2 oldest tokens should have been evicted
    const storedSet = new Set(stored.map((s) => s.token));
    expect(storedSet.has(tokens[0])).toBe(false);
    expect(storedSet.has(tokens[1])).toBe(false);
    expect(storedSet.has(tokens[11])).toBe(true);
  });

  it('7. Latency SLA sanity (< 500ms locally) on dashboard, revenue, analytics, payroll, slots, and owner/bookings', async () => {
    const measure = async (
      label: string,
      path: string,
      authToken?: string,
    ): Promise<{ label: string; ms: number }> => {
      const t0 = performance.now();
      const req = request(app.getHttpServer()).get(path).set('X-Forwarded-For', nextIp());
      if (authToken) {
        req.set('Authorization', `Bearer ${authToken}`);
      }
      await req.expect(200);
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      return { label, ms };
    };

    const results = [
      await measure('GET /owner/dashboard', '/api/v1/owner/dashboard', ownerToken),
      await measure('GET /owner/revenue', '/api/v1/owner/revenue', ownerToken),
      await measure('GET /owner/analytics', '/api/v1/owner/analytics', ownerToken),
      await measure('GET /owner/payroll', '/api/v1/owner/payroll', ownerToken),
      await measure(
        'GET /salons/:branchId/slots',
        `/api/v1/salons/${branchId}/slots?date=${futureDay}&serviceIds=${serviceId}`,
      ),
      await measure('GET /owner/bookings', '/api/v1/owner/bookings', ownerToken),
    ];

    console.log('\n[Hardening Latency SLA Report (ms)]:', JSON.stringify(results));

    for (const r of results) {
      expect(r.ms).toBeLessThan(500);
    }
  });
});
