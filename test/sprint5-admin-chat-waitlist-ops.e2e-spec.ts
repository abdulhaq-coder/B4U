import { DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BookingStatus,
  BranchStatus,
  EarningType,
  MediaPurpose,
  NotificationType,
  PostStatus,
  Role,
  SalonType,
  SupportTicketCategory,
  SupportTicketPriority,
  SupportTicketStatus,
  UserStatus,
  WaitlistStatus,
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
  localDateTimeToUtc,
} from '../src/common/utils/time.util';
import { MailService } from '../src/modules/mail/mail.service';
import { MediaCleanupService } from '../src/modules/media/media-cleanup.service';
import { MediaService } from '../src/modules/media/media.service';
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

describe('Sprint 5 — Taxonomy, Platform Admin, Support, Real-Time Chat, Instant Book Now, Policies, Waitlist & Production Ops E2E Audit', () => {
  jest.setTimeout(120000);

  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  let mediaService: MediaService;
  let mediaCleanupService: MediaCleanupService;

  const runId = Date.now();
  const otpSecret =
    process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

  const ownerAEmail = `s5_ownera_${runId}@example.com`;
  const ownerBEmail = `s5_ownerb_${runId}@example.com`;
  const ownerRaceEmail = `s5_ownerrace_${runId}@example.com`;
  const cust1Email = `s5_cust1_${runId}@example.com`;
  const cust2Email = `s5_cust2_${runId}@example.com`;
  const custSuspendEmail = `s5_custsusp_${runId}@example.com`;
  const secondAdminEmail = `s5_admin2_${runId}@example.com`;

  let adminToken = '';
  let adminId = '';
  let secondAdminId = '';

  let ownerAToken = '';
  let ownerAId = '';
  let ownerBToken = '';
  let ownerBId = '';
  let ownerRaceToken = '';
  let ownerRaceId = '';

  let cust1Token = '';
  let cust1Id = '';
  let cust1Phone = '';
  let cust2Token = '';
  let cust2Id = '';
  let cust2Phone = '';
  let custSuspendToken = '';
  let custSuspendId = '';

  let karachiCityId = '';
  let rootCatId = '';

  // Brand A (Owner A): 3 approved taxonomy branches (LADIES, GENTS, UNISEX) + 1 DRAFT + 1 policy branch
  let brandAId = '';
  let branchWomenId = ''; // LADIES, open 24h, featured, online staff
  let branchMenId = ''; // GENTS, open 24h, featured, online staff
  let branchUnisexId = ''; // UNISEX, open 24h, featured, online staff
  let branchDraftId = ''; // DRAFT (never bookable/chatable/suspendable)
  let branchPolicyId = ''; // LADIES, dedicated for custom booking policies & waitlist tests
  let branchClosedTodayId = ''; // LADIES, closed today (for available-now exclusion)
  let branchHolidayTodayId = ''; // GENTS, full-day holiday today (for available-now exclusion)
  let branchNoOnlineStaffId = ''; // UNISEX, only offline staff (for available-now exclusion)

  let svcA60Id = ''; // 60 min service on Brand A
  let svcA30Id = ''; // 30 min service on Brand A
  let staffWomenId = '';
  let staffMenId = '';
  let staffUnisexId = '';
  let staffPolicyId = '';

  // Brand B (Owner B): Cross-tenant IDOR target
  let brandBId = '';
  let branchB1Id = '';
  let svcB1Id = '';
  let staffB1Id = '';

  // Brand Race (Owner Race): branchLimit = 2, 1 existing branch
  let brandRaceId = '';

  // Posts created for taxonomy & gender filter checks
  const createdPostIds: string[] = [];
  // Cities created by admin tests (for cleanup)
  const createdCityIds: string[] = [];
  // Audit log targetIds created during tests (for cleanup)
  const createdAuditTargetIds: string[] = [];

  // Dynamic dates in Asia/Karachi
  let todayKarachi = '';
  let futureDay1 = '';
  let futureDay2 = '';
  let futureDay3 = '';
  let futureDay4 = '';
  let futureDay5 = '';
  let futureDay6 = '';
  let futureDay7 = '';
  let futureDay15 = '';
  let pastDay = '';

  // Shared bookings created for support ticket IDOR
  let cust1BookingId = '';

  let ipCounter = 1;
  const nextIp = () => {
    ipCounter += 1;
    const third = Math.floor(ipCounter / 250) % 250;
    const fourth = (ipCounter % 250) + 1;
    return `10.77.${third}.${fourth}`;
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

    const code = '357913';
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

  const seedMediaAsset = async (
    ownerId: string,
    purpose: MediaPurpose,
    opts?: {
      usedBy?: string | null;
      createdAt?: Date;
      confirmedAt?: Date | null;
      mimeType?: string;
    },
  ) => {
    const ext = purpose === MediaPurpose.POST_VIDEO ? 'mp4' : 'webp';
    const asset = await prisma.mediaAsset.create({
      data: {
        ownerId,
        purpose,
        key: `${purpose.toLowerCase()}/${ownerId}/s5-${randomUUID()}.${ext}`,
        mimeType:
          opts?.mimeType ?? (purpose === MediaPurpose.POST_VIDEO ? 'video/mp4' : 'image/webp'),
        width: 800,
        height: 600,
        sizeBytes: 38_000,
        confirmedAt: opts?.confirmedAt === undefined ? new Date() : opts.confirmedAt,
        usedBy: opts?.usedBy ?? null,
        ...(opts?.createdAt ? { createdAt: opts.createdAt } : {}),
      },
    });
    return asset;
  };

  const createBranchDirect = async (input: {
    brandId: string;
    ownerId: string;
    name: string;
    type: SalonType;
    status?: BranchStatus;
    isFeatured?: boolean;
    lat?: number;
    lng?: number;
    open24h?: boolean;
    excludeWeekday?: Weekday;
  }) => {
    const cover = await seedMediaAsset(input.ownerId, MediaPurpose.BRANCH_IMAGE);
    const openDays = input.excludeWeekday
      ? ALL_WEEKDAYS.filter((d) => d !== input.excludeWeekday)
      : ALL_WEEKDAYS;

    const branch = await prisma.branch.create({
      data: {
        brandId: input.brandId,
        name: input.name,
        status: input.status ?? BranchStatus.APPROVED,
        approvedAt: (input.status ?? BranchStatus.APPROVED) === BranchStatus.APPROVED ? new Date() : null,
        type: input.type,
        isFeatured: input.isFeatured ?? false,
        cityId: karachiCityId,
        addressLine: `Plot ${Math.floor(Math.random() * 90 + 10)}, Clifton Block 5, Karachi`,
        phone: '+923001112233',
        latitude: input.lat ?? 24.8138,
        longitude: input.lng ?? 67.0301,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        images: { create: { mediaId: cover.id, sortOrder: 0 } },
        hours: {
          create: openDays.map((day) => ({
            day,
            opensAtMin: input.open24h ? 0 : 9 * 60,
            closesAtMin: input.open24h ? 24 * 60 : 21 * 60,
          })),
        },
      },
    });

    await prisma.mediaAsset.update({
      where: { id: cover.id },
      data: { usedBy: `BRANCH:${branch.id}` },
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
    mediaService = app.get<MediaService>(MediaService);
    mediaCleanupService = app.get<MediaCleanupService>(MediaCleanupService);

    const now = new Date();
    todayKarachi = getLocalDateString(now, 'Asia/Karachi');
    pastDay = addDaysToDateString(todayKarachi, -2);
    futureDay1 = addDaysToDateString(todayKarachi, 1);
    futureDay2 = addDaysToDateString(todayKarachi, 2);
    futureDay3 = addDaysToDateString(todayKarachi, 3);
    futureDay4 = addDaysToDateString(todayKarachi, 4);
    futureDay5 = addDaysToDateString(todayKarachi, 5);
    futureDay6 = addDaysToDateString(todayKarachi, 6);
    futureDay7 = addDaysToDateString(todayKarachi, 7);
    futureDay15 = addDaysToDateString(todayKarachi, 15);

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
    adminId = adminLogin.body.user.id;

    // Create a second temporary ADMIN directly in DB to verify admin-cannot-suspend-another-admin
    const secondAdmin = await prisma.user.create({
      data: {
        email: secondAdminEmail,
        fullName: 'Secondary QA Admin',
        role: Role.ADMIN,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        profileCompletedAt: new Date(),
        termsAcceptedAt: new Date(),
        termsVersion: '1.0',
      },
    });
    secondAdminId = secondAdmin.id;

    // Register test owners & customers
    const oa = await registerAndVerify(ownerAEmail, 'Areeba Owner Alpha', 'OWNER', 'OwnerPass123!');
    ownerAToken = oa.token;
    ownerAId = oa.userId;

    const ob = await registerAndVerify(ownerBEmail, 'Hamza Owner Beta', 'OWNER', 'OwnerPass123!');
    ownerBToken = ob.token;
    ownerBId = ob.userId;

    const or = await registerAndVerify(ownerRaceEmail, 'Tariq Owner Race', 'OWNER', 'OwnerPass123!');
    ownerRaceToken = or.token;
    ownerRaceId = or.userId;

    cust1Phone = `0311${String(runId).slice(-7)}`;
    const c1 = await registerAndVerify(
      cust1Email,
      'Zoya Customer One',
      'CUSTOMER',
      'CustPass123!',
      cust1Phone,
    );
    cust1Token = c1.token;
    cust1Id = c1.userId;

    cust2Phone = `0312${String(runId).slice(-7)}`;
    const c2 = await registerAndVerify(
      cust2Email,
      'Hina Customer Two',
      'CUSTOMER',
      'CustPass123!',
      cust2Phone,
    );
    cust2Token = c2.token;
    cust2Id = c2.userId;

    const cs = await registerAndVerify(
      custSuspendEmail,
      'Sadia Suspend Target',
      'CUSTOMER',
      'CustPass123!',
      `0313${String(runId).slice(-7)}`,
    );
    custSuspendToken = cs.token;
    custSuspendId = cs.userId;

    // Seed Brand A (high branchLimit for multi-branch test suite)
    const brandALogo = await seedMediaAsset(ownerAId, MediaPurpose.BRAND_LOGO);
    const brandA = await prisma.brand.create({
      data: {
        ownerId: ownerAId,
        name: `Sprint5 Luxe ${runId}`,
        logoId: brandALogo.id,
        isTrusted: true,
        branchLimit: 15,
        currency: 'PKR',
        verifiedAt: new Date(),
      },
    });
    brandAId = brandA.id;
    await prisma.mediaAsset.update({
      where: { id: brandALogo.id },
      data: { usedBy: `BRAND:${brandAId}` },
    });

    const todayWeekday = getWeekdayForDateString(todayKarachi);

    // Create 3 taxonomy branches (open 24h so INSTANT Book Now works reliably at any clock hour!)
    branchWomenId = await createBranchDirect({
      brandId: brandAId,
      ownerId: ownerAId,
      name: `S5 Women Parlour ${runId}`,
      type: SalonType.LADIES,
      isFeatured: true,
      lat: 24.8138,
      lng: 67.0301,
      open24h: true,
    });
    branchMenId = await createBranchDirect({
      brandId: brandAId,
      ownerId: ownerAId,
      name: `S5 Men Salon ${runId}`,
      type: SalonType.GENTS,
      isFeatured: true,
      lat: 24.8145,
      lng: 67.0312,
      open24h: true,
    });
    branchUnisexId = await createBranchDirect({
      brandId: brandAId,
      ownerId: ownerAId,
      name: `S5 Unisex Studio ${runId}`,
      type: SalonType.UNISEX,
      isFeatured: true,
      lat: 24.8152,
      lng: 67.0323,
      open24h: true,
    });
    branchDraftId = await createBranchDirect({
      brandId: brandAId,
      ownerId: ownerAId,
      name: `S5 Draft Branch ${runId}`,
      type: SalonType.LADIES,
      status: BranchStatus.DRAFT,
      open24h: false,
    });
    branchPolicyId = await createBranchDirect({
      brandId: brandAId,
      ownerId: ownerAId,
      name: `S5 Policy Branch ${runId}`,
      type: SalonType.LADIES,
      lat: 24.8201,
      lng: 67.0401,
      open24h: false,
    });
    branchClosedTodayId = await createBranchDirect({
      brandId: brandAId,
      ownerId: ownerAId,
      name: `S5 ClosedToday ${runId}`,
      type: SalonType.LADIES,
      lat: 24.814,
      lng: 67.0305,
      open24h: true,
      excludeWeekday: todayWeekday,
    });
    branchHolidayTodayId = await createBranchDirect({
      brandId: brandAId,
      ownerId: ownerAId,
      name: `S5 HolidayToday ${runId}`,
      type: SalonType.GENTS,
      lat: 24.8141,
      lng: 67.0306,
      open24h: true,
    });
    await prisma.branchHoliday.create({
      data: {
        brandId: brandAId,
        branchId: branchHolidayTodayId,
        date: todayKarachi,
        isFullDay: true,
        reason: 'Annual maintenance closure',
      },
    });
    branchNoOnlineStaffId = await createBranchDirect({
      brandId: brandAId,
      ownerId: ownerAId,
      name: `S5 OfflineStaff ${runId}`,
      type: SalonType.UNISEX,
      lat: 24.8142,
      lng: 67.0307,
      open24h: true,
    });

    // Brand A Services
    const svc60Res = await request(app.getHttpServer())
      .post('/api/v1/owner/services')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        name: 'Signature Cut & Styling',
        categoryId: rootCatId,
        price: 2500,
        durationMin: 60,
      })
      .expect(201);
    svcA60Id = svc60Res.body.id;

    const svc30Res = await request(app.getHttpServer())
      .post('/api/v1/owner/services')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        name: 'Express Blowdry',
        categoryId: rootCatId,
        price: 1200,
        durationMin: 30,
      })
      .expect(201);
    svcA30Id = svc30Res.body.id;

    // Brand A Staff (online on taxonomy/policy/closed/holiday branches; offline on branchNoOnlineStaffId)
    let staffPhoneSeq = 10;
    const createStaff = async (branchId: string, fullName: string, isOnline = true) => {
      staffPhoneSeq += 1;
      const res = await request(app.getHttpServer())
        .post('/api/v1/owner/staff')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId,
          fullName,
          title: 'Senior Stylist',
          phone: `+9230011100${staffPhoneSeq}`,
          earningType: EarningType.COMMISSION,
          defaultCommissionPercent: 20,
          services: [
            { serviceId: svcA60Id, commissionPercent: 20 },
            { serviceId: svcA30Id, commissionPercent: 20 },
          ],
        })
        .expect(201);
      if (!isOnline) {
        await request(app.getHttpServer())
          .patch(`/api/v1/owner/staff/${res.body.id}/status`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({ isOnline: false })
          .expect(200);
      }
      return res.body.id as string;
    };

    staffWomenId = await createStaff(branchWomenId, 'Maham Women Stylist');
    staffMenId = await createStaff(branchMenId, 'Usman Men Barber');
    staffUnisexId = await createStaff(branchUnisexId, 'Noor Unisex Stylist');
    staffPolicyId = await createStaff(branchPolicyId, 'Sana Policy Stylist');
    await createStaff(branchClosedTodayId, 'Closed Branch Stylist');
    await createStaff(branchHolidayTodayId, 'Holiday Branch Stylist');
    await createStaff(branchNoOnlineStaffId, 'Offline Branch Stylist', false);

    // Seed published posts on all 3 taxonomy branches for GET /posts?gender= tests
    for (const [bId, tag] of [
      [branchWomenId, `S5WOMENPOST${runId}`],
      [branchMenId, `S5MENPOST${runId}`],
      [branchUnisexId, `S5UNISEXPOST${runId}`],
    ] as const) {
      const img = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE);
      const post = await prisma.post.create({
        data: {
          branchId: bId,
          authorId: ownerAId,
          categoryId: rootCatId,
          caption: `Portfolio lookbook #${tag}`,
          status: PostStatus.PUBLISHED,
          media: { create: { mediaId: img.id, sortOrder: 0 } },
        },
      });
      await prisma.mediaAsset.update({
        where: { id: img.id },
        data: { usedBy: `POST:${post.id}` },
      });
      createdPostIds.push(post.id);
    }

    // Seed Brand B (Owner B) for cross-tenant IDOR tests
    const brandB = await prisma.brand.create({
      data: {
        ownerId: ownerBId,
        name: `Sprint5 Competitor ${runId}`,
        isTrusted: true,
        currency: 'PKR',
        verifiedAt: new Date(),
      },
    });
    brandBId = brandB.id;
    branchB1Id = await createBranchDirect({
      brandId: brandBId,
      ownerId: ownerBId,
      name: `S5 Comp Branch ${runId}`,
      type: SalonType.GENTS,
      lat: 24.83,
      lng: 67.05,
      open24h: false,
    });
    const svcBRes = await request(app.getHttpServer())
      .post('/api/v1/owner/services')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({
        name: 'Competitor Cut',
        categoryId: rootCatId,
        price: 1500,
        durationMin: 30,
      })
      .expect(201);
    svcB1Id = svcBRes.body.id;

    const stBRes = await request(app.getHttpServer())
      .post('/api/v1/owner/staff')
      .set('X-Forwarded-For', nextIp())
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({
        branchId: branchB1Id,
        fullName: 'Comp Stylist',
        title: 'Barber',
        phone: '+923001119999',
        earningType: EarningType.SALARY,
        baseSalary: 30000,
        services: [{ serviceId: svcB1Id, commissionPercent: 0 }],
      })
      .expect(201);
    staffB1Id = stBRes.body.id;

    // Seed Brand Race (Owner Race): branchLimit = 2, with 1 branch already existing
    const brandRace = await prisma.brand.create({
      data: {
        ownerId: ownerRaceId,
        name: `Sprint5 Race Brand ${runId}`,
        branchLimit: 2,
        isTrusted: true,
        currency: 'PKR',
        verifiedAt: new Date(),
      },
    });
    brandRaceId = brandRace.id;
    await createBranchDirect({
      brandId: brandRaceId,
      ownerId: ownerRaceId,
      name: 'Existing Race Branch 1',
      type: SalonType.UNISEX,
    });
  });

  afterAll(async () => {
    try {
      if (createdPostIds.length) {
        await prisma.post.deleteMany({ where: { id: { in: createdPostIds } } });
      }

      const brandIds = [brandAId, brandBId, brandRaceId].filter(Boolean);
      if (brandIds.length) {
        await prisma.waitlistEntry.deleteMany({ where: { brandId: { in: brandIds } } });
        await prisma.conversation.deleteMany({ where: { brandId: { in: brandIds } } });
        await prisma.supportTicket.deleteMany({
          where: {
            OR: [
              { userId: { in: [ownerAId, ownerBId, cust1Id, cust2Id, custSuspendId].filter(Boolean) } },
              { branch: { brandId: { in: brandIds } } },
            ],
          },
        });
        await prisma.booking.deleteMany({ where: { brandId: { in: brandIds } } });
        await prisma.brand.deleteMany({ where: { id: { in: brandIds } } });
      }

      const userIds = [
        ownerAId,
        ownerBId,
        ownerRaceId,
        cust1Id,
        cust2Id,
        custSuspendId,
        secondAdminId,
      ].filter(Boolean);

      if (createdAuditTargetIds.length) {
        await prisma.adminAuditLog.deleteMany({
          where: { targetId: { in: createdAuditTargetIds } },
        });
      }

      if (userIds.length) {
        await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.savedSalon.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.mediaAsset.deleteMany({ where: { ownerId: { in: userIds } } });
        await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }

      if (createdCityIds.length) {
        await prisma.city.deleteMany({ where: { id: { in: createdCityIds } } });
      }

      await prisma.otpCode.deleteMany({
        where: {
          email: {
            in: [
              ownerAEmail,
              ownerBEmail,
              ownerRaceEmail,
              cust1Email,
              cust2Email,
              custSuspendEmail,
            ],
          },
        },
      });
    } finally {
      await app?.close();
    }
  });

  // =========================================================================
  // 1. TAXONOMY & ?gender= FILTERS ACROSS ALL 9 SURFACES
  // =========================================================================
  describe('1. Women Parlour / Men Salon / Unisex Taxonomy & ?gender= Filters', () => {
    const expectAudience = (obj: any, expectedType: SalonType) => {
      if (expectedType === SalonType.LADIES) {
        expect(obj).toMatchObject({
          type: 'LADIES',
          audience: 'WOMEN',
          venueType: 'PARLOUR',
          audienceLabel: 'Women Parlour',
        });
      } else if (expectedType === SalonType.GENTS) {
        expect(obj).toMatchObject({
          type: 'GENTS',
          audience: 'MEN',
          venueType: 'SALON',
          audienceLabel: 'Men Salon',
        });
      } else {
        expect(obj).toMatchObject({
          type: 'UNISEX',
          audience: 'BOTH',
          venueType: 'UNISEX_SALON_AND_PARLOUR',
          audienceLabel: 'Unisex Salon & Parlour',
        });
      }
    };

    it('1.1 Consistent audience taxonomy across all 9 discovery, owner, posts, and admin endpoints', async () => {
      // Save all 3 branches as Customer 1 so GET /salons/saved includes all 3
      for (const bId of [branchWomenId, branchMenId, branchUnisexId]) {
        await request(app.getHttpServer())
          .post(`/api/v1/salons/${bId}/save`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${cust1Token}`)
          .expect(200);
      }

      // (1) GET /client/home
      const homeRes = await request(app.getHttpServer())
        .get(`/api/v1/client/home?lat=24.814&lng=67.031&radiusKm=10&limit=20`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      const homeAll = [
        ...homeRes.body.featuredSalons,
        ...homeRes.body.nearbySalons,
        ...homeRes.body.popularSalons,
      ];
      expectAudience(homeAll.find((b: any) => b.id === branchWomenId), SalonType.LADIES);
      expectAudience(homeAll.find((b: any) => b.id === branchMenId), SalonType.GENTS);
      expectAudience(homeAll.find((b: any) => b.id === branchUnisexId), SalonType.UNISEX);

      // (2) GET /salons/explore
      const exploreRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?search=${encodeURIComponent(`Sprint5 Luxe ${runId}`)}&limit=20`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expectAudience(exploreRes.body.data.find((b: any) => b.id === branchWomenId), SalonType.LADIES);
      expectAudience(exploreRes.body.data.find((b: any) => b.id === branchMenId), SalonType.GENTS);
      expectAudience(exploreRes.body.data.find((b: any) => b.id === branchUnisexId), SalonType.UNISEX);

      // (3) GET /salons/available-now
      const availRes = await request(app.getHttpServer())
        .get('/api/v1/salons/available-now?lat=24.814&lng=67.031&radiusKm=10&withinMinutes=120&limit=50')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expectAudience(availRes.body.items.find((b: any) => b.id === branchWomenId), SalonType.LADIES);
      expectAudience(availRes.body.items.find((b: any) => b.id === branchMenId), SalonType.GENTS);
      expectAudience(availRes.body.items.find((b: any) => b.id === branchUnisexId), SalonType.UNISEX);

      // (4) GET /salons/saved
      const savedRes = await request(app.getHttpServer())
        .get('/api/v1/salons/saved?limit=20')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expectAudience(savedRes.body.data.find((b: any) => b.branchId === branchWomenId), SalonType.LADIES);
      expectAudience(savedRes.body.data.find((b: any) => b.branchId === branchMenId), SalonType.GENTS);
      expectAudience(savedRes.body.data.find((b: any) => b.branchId === branchUnisexId), SalonType.UNISEX);

      // (5) GET /salons/:branchId
      for (const [bId, salonType] of [
        [branchWomenId, SalonType.LADIES],
        [branchMenId, SalonType.GENTS],
        [branchUnisexId, SalonType.UNISEX],
      ] as const) {
        const profileRes = await request(app.getHttpServer())
          .get(`/api/v1/salons/${bId}`)
          .set('X-Forwarded-For', nextIp())
          .expect(200);
        expectAudience(profileRes.body.branch, salonType);
      }

      // (6) GET /posts
      const postsRes = await request(app.getHttpServer())
        .get(`/api/v1/posts?search=${encodeURIComponent(`Sprint5 Luxe ${runId}`)}&limit=20`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expectAudience(
        postsRes.body.data.find((p: any) => p.branch.id === branchWomenId)?.branch,
        SalonType.LADIES,
      );
      expectAudience(
        postsRes.body.data.find((p: any) => p.branch.id === branchMenId)?.branch,
        SalonType.GENTS,
      );
      expectAudience(
        postsRes.body.data.find((p: any) => p.branch.id === branchUnisexId)?.branch,
        SalonType.UNISEX,
      );

      // (7) GET /owner/profile
      const ownerProfileRes = await request(app.getHttpServer())
        .get('/api/v1/owner/profile')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expectAudience(
        ownerProfileRes.body.branches.find((b: any) => b.id === branchWomenId),
        SalonType.LADIES,
      );
      expectAudience(
        ownerProfileRes.body.branches.find((b: any) => b.id === branchMenId),
        SalonType.GENTS,
      );
      expectAudience(
        ownerProfileRes.body.branches.find((b: any) => b.id === branchUnisexId),
        SalonType.UNISEX,
      );

      // (8) GET /owner/branches
      const ownerBranchesRes = await request(app.getHttpServer())
        .get('/api/v1/owner/branches')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expectAudience(
        ownerBranchesRes.body.find((b: any) => b.id === branchWomenId),
        SalonType.LADIES,
      );
      expectAudience(
        ownerBranchesRes.body.find((b: any) => b.id === branchMenId),
        SalonType.GENTS,
      );
      expectAudience(
        ownerBranchesRes.body.find((b: any) => b.id === branchUnisexId),
        SalonType.UNISEX,
      );

      // (9) GET /admin/branches
      const adminBranchesRes = await request(app.getHttpServer())
        .get(`/api/v1/admin/branches?search=${encodeURIComponent(`Sprint5 Luxe ${runId}`)}&limit=20`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expectAudience(
        adminBranchesRes.body.data.find((b: any) => b.id === branchWomenId),
        SalonType.LADIES,
      );
      expectAudience(
        adminBranchesRes.body.data.find((b: any) => b.id === branchMenId),
        SalonType.GENTS,
      );
      expectAudience(
        adminBranchesRes.body.data.find((b: any) => b.id === branchUnisexId),
        SalonType.UNISEX,
      );
    });

    it('1.2 ?gender= aliases (women/parlour/men/salon/both/unisex) filter accurately across home, explore, available-now & posts + 400 on invalid', async () => {
      const aliasMap: Array<{ alias: string; expectedType: SalonType; expectedBranchId: string }> = [
        { alias: 'women', expectedType: SalonType.LADIES, expectedBranchId: branchWomenId },
        { alias: 'parlour', expectedType: SalonType.LADIES, expectedBranchId: branchWomenId },
        { alias: 'men', expectedType: SalonType.GENTS, expectedBranchId: branchMenId },
        { alias: 'salon', expectedType: SalonType.GENTS, expectedBranchId: branchMenId },
        { alias: 'both', expectedType: SalonType.UNISEX, expectedBranchId: branchUnisexId },
        { alias: 'unisex', expectedType: SalonType.UNISEX, expectedBranchId: branchUnisexId },
      ];

      for (const { alias, expectedType, expectedBranchId } of aliasMap) {
        // GET /client/home?gender=
        const homeRes = await request(app.getHttpServer())
          .get(`/api/v1/client/home?lat=24.814&lng=67.031&radiusKm=10&limit=20&gender=${alias}`)
          .set('X-Forwarded-For', nextIp())
          .expect(200);
        const homeCards = [
          ...homeRes.body.featuredSalons,
          ...homeRes.body.nearbySalons,
          ...homeRes.body.popularSalons,
        ];
        expect(homeCards.length).toBeGreaterThan(0);
        expect(homeCards.every((b: any) => b.type === expectedType)).toBe(true);
        expect(homeCards.some((b: any) => b.id === expectedBranchId)).toBe(true);

        // GET /salons/explore?gender=
        const expRes = await request(app.getHttpServer())
          .get(
            `/api/v1/salons/explore?search=${encodeURIComponent(`Sprint5 Luxe ${runId}`)}&gender=${alias}`,
          )
          .set('X-Forwarded-For', nextIp())
          .expect(200);
        expect(expRes.body.data.length).toBeGreaterThan(0);
        expect(expRes.body.data.every((b: any) => b.type === expectedType)).toBe(true);
        expect(expRes.body.data.some((b: any) => b.id === expectedBranchId)).toBe(true);

        // GET /salons/available-now?gender=
        const availRes = await request(app.getHttpServer())
          .get(
            `/api/v1/salons/available-now?lat=24.814&lng=67.031&radiusKm=10&withinMinutes=120&gender=${alias}&limit=50`,
          )
          .set('X-Forwarded-For', nextIp())
          .expect(200);
        expect(availRes.body.items.length).toBeGreaterThan(0);
        expect(availRes.body.items.every((b: any) => b.type === expectedType)).toBe(true);
        expect(availRes.body.items.some((b: any) => b.id === expectedBranchId)).toBe(true);

        // GET /posts?gender=
        const postsRes = await request(app.getHttpServer())
          .get(
            `/api/v1/posts?search=${encodeURIComponent(`Sprint5 Luxe ${runId}`)}&gender=${alias}`,
          )
          .set('X-Forwarded-For', nextIp())
          .expect(200);
        expect(postsRes.body.data.length).toBeGreaterThan(0);
        expect(postsRes.body.data.every((p: any) => p.branch.type === expectedType)).toBe(true);
        expect(postsRes.body.data.some((p: any) => p.branch.id === expectedBranchId)).toBe(true);
      }

      // Invalid gender value -> 400 validation error
      await request(app.getHttpServer())
        .get('/api/v1/salons/explore?gender=alien')
        .set('X-Forwarded-For', nextIp())
        .expect(400);
    });
  });

  // =========================================================================
  // 2. COMPLETE PLATFORM ADMIN PANEL (RBAC, KPIs, BRANCHES, USERS, CITIES, AUDIT)
  // =========================================================================
  describe('2. Platform Admin Panel (RBAC, Dashboard, Branch & User Moderation, Cities, Audit Logs)', () => {
    it('2.1 Strict @Roles(Role.ADMIN) enforcement (CUSTOMER & OWNER receive 403 on all admin routes)', async () => {
      for (const token of [cust1Token, ownerAToken]) {
        await request(app.getHttpServer())
          .get('/api/v1/admin/dashboard')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
        await request(app.getHttpServer())
          .get('/api/v1/admin/branches')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
        await request(app.getHttpServer())
          .patch(`/api/v1/admin/branches/${branchMenId}/suspend`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${token}`)
          .send({ reason: 'Unauthorized suspend attempt' })
          .expect(403);
        await request(app.getHttpServer())
          .get('/api/v1/admin/users')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
        await request(app.getHttpServer())
          .patch(`/api/v1/admin/users/${custSuspendId}/suspend`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${token}`)
          .send({ reason: 'Unauthorized user suspend' })
          .expect(403);
        await request(app.getHttpServer())
          .post('/api/v1/admin/cities')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${token}`)
          .send({ name: 'Blocked City', province: 'Test', countryCode: 'PK' })
          .expect(403);
        await request(app.getHttpServer())
          .get('/api/v1/admin/audit-logs')
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
      }
    });

    it('2.2 GET /admin/dashboard returns accurate KPIs and responds in < 250ms', async () => {
      // Warmup
      await request(app.getHttpServer())
        .get('/api/v1/admin/dashboard')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      const t0 = performance.now();
      const res = await request(app.getHttpServer())
        .get('/api/v1/admin/dashboard')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const elapsedMs = performance.now() - t0;

      expect(res.body).toHaveProperty('users');
      expect(res.body.users.total).toBeGreaterThanOrEqual(7);
      expect(res.body.users.customers).toBeGreaterThanOrEqual(3);
      expect(res.body.users.owners).toBeGreaterThanOrEqual(3);
      expect(res.body.users.admins).toBeGreaterThanOrEqual(2);

      expect(res.body).toHaveProperty('salons');
      expect(res.body.salons.approved).toBeGreaterThanOrEqual(6);
      expect(res.body.salons.draft).toBeGreaterThanOrEqual(1);
      expect(res.body.salons.featured).toBeGreaterThanOrEqual(3);

      expect(res.body).toHaveProperty('bookings');
      expect(typeof res.body.bookings.platformGmvPaid).toBe('number');
      expect(res.body).toHaveProperty('moderation');
      expect(Array.isArray(res.body.topCities)).toBe(true);
      expect(elapsedMs).toBeLessThan(250);
    });

    it('2.3 GET /admin/branches filters accurately by status, cityId, gender, isFeatured, search', async () => {
      const res = await request(app.getHttpServer())
        .get(
          `/api/v1/admin/branches?status=APPROVED&cityId=${karachiCityId}&gender=men&isFeatured=true&search=${encodeURIComponent(`S5 Men Salon ${runId}`)}`,
        )
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.total).toBe(1);
      expect(res.body.data[0].id).toBe(branchMenId);
      expect(res.body.data[0].audienceLabel).toBe('Men Salon');
      expect(res.body.data[0].isFeatured).toBe(true);
    });

    it('2.4 PATCH /admin/branches/:id/suspend & reactivate — hides from public, notifies owner, logs history & audit, enforces 409 state machine', async () => {
      createdAuditTargetIds.push(branchMenId);

      // Missing reason -> 400
      await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchMenId}/suspend`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'No' })
        .expect(400);

      // Suspending DRAFT branch -> 409 INVALID_BRANCH_STATUS
      const draftSusp = await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchDraftId}/suspend`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Cannot suspend non-approved branch' })
        .expect(409);
      expect(draftSusp.body.code).toBe('INVALID_BRANCH_STATUS');

      // Suspend APPROVED branchMenId -> 200
      const suspRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchMenId}/suspend`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Quality audit hold pending inspection' })
        .expect(200);
      expect(suspRes.body.status).toBe(BranchStatus.SUSPENDED);

      // Double-suspend -> 409 BRANCH_ALREADY_SUSPENDED
      const dupSusp = await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchMenId}/suspend`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Second suspend attempt' })
        .expect(409);
      expect(dupSusp.body.code).toBe('BRANCH_ALREADY_SUSPENDED');

      // Hidden from public GET /salons/explore & GET /client/home
      const expAfterSusp = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?search=${encodeURIComponent(`S5 Men Salon ${runId}`)}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(expAfterSusp.body.data.some((b: any) => b.id === branchMenId)).toBe(false);

      const homeAfterSusp = await request(app.getHttpServer())
        .get('/api/v1/client/home?lat=24.814&lng=67.031&radiusKm=10&limit=20&gender=men')
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const allHomeIds = [
        ...homeAfterSusp.body.featuredSalons,
        ...homeAfterSusp.body.nearbySalons,
        ...homeAfterSusp.body.popularSalons,
      ].map((b: any) => b.id);
      expect(allHomeIds).not.toContain(branchMenId);

      // Owner received BRANCH_SUSPENDED notification & BranchStatusHistory written
      const [suspNotif, suspHist] = await Promise.all([
        prisma.notification.findFirst({
          where: { userId: ownerAId, type: NotificationType.BRANCH_SUSPENDED },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.branchStatusHistory.findFirst({
          where: { branchId: branchMenId, toStatus: BranchStatus.SUSPENDED },
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      expect(suspNotif).toBeTruthy();
      expect(suspHist).toBeTruthy();

      // Reactivate SUSPENDED branchMenId -> 200
      const reactRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchMenId}/reactivate`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Re-inspection passed cleanly' })
        .expect(200);
      expect(reactRes.body.status).toBe(BranchStatus.APPROVED);

      // Reactivating non-suspended branch -> 409 INVALID_BRANCH_STATUS
      const dupReact = await request(app.getHttpServer())
        .patch(`/api/v1/admin/branches/${branchMenId}/reactivate`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({})
        .expect(409);
      expect(dupReact.body.code).toBe('INVALID_BRANCH_STATUS');

      // Owner received BRANCH_REACTIVATED notification & branch is live again
      const reactNotif = await prisma.notification.findFirst({
        where: { userId: ownerAId, type: NotificationType.BRANCH_REACTIVATED },
        orderBy: { createdAt: 'desc' },
      });
      expect(reactNotif).toBeTruthy();
    });

    it('2.5 GET /admin/users never leaks secrets & PATCH /admin/users/:id/suspend immediately invalidates active JWT + blocks self/admin suspend', async () => {
      createdAuditTargetIds.push(custSuspendId);

      // List users with filters & verify ZERO secret leakage
      const usersRes = await request(app.getHttpServer())
        .get(`/api/v1/admin/users?role=CUSTOMER&status=ACTIVE&search=${encodeURIComponent(custSuspendEmail)}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      expect(usersRes.body.total).toBe(1);
      expect(usersRes.body.data[0].id).toBe(custSuspendId);
      expect(usersRes.body.data[0]).not.toHaveProperty('passwordHash');
      expect(usersRes.body.data[0]).not.toHaveProperty('twoFactorSecret');

      // Self-suspend blocked -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/admin/users/${adminId}/suspend`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Trying to suspend self' })
        .expect(403);

      // Suspending another ADMIN blocked -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/admin/users/${secondAdminId}/suspend`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Trying to suspend peer admin' })
        .expect(403);

      // Warm Redis session cache for custSuspendToken via GET /auth/me -> 200
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${custSuspendToken}`)
        .expect(200);

      // Admin suspends custSuspendId -> 200 & revokes active sessions
      const suspUserRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/users/${custSuspendId}/suspend`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Abusive policy violations confirmed' })
        .expect(200);
      expect(suspUserRes.body.status).toBe(UserStatus.SUSPENDED);
      expect(suspUserRes.body.revokedSessionsCount).toBeGreaterThanOrEqual(1);

      // Existing previously-valid JWT MUST IMMEDIATELY return 401!
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${custSuspendToken}`)
        .expect(401);

      // Double-suspend -> 409 USER_ALREADY_SUSPENDED
      const dupUserSusp = await request(app.getHttpServer())
        .patch(`/api/v1/admin/users/${custSuspendId}/suspend`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Duplicate suspend check' })
        .expect(409);
      expect(dupUserSusp.body.code).toBe('USER_ALREADY_SUSPENDED');

      // Reactivate user -> 200
      const reactUserRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/users/${custSuspendId}/reactivate`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(reactUserRes.body.status).toBe(UserStatus.ACTIVE);

      // Reactivating non-suspended user -> 409 INVALID_USER_STATUS
      const dupUserReact = await request(app.getHttpServer())
        .patch(`/api/v1/admin/users/${custSuspendId}/reactivate`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(409);
      expect(dupUserReact.body.code).toBe('INVALID_USER_STATUS');

      // User can log in again cleanly -> 200
      const relogin = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', nextIp())
        .send({
          email: custSuspendEmail,
          password: 'CustPass123!',
          role: 'CUSTOMER',
        })
        .expect(200);
      expect(relogin.body.accessToken).toBeTruthy();
    });

    it('2.6 POST /admin/cities & PATCH /admin/cities/:id + duplicate 409 + GET /admin/audit-logs verification', async () => {
      const cityName = `QA City ${runId}`;
      const createCityRes = await request(app.getHttpServer())
        .post('/api/v1/admin/cities')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: cityName,
          province: 'Dubai Emirate',
          countryCode: 'AE',
          isActive: true,
        })
        .expect(201);

      const cityId = createCityRes.body.id as string;
      createdCityIds.push(cityId);
      createdAuditTargetIds.push(cityId);
      expect(createCityRes.body).toMatchObject({
        name: cityName,
        province: 'Dubai Emirate',
        countryCode: 'AE',
        isActive: true,
      });

      // Duplicate city in same country -> 409 CITY_ALREADY_EXISTS
      const dupCity = await request(app.getHttpServer())
        .post('/api/v1/admin/cities')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: cityName,
          province: 'Dubai Emirate',
          countryCode: 'AE',
        })
        .expect(409);
      expect(dupCity.body.code).toBe('CITY_ALREADY_EXISTS');

      // Update & deactivate city -> 200
      const updatedCityName = `QA City Edited ${runId}`;
      const patchCityRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/cities/${cityId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: updatedCityName, isActive: false })
        .expect(200);
      expect(patchCityRes.body).toMatchObject({
        id: cityId,
        name: updatedCityName,
        isActive: false,
      });

      // Verify all admin mutations logged in GET /admin/audit-logs
      const auditRes = await request(app.getHttpServer())
        .get('/api/v1/admin/audit-logs?limit=50')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      const actions = new Set(auditRes.body.data.map((r: any) => `${r.action}:${r.targetType}:${r.targetId}`));
      expect(actions.has(`BRANCH_SUSPENDED:BRANCH:${branchMenId}`)).toBe(true);
      expect(actions.has(`BRANCH_REACTIVATED:BRANCH:${branchMenId}`)).toBe(true);
      expect(actions.has(`USER_SUSPENDED:USER:${custSuspendId}`)).toBe(true);
      expect(actions.has(`USER_REACTIVATED:USER:${custSuspendId}`)).toBe(true);
      expect(actions.has(`CITY_CREATED:CITY:${cityId}`)).toBe(true);
      expect(actions.has(`CITY_UPDATED:CITY:${cityId}`)).toBe(true);

      const sampleLog = auditRes.body.data.find(
        (r: any) => r.action === 'CITY_CREATED' && r.targetId === cityId,
      );
      expect(sampleLog.actor.id).toBe(adminId);

      // Filter by action & targetType
      const filteredAudit = await request(app.getHttpServer())
        .get('/api/v1/admin/audit-logs?action=CITY_CREATED&targetType=CITY')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(filteredAudit.body.data.some((r: any) => r.targetId === cityId)).toBe(true);
    });
  });

  // =========================================================================
  // 3. SUPPORT TICKETS / HELP CENTER
  // =========================================================================
  describe('3. Support Tickets & Admin Help Center (IDOR, RBAC, Lifecycle & Audit)', () => {
    let custTicketId = '';
    let ownerTicketId = '';

    it('3.1 Customer & Owner submit support tickets, bookingId IDOR blocked (404), Admin role blocked from customer submit (403)', async () => {
      // Create a real booking for cust1 so we can test valid bookingId & IDOR bookingId
      const bkRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchWomenId,
          staffId: staffWomenId,
          serviceIds: [svcA30Id],
          date: futureDay1,
          startTime: '11:00',
        })
        .expect(201);
      cust1BookingId = bkRes.body.id;

      // Customer 2 tries to attach Customer 1's bookingId -> 404 BOOKING_NOT_FOUND (IDOR blocked!)
      const idorBooking = await request(app.getHttpServer())
        .post('/api/v1/support/tickets')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust2Token}`)
        .send({
          category: SupportTicketCategory.BOOKING_ISSUE,
          subject: 'Trying to access other booking',
          message: 'Attempting to file a ticket on someone elses booking ID.',
          bookingId: cust1BookingId,
        })
        .expect(404);
      expect(idorBooking.body.code).toBe('BOOKING_NOT_FOUND');

      // Admin blocked from POST /support/tickets -> 403
      await request(app.getHttpServer())
        .post('/api/v1/support/tickets')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          category: SupportTicketCategory.OTHER,
          subject: 'Admin ticket attempt',
          message: 'Admins should not submit customer support tickets.',
        })
        .expect(403);

      // Customer 1 creates valid ticket referencing own bookingId -> 201
      const cTicketRes = await request(app.getHttpServer())
        .post('/api/v1/support/tickets')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          category: SupportTicketCategory.BOOKING_ISSUE,
          priority: SupportTicketPriority.HIGH,
          subject: `Receipt inquiry ${runId}`,
          message: 'Could you please verify the booking confirmation code on my reservation?',
          bookingId: cust1BookingId,
        })
        .expect(201);

      custTicketId = cTicketRes.body.id;
      createdAuditTargetIds.push(custTicketId);
      expect(cTicketRes.body.ticketCode).toMatch(/^SUP-[A-Z2-9]{6}$/);
      expect(cTicketRes.body.status).toBe(SupportTicketStatus.OPEN);
      expect(cTicketRes.body.branch?.id).toBe(branchWomenId);
      expect(cTicketRes.body.booking?.id).toBe(cust1BookingId);

      // Owner A creates valid ticket -> 201
      const oTicketRes = await request(app.getHttpServer())
        .post('/api/v1/support/tickets')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          category: SupportTicketCategory.ACCOUNT_HELP,
          subject: `Branch limit increase ${runId}`,
          message: 'We are expanding to two more locations in Karachi next month.',
          branchId: branchWomenId,
        })
        .expect(201);
      ownerTicketId = oTicketRes.body.id;
      expect(oTicketRes.body.status).toBe(SupportTicketStatus.OPEN);
    });

    it('3.2 Own ticket listing & detail enforce strict IDOR isolation; Admin resolves ticket with notification & audit log', async () => {
      // Customer 1 sees own ticket
      const myList = await request(app.getHttpServer())
        .get('/api/v1/support/tickets')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(myList.body.data.some((t: any) => t.id === custTicketId)).toBe(true);
      expect(myList.body.data.some((t: any) => t.id === ownerTicketId)).toBe(false);

      // Customer 1 gets own detail
      await request(app.getHttpServer())
        .get(`/api/v1/support/tickets/${custTicketId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);

      // Customer 2 IDOR on Customer 1 ticket -> 404
      const idorGet = await request(app.getHttpServer())
        .get(`/api/v1/support/tickets/${custTicketId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust2Token}`)
        .expect(404);
      expect(idorGet.body.code).toBe('SUPPORT_TICKET_NOT_FOUND');

      // Non-admin blocked from /admin/support/tickets -> 403
      await request(app.getHttpServer())
        .get('/api/v1/admin/support/tickets')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(403);
      await request(app.getHttpServer())
        .patch(`/api/v1/admin/support/tickets/${custTicketId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ status: SupportTicketStatus.RESOLVED })
        .expect(403);

      // Admin lists tickets with counts breakdown & search filter
      const adminList = await request(app.getHttpServer())
        .get(`/api/v1/admin/support/tickets?status=OPEN&search=${encodeURIComponent(`Receipt inquiry ${runId}`)}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(adminList.body.total).toBe(1);
      expect(adminList.body.counts).toEqual(
        expect.objectContaining({
          open: expect.any(Number),
          inProgress: expect.any(Number),
          resolved: expect.any(Number),
          closed: expect.any(Number),
        }),
      );
      expect(adminList.body.counts.open).toBeGreaterThanOrEqual(2);

      // Admin resolves ticket -> sets resolvedBy/resolvedAt, notifies author, writes AdminAuditLog
      const resolveRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/support/tickets/${custTicketId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          status: SupportTicketStatus.RESOLVED,
          priority: SupportTicketPriority.URGENT,
          adminResponse: 'Your booking receipt has been verified and re-sent to your email.',
        })
        .expect(200);

      expect(resolveRes.body.status).toBe(SupportTicketStatus.RESOLVED);
      expect(resolveRes.body.priority).toBe(SupportTicketPriority.URGENT);
      expect(resolveRes.body.resolvedBy?.id).toBe(adminId);
      expect(resolveRes.body.resolvedAt).toBeTruthy();

      const [notif, audit] = await Promise.all([
        prisma.notification.findFirst({
          where: { userId: cust1Id, type: NotificationType.SUPPORT_TICKET_UPDATED },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.adminAuditLog.findFirst({
          where: { action: 'SUPPORT_TICKET_UPDATED', targetId: custTicketId },
        }),
      ]);
      expect(notif).toBeTruthy();
      expect(audit).toBeTruthy();
    });
  });

  // =========================================================================
  // 4. REAL-TIME IN-APP CHAT (REST, CHAT_IMAGE, UNREAD COUNTS, BLOCKLIST, IDOR)
  // =========================================================================
  describe('4. In-App Chat (Idempotent Upsert, CHAT_IMAGE, Unread Counters, Blocklist & IDOR)', () => {
    let conversationId = '';
    let blockedSalonClientId = '';

    it('4.1 Start conversation (idempotent upsert, unapproved 404, owner flow, admin 403, blocked client 403)', async () => {
      // Unapproved DRAFT branch -> 404 SALON_NOT_FOUND
      const draftChat = await request(app.getHttpServer())
        .post('/api/v1/chat/conversations')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ branchId: branchDraftId })
        .expect(404);
      expect(draftChat.body.code).toBe('SALON_NOT_FOUND');

      // Admin blocked -> 403
      await request(app.getHttpServer())
        .post('/api/v1/chat/conversations')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ branchId: branchWomenId })
        .expect(403);

      // Owner without customerId -> 400 CUSTOMER_ID_REQUIRED
      const missingCust = await request(app.getHttpServer())
        .post('/api/v1/chat/conversations')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ branchId: branchWomenId })
        .expect(400);
      expect(missingCust.body.code).toBe('CUSTOMER_ID_REQUIRED');

      // Owner B trying to start chat on Owner A's branch -> 403
      await request(app.getHttpServer())
        .post('/api/v1/chat/conversations')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ branchId: branchWomenId, customerId: cust1Id })
        .expect(403);

      // Customer 1 starts chat with branchWomenId -> 201
      const start1 = await request(app.getHttpServer())
        .post('/api/v1/chat/conversations')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ branchId: branchWomenId })
        .expect(201);
      conversationId = start1.body.id;
      expect(start1.body.branch.id).toBe(branchWomenId);
      expect(start1.body.branch.audienceLabel).toBe('Women Parlour');
      expect(start1.body.peer.id).toBe(ownerAId);

      // 2nd call by Customer 1 is idempotent (same conversationId!)
      const start2 = await request(app.getHttpServer())
        .post('/api/v1/chat/conversations')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ branchId: branchWomenId })
        .expect(201);
      expect(start2.body.id).toBe(conversationId);

      // Owner A starting conversation with same customer returns exact same conversationId!
      const ownerStart = await request(app.getHttpServer())
        .post('/api/v1/chat/conversations')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ branchId: branchWomenId, customerId: cust1Id })
        .expect(201);
      expect(ownerStart.body.id).toBe(conversationId);

      // Block Customer 2 in Brand A CRM -> starting chat returns 403 CLIENT_BLOCKED_BY_SALON
      const crmRes = await request(app.getHttpServer())
        .post('/api/v1/owner/clients')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          fullName: 'Hina Blocked Test',
          phone: `+92${cust2Phone.slice(1)}`,
        })
        .expect(201);
      blockedSalonClientId = crmRes.body.id;

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/clients/${blockedSalonClientId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          isBlocked: true,
          blockReason: 'Repeated no-shows',
        })
        .expect(200);

      const blockedChat = await request(app.getHttpServer())
        .post('/api/v1/chat/conversations')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust2Token}`)
        .send({ branchId: branchWomenId })
        .expect(403);
      expect(blockedChat.body.code).toBe('CLIENT_BLOCKED_BY_SALON');
    });

    it('4.2 Send text & CHAT_IMAGE messages, unreadChatCount live sync on owner/dashboard & client/home, IDOR 404, mark-read reset', async () => {
      // Empty message -> 400 MESSAGE_CONTENT_REQUIRED
      const emptyMsg = await request(app.getHttpServer())
        .post(`/api/v1/chat/conversations/${conversationId}/messages`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ text: '    ' })
        .expect(400);
      expect(emptyMsg.body.code).toBe('MESSAGE_CONTENT_REQUIRED');

      // Customer 1 sends text -> increments ownerUnreadCount, owner/dashboard reflects unreadChatCount >= 1, Owner notified
      const custMsg = await request(app.getHttpServer())
        .post(`/api/v1/chat/conversations/${conversationId}/messages`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ text: 'Salam! Can I bring my own hair extensions?' })
        .expect(201);
      expect(custMsg.body.senderRole).toBe(Role.CUSTOMER);
      expect(custMsg.body.readAt).toBeNull();

      const ownerDash = await request(app.getHttpServer())
        .get('/api/v1/owner/dashboard')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(ownerDash.body.unreadChatCount).toBeGreaterThanOrEqual(1);

      const ownerNotif = await prisma.notification.findFirst({
        where: { userId: ownerAId, type: NotificationType.CHAT_MESSAGE },
        orderBy: { createdAt: 'desc' },
      });
      expect(ownerNotif).toBeTruthy();

      // Owner A sends reply with CHAT_IMAGE -> increments customerUnreadCount, client/home reflects unreadChatCount >= 1, Customer notified
      const chatImg = await seedMediaAsset(ownerAId, MediaPurpose.CHAT_IMAGE);
      const ownerReply = await request(app.getHttpServer())
        .post(`/api/v1/chat/conversations/${conversationId}/messages`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          text: 'Yes! Here is our styling reference photo.',
          imageId: chatImg.id,
        })
        .expect(201);
      expect(ownerReply.body.senderRole).toBe(Role.OWNER);
      expect(ownerReply.body.imageUrl).toContain(chatImg.key);

      // Reusing same CHAT_IMAGE fails with 400 INVALID_MEDIA_ASSET
      const reuseImg = await request(app.getHttpServer())
        .post(`/api/v1/chat/conversations/${conversationId}/messages`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ imageId: chatImg.id })
        .expect(400);
      expect(reuseImg.body.code).toBe('INVALID_MEDIA_ASSET');

      // Check GET /client/home unreadChatCount >= 1 & Customer CHAT_MESSAGE notification
      const homeBeforeRead = await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(homeBeforeRead.body.unreadChatCount).toBeGreaterThanOrEqual(1);

      const custNotif = await prisma.notification.findFirst({
        where: { userId: cust1Id, type: NotificationType.CHAT_MESSAGE },
        orderBy: { createdAt: 'desc' },
      });
      expect(custNotif).toBeTruthy();

      // Cross-user IDOR: Customer 2 & Owner B strictly get 404 CONVERSATION_NOT_FOUND
      for (const intruderToken of [cust2Token, ownerBToken]) {
        const g = await request(app.getHttpServer())
          .get(`/api/v1/chat/conversations/${conversationId}/messages`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${intruderToken}`)
          .expect(404);
        expect(g.body.code).toBe('CONVERSATION_NOT_FOUND');

        const s = await request(app.getHttpServer())
          .post(`/api/v1/chat/conversations/${conversationId}/messages`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${intruderToken}`)
          .send({ text: 'IDOR probe' })
          .expect(404);
        expect(s.body.code).toBe('CONVERSATION_NOT_FOUND');

        const r = await request(app.getHttpServer())
          .patch(`/api/v1/chat/conversations/${conversationId}/read`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${intruderToken}`)
          .expect(404);
        expect(r.body.code).toBe('CONVERSATION_NOT_FOUND');
      }

      // GET /chat/conversations inbox counters & GET messages newest-first ordering
      const inboxCust = await request(app.getHttpServer())
        .get('/api/v1/chat/conversations')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(inboxCust.body.totalUnreadMessages).toBe(1);
      expect(inboxCust.body.unreadConversationsCount).toBe(1);

      const msgsRes = await request(app.getHttpServer())
        .get(`/api/v1/chat/conversations/${conversationId}/messages?page=1&limit=10`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(msgsRes.body.meta.total).toBe(2);
      expect(msgsRes.body.items[0].id).toBe(ownerReply.body.id); // newest first
      expect(msgsRes.body.items[1].id).toBe(custMsg.body.id);

      // Customer marks read -> peer message readAt populated, customerUnreadCount resets to 0, client/home unreadChatCount === 0
      const markReadRes = await request(app.getHttpServer())
        .patch(`/api/v1/chat/conversations/${conversationId}/read`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(markReadRes.body.markedCount).toBe(1);

      const msgsAfterRead = await request(app.getHttpServer())
        .get(`/api/v1/chat/conversations/${conversationId}/messages`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(msgsAfterRead.body.items[0].readAt).toBeTruthy();

      const homeAfterRead = await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(homeAfterRead.body.unreadChatCount).toBe(0);

      // Unblock Customer 2 after chat blocklist check? Keep blocked for waitlist blocklist test first, then unblock!
      expect(blockedSalonClientId).toBeTruthy();
    });
  });

  // =========================================================================
  // 5. INSTANT BOOK NOW (GET /api/v1/salons/available-now)
  // =========================================================================
  describe('5. INSTANT Book Now (GET /api/v1/salons/available-now)', () => {
    it('5.1 Returns only open available branches with nextAvailableSlot, excludes closed/holiday/offline-staff/booked branches & validates unpaired lat/lng', async () => {
      // Unpaired lat -> 400 INVALID_COORDINATES
      const unpaired = await request(app.getHttpServer())
        .get('/api/v1/salons/available-now?lat=24.814')
        .set('X-Forwarded-For', nextIp())
        .expect(400);
      expect(unpaired.body.code).toBe('INVALID_COORDINATES');

      // Query around our Clifton test cluster
      const res = await request(app.getHttpServer())
        .get('/api/v1/salons/available-now?lat=24.814&lng=67.031&radiusKm=10&withinMinutes=120&durationMin=30&limit=50')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);

      const ids = res.body.items.map((b: any) => b.id);
      expect(ids).toContain(branchWomenId);
      expect(ids).toContain(branchMenId);
      expect(ids).toContain(branchUnisexId);

      // Excluded: closed today, full-day holiday today, offline-only staff, draft branch
      expect(ids).not.toContain(branchClosedTodayId);
      expect(ids).not.toContain(branchHolidayTodayId);
      expect(ids).not.toContain(branchNoOnlineStaffId);
      expect(ids).not.toContain(branchDraftId);

      // Verify exact payload structure on matched branch
      const womenCard = res.body.items.find((b: any) => b.id === branchWomenId);
      expect(womenCard).toMatchObject({
        type: 'LADIES',
        audience: 'WOMEN',
        venueType: 'PARLOUR',
        audienceLabel: 'Women Parlour',
        isSaved: true,
      });
      expect(typeof womenCard.distanceKm).toBe('number');
      expect(womenCard.nextAvailableSlot).toEqual(
        expect.objectContaining({
          date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          startTime: expect.stringMatching(/^\d{2}:\d{2}$/),
          endTime: expect.stringMatching(/^\d{2}:\d{2}$/),
          startsAt: expect.any(String),
          endsAt: expect.any(String),
          availableStaffCount: 1,
        }),
      );

      // Now block staffUnisexId across the entire next 3 hours via direct booking -> branchUnisexId excluded!
      const now = new Date();
      const blockBk = await prisma.booking.create({
        data: {
          bookingCode: `S5BK${String(runId).slice(-6)}`,
          brandId: brandAId,
          branchId: branchUnisexId,
          staffId: staffUnisexId,
          customerId: cust1Id,
          customerName: 'Zoya Busy',
          customerPhone: '+923110000001',
          startsAt: new Date(now.getTime() - 15 * 60_000),
          endsAt: new Date(now.getTime() + 180 * 60_000),
          totalDurationMin: 195,
          totalPrice: 2500,
          currency: 'PKR',
          earningTypeSnapshot: EarningType.COMMISSION,
          status: BookingStatus.CONFIRMED,
        },
      });

      const afterBookedRes = await request(app.getHttpServer())
        .get('/api/v1/salons/available-now?lat=24.814&lng=67.031&radiusKm=10&withinMinutes=120&durationMin=30&limit=50')
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(afterBookedRes.body.items.map((b: any) => b.id)).not.toContain(branchUnisexId);

      // Clean up temporary blocking booking
      await prisma.booking.delete({ where: { id: blockBk.id } });
    });
  });

  // =========================================================================
  // 6. PER-BRANCH CUSTOM BOOKING POLICIES ENFORCEMENT
  // =========================================================================
  describe('6. Per-Branch Custom Booking Policies (maxAdvance, cancellationCutoff, rescheduleCutoff/Limit, bufferMin)', () => {
    it('6.1 Owner configures branch policies and BookingsService enforces all 5 constraints accurately', async () => {
      // Configure custom policies on branchPolicyId
      const patchRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/branches/${branchPolicyId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          autoConfirmBookings: true,
          maxAdvanceBookingDays: 7,
          cancellationCutoffHours: 24,
          rescheduleCutoffHours: 12,
          maxCustomerReschedules: 1,
          bookingBufferMin: 30,
        })
        .expect(200);

      expect(patchRes.body).toMatchObject({
        autoConfirmBookings: true,
        maxAdvanceBookingDays: 7,
        cancellationCutoffHours: 24,
        rescheduleCutoffHours: 12,
        maxCustomerReschedules: 1,
        bookingBufferMin: 30,
      });

      // (A) maxAdvanceBookingDays = 7: booking 15 days ahead -> 400 MAX_ADVANCE_BOOKING_EXCEEDED
      const tooFar = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchPolicyId,
          staffId: staffPolicyId,
          serviceIds: [svcA60Id],
          date: futureDay15,
          startTime: '10:00',
        })
        .expect(400);
      expect(tooFar.body.code).toBe('MAX_ADVANCE_BOOKING_EXCEEDED');

      // Booking 3 days ahead -> 201 (and auto-confirmed!)
      const validBk = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchPolicyId,
          staffId: staffPolicyId,
          serviceIds: [svcA60Id],
          date: futureDay3,
          startTime: '10:00',
        })
        .expect(201);
      expect(validBk.body.status).toBe(BookingStatus.CONFIRMED);

      // (B) bookingBufferMin = 30: booking 10:00-11:00 blocks 11:00 (buffer until 11:30!), while 11:30 IS bookable!
      const slotsRes = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchPolicyId}/slots?date=${futureDay3}&serviceIds=${svcA30Id}&staffId=${staffPolicyId}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const slotTimes = slotsRes.body.slots.map((s: any) => s.startTime);
      expect(slotTimes).not.toContain('11:00');
      expect(slotTimes).toContain('11:30');

      await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchPolicyId,
          staffId: staffPolicyId,
          serviceIds: [svcA30Id],
          date: futureDay3,
          startTime: '11:00',
        })
        .expect(409);

      const afterBufferBk = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchPolicyId,
          staffId: staffPolicyId,
          serviceIds: [svcA30Id],
          date: futureDay3,
          startTime: '11:30',
        })
        .expect(201);

      // (C) rescheduleCutoffHours = 12 & maxCustomerReschedules = 1
      // 1st reschedule on validBk (>48h ahead) -> 200
      const resched1 = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${validBk.body.id}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ date: futureDay3, startTime: '14:00' })
        .expect(200);
      expect(resched1.body.rescheduleCount).toBe(1);

      // 2nd reschedule -> 409 RESCHEDULE_LIMIT_REACHED
      const resched2 = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${validBk.body.id}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ date: futureDay3, startTime: '16:00' })
        .expect(409);
      expect(resched2.body.code).toBe('RESCHEDULE_LIMIT_REACHED');

      // (D) cancellationCutoffHours = 24 & rescheduleCutoffHours = 12 for near-term booking (starts in 6h)
      const in6Hours = new Date(Date.now() + 6 * 3_600_000);
      const nearBooking = await prisma.booking.create({
        data: {
          bookingCode: `S5NR${String(runId).slice(-6)}`,
          brandId: brandAId,
          branchId: branchPolicyId,
          staffId: staffPolicyId,
          customerId: cust1Id,
          customerName: 'Zoya Near',
          customerPhone: '+923110000001',
          startsAt: in6Hours,
          endsAt: new Date(in6Hours.getTime() + 30 * 60_000),
          totalDurationMin: 30,
          totalPrice: 1200,
          currency: 'PKR',
          earningTypeSnapshot: EarningType.COMMISSION,
          status: BookingStatus.CONFIRMED,
        },
      });

      const cancelCutoff = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${nearBooking.id}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ reason: 'Running late' })
        .expect(409);
      expect(cancelCutoff.body.code).toBe('CANCELLATION_CUTOFF_PASSED');

      const reschedCutoff = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${nearBooking.id}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ date: futureDay5, startTime: '10:00' })
        .expect(409);
      expect(reschedCutoff.body.code).toBe('RESCHEDULE_CUTOFF_PASSED');

      // Cancelling booking >48h ahead succeeds -> 200
      const cancelOk = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${afterBufferBk.body.id}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ reason: 'Schedule changed in advance' })
        .expect(200);
      expect(cancelOk.body.status).toBe(BookingStatus.CANCELLED);

      await prisma.booking.delete({ where: { id: nearBooking.id } });
    });
  });

  // =========================================================================
  // 7. DIGITAL WAITLIST + AUTO-NOTIFY ON CANCELLATION
  // =========================================================================
  describe('7. Digital Waitlist (Validation, Blocklist, Max 5 Limit, IDOR, Owner View & Auto-Notify)', () => {
    it('7.1 Enforces validation, RBAC, blocklist, duplicate 409, max-5 limit 409, IDOR 404, and auto-notifies on booking cancellation', async () => {
      // Blocked Customer 2 rejected with 403 CLIENT_BLOCKED_BY_SALON
      const blockedWl = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchPolicyId}/waitlist`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust2Token}`)
        .send({ date: futureDay4 })
        .expect(403);
      expect(blockedWl.body.code).toBe('CLIENT_BLOCKED_BY_SALON');

      // Unblock Customer 2 in Brand A CRM so Customer 2 can participate in auto-notify test
      await prisma.salonClient.updateMany({
        where: { brandId: brandAId, phone: { contains: cust2Phone.slice(-7) } },
        data: { isBlocked: false, blockReason: null },
      });

      // Past date -> 400 PAST_DATE
      const pastWl = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchPolicyId}/waitlist`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ date: pastDay })
        .expect(400);
      expect(pastWl.body.code).toBe('PAST_DATE');

      // Invalid time range -> 400 INVALID_TIME_RANGE
      const badTime = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchPolicyId}/waitlist`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ date: futureDay4, preferredStartTime: '16:00', preferredEndTime: '12:00' })
        .expect(400);
      expect(badTime.body.code).toBe('INVALID_TIME_RANGE');

      // Role enforcement: Owner -> 403 on customer waitlist; Customer -> 403 on owner waitlist
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchPolicyId}/waitlist`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ date: futureDay4 })
        .expect(403);
      await request(app.getHttpServer())
        .get('/api/v1/owner/waitlist')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(403);

      // Customer 1 joins 5 distinct dates (reaches max 5 active limit)
      const cust1WlIds: string[] = [];
      for (const date of [futureDay1, futureDay2, futureDay3, futureDay5, futureDay6]) {
        const res = await request(app.getHttpServer())
          .post(`/api/v1/salons/${branchPolicyId}/waitlist`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${cust1Token}`)
          .send({
            date,
            preferredStartTime: '10:00',
            preferredEndTime: '15:00',
            serviceIds: [svcA30Id],
            note: 'Call if slot opens',
          })
          .expect(201);
        expect(res.body.status).toBe(WaitlistStatus.WAITING);
        cust1WlIds.push(res.body.id);
      }

      // Duplicate same (branchId, date) -> 409 WAITLIST_ALREADY_JOINED
      const dupWl = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchPolicyId}/waitlist`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ date: futureDay1 })
        .expect(409);
      expect(dupWl.body.code).toBe('WAITLIST_ALREADY_JOINED');

      // 6th active waitlist entry -> 409 WAITLIST_LIMIT_REACHED
      const limitWl = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchPolicyId}/waitlist`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ date: futureDay7 })
        .expect(409);
      expect(limitWl.body.code).toBe('WAITLIST_LIMIT_REACHED');

      // GET /waitlist/my & GET /owner/waitlist & cross-owner 403
      const myWl = await request(app.getHttpServer())
        .get('/api/v1/waitlist/my?status=WAITING')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(myWl.body.total).toBe(5);

      const ownerWl = await request(app.getHttpServer())
        .get(`/api/v1/owner/waitlist?branchId=${branchPolicyId}&date=${futureDay1}&status=WAITING`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(ownerWl.body.total).toBe(1);
      expect(ownerWl.body.data[0].customer.id).toBe(cust1Id);

      // Owner B trying to read Owner A's branch waitlist -> 403
      await request(app.getHttpServer())
        .get(`/api/v1/owner/waitlist?branchId=${branchPolicyId}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // DELETE /waitlist/:id — Cross-customer IDOR -> 404; own -> 200
      const idorDel = await request(app.getHttpServer())
        .delete(`/api/v1/waitlist/${cust1WlIds[0]}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust2Token}`)
        .expect(404);
      expect(idorDel.body.code).toBe('WAITLIST_ENTRY_NOT_FOUND');

      const ownDel = await request(app.getHttpServer())
        .delete(`/api/v1/waitlist/${cust1WlIds[0]}`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(ownDel.body.cancelled).toBe(true);

      // AUTO-NOTIFY INTEGRATION TEST:
      // 1) Customer 1 books Branch Policy on futureDay4 at 10:00
      const targetBk = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          branchId: branchPolicyId,
          staffId: staffPolicyId,
          serviceIds: [svcA30Id],
          date: futureDay4,
          startTime: '10:00',
        })
        .expect(201);

      // 2) Customer 2 joins waitlist for Branch Policy on futureDay4
      const cust2Wl = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchPolicyId}/waitlist`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust2Token}`)
        .send({
          date: futureDay4,
          staffId: staffPolicyId,
        })
        .expect(201);
      expect(cust2Wl.body.status).toBe(WaitlistStatus.WAITING);

      // 3) Customer 1 cancels their booking (>48h out -> 200) -> auto-notifies Customer 2!
      await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${targetBk.body.id}/cancel`)
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ reason: 'Cannot make it on day 4' })
        .expect(200);

      // 4) Verify Customer 2's waitlist entry transitioned WAITING -> NOTIFIED with notifiedAt !== null
      const updatedWl = await prisma.waitlistEntry.findUnique({ where: { id: cust2Wl.body.id } });
      expect(updatedWl?.status).toBe(WaitlistStatus.NOTIFIED);
      expect(updatedWl?.notifiedAt).toBeTruthy();

      // 5) Verify Customer 2 received WAITLIST_SLOT_OPENED notification
      const wlNotif = await prisma.notification.findFirst({
        where: { userId: cust2Id, type: NotificationType.WAITLIST_SLOT_OPENED },
        orderBy: { createdAt: 'desc' },
      });
      expect(wlNotif).toBeTruthy();
      expect((wlNotif!.data as any)?.waitlistEntryId).toBe(cust2Wl.body.id);
    });
  });

  // =========================================================================
  // 8. PRODUCTION POLISH (REQUEST-ID, ATOMIC BRANCH LIMIT RACE, ORPHAN CLEANUP, VIDEO MAGIC BYTES, LATENCY)
  // =========================================================================
  describe('8. Production Scale & Security Polish (Request-ID, Atomic branchLimit, Media Cleanup, Video Magic Bytes & Latency)', () => {
    it('8.1 Request-ID Middleware echoes valid X-Request-Id, generates safe UUID otherwise, and includes requestId in error envelopes', async () => {
      // Auto-generated X-Request-Id when omitted
      const autoRes = await request(app.getHttpServer())
        .get('/api/v1/health')
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(autoRes.headers['x-request-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      // Valid incoming X-Request-Id echoed verbatim on success
      const echoRes = await request(app.getHttpServer())
        .get('/api/v1/health')
        .set('X-Forwarded-For', nextIp())
        .set('X-Request-Id', 'test-trace-123')
        .expect(200);
      expect(echoRes.headers['x-request-id']).toBe('test-trace-123');

      // Error envelope includes requestId
      const errRes = await request(app.getHttpServer())
        .get('/api/v1/salons/00000000-0000-4000-8000-000000000000')
        .set('X-Forwarded-For', nextIp())
        .set('X-Request-Id', 'test-trace-123')
        .expect(404);
      expect(errRes.headers['x-request-id']).toBe('test-trace-123');
      expect(errRes.body.requestId).toBe('test-trace-123');

      // Unsafe incoming X-Request-Id replaced with fresh UUID
      const unsafeRes = await request(app.getHttpServer())
        .get('/api/v1/health')
        .set('X-Forwarded-For', nextIp())
        .set('X-Request-Id', 'bad<script>!!')
        .expect(200);
      expect(unsafeRes.headers['x-request-id']).not.toBe('bad<script>!!');
      expect(unsafeRes.headers['x-request-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    });

    it('8.2 Atomic branchLimit race (Promise.all): 3 parallel POST /owner/branches with limit=2 (1 existing) -> strictly 1 succeeds (201) and 2 fail (409)', async () => {
      const imgs = await Promise.all([
        seedMediaAsset(ownerRaceId, MediaPurpose.BRANCH_IMAGE),
        seedMediaAsset(ownerRaceId, MediaPurpose.BRANCH_IMAGE),
        seedMediaAsset(ownerRaceId, MediaPurpose.BRANCH_IMAGE),
      ]);

      const responses = await Promise.all(
        imgs.map((img, idx) =>
          request(app.getHttpServer())
            .post('/api/v1/owner/branches')
            .set('X-Forwarded-For', nextIp())
            .set('Authorization', `Bearer ${ownerRaceToken}`)
            .send({
              name: `Race Branch Attempt ${idx + 1}`,
              phone: `0300123456${idx}`,
              addressLine: `Plot ${idx + 10}, DHA Phase 6, Karachi`,
              cityId: karachiCityId,
              type: SalonType.UNISEX,
              imageIds: [img.id],
            }),
        ),
      );

      const created = responses.filter((r) => r.status === 201);
      const rejected = responses.filter((r) => r.status === 409 || r.status === 403);

      expect(created.length).toBe(1);
      expect(rejected.length).toBe(2);

      const finalCount = await prisma.branch.count({ where: { brandId: brandRaceId } });
      expect(finalCount).toBe(2);
    });

    it('8.3 Orphaned S3 Media Cleanup deletes >24h unused assets while preserving in-use and fresh (<24h) assets', async () => {
      const hours48Ago = new Date(Date.now() - 48 * 3_600_000);
      const oldOrphan = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE, {
        usedBy: null,
        createdAt: hours48Ago,
      });
      const oldInUse = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE, {
        usedBy: `TEST:KEEP:${runId}`,
        createdAt: hours48Ago,
      });
      const freshOrphan = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE, {
        usedBy: null,
        createdAt: new Date(),
      });

      const deleteSpy = jest.spyOn(mediaService, 'deleteKeys').mockResolvedValue(undefined);
      try {
        const result = await mediaCleanupService.cleanupOrphanedMedia(24);
        expect(result.deletedCount).toBeGreaterThanOrEqual(1);
        expect(deleteSpy).toHaveBeenCalled();
        const deletedKeys = deleteSpy.mock.calls.flatMap((call) => call[0]);
        expect(deletedKeys).toContain(oldOrphan.key);
        expect(deletedKeys).not.toContain(oldInUse.key);
        expect(deletedKeys).not.toContain(freshOrphan.key);
      } finally {
        deleteSpy.mockRestore();
      }

      const [orphanRow, inUseRow, freshRow] = await Promise.all([
        prisma.mediaAsset.findUnique({ where: { id: oldOrphan.id } }),
        prisma.mediaAsset.findUnique({ where: { id: oldInUse.id } }),
        prisma.mediaAsset.findUnique({ where: { id: freshOrphan.id } }),
      ]);
      expect(orphanRow).toBeNull();
      expect(inUseRow).toBeTruthy();
      expect(freshRow).toBeTruthy();
    });

    it('8.4 Direct S3 Video Magic-Byte Check rejects spoofed bytes (400 INVALID_MEDIA_CONTENT) and confirms valid MP4/WebM headers', async () => {
      // 1) Spoofed HTML bytes uploaded as video/mp4 -> 400 INVALID_MEDIA_CONTENT & S3 delete triggered
      const spoofPresign = await request(app.getHttpServer())
        .post('/api/v1/media/presigned-url')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          purpose: 'POST_VIDEO',
          contentType: 'video/mp4',
          sizeBytes: 1024,
          durationSec: 10,
        })
        .expect(201);

      let deleteTriggered = false;
      const s3SendSpy = jest
        .spyOn((mediaService as any).s3, 'send')
        .mockImplementation(async (cmd: unknown) => {
          if (cmd instanceof HeadObjectCommand) {
            return { ContentLength: 1024, ContentType: 'video/mp4' };
          }
          if (cmd instanceof GetObjectCommand) {
            return { Body: Buffer.from('<html><script>alert(1)</script></html>') };
          }
          if (cmd instanceof DeleteObjectsCommand) {
            deleteTriggered = true;
            return {};
          }
          return {};
        });

      try {
        const spoofRes = await request(app.getHttpServer())
          .post(`/api/v1/media/${spoofPresign.body.id}/confirm`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(400);
        expect(spoofRes.body.code).toBe('INVALID_MEDIA_CONTENT');
        expect(deleteTriggered).toBe(true);
      } finally {
        s3SendSpy.mockRestore();
      }

      // 2) Valid MP4 magic bytes ('ftyp' at bytes 4..8) -> 200 confirmed
      const mp4Presign = await request(app.getHttpServer())
        .post('/api/v1/media/presigned-url')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          purpose: 'POST_VIDEO',
          contentType: 'video/mp4',
          sizeBytes: 2048,
          durationSec: 12,
        })
        .expect(201);

      const validMp4Header = Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
      ]);
      const s3Mp4Spy = jest
        .spyOn((mediaService as any).s3, 'send')
        .mockImplementation(async (cmd: unknown) => {
          if (cmd instanceof HeadObjectCommand) {
            return { ContentLength: 2048, ContentType: 'video/mp4' };
          }
          if (cmd instanceof GetObjectCommand) {
            return { Body: validMp4Header };
          }
          return {};
        });

      try {
        const okRes = await request(app.getHttpServer())
          .post(`/api/v1/media/${mp4Presign.body.id}/confirm`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200);
        expect(okRes.body.confirmed).toBe(true);
        expect(okRes.body.mimeType).toBe('video/mp4');
      } finally {
        s3Mp4Spy.mockRestore();
      }

      // 3) Valid WebM magic bytes (0x1a 0x45 0xdf 0xa3) -> 200 confirmed
      const webmPresign = await request(app.getHttpServer())
        .post('/api/v1/media/presigned-url')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          purpose: 'POST_VIDEO',
          contentType: 'video/webm',
          sizeBytes: 4096,
          durationSec: 15,
        })
        .expect(201);

      const validWebmHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
      const s3WebmSpy = jest
        .spyOn((mediaService as any).s3, 'send')
        .mockImplementation(async (cmd: unknown) => {
          if (cmd instanceof HeadObjectCommand) {
            return { ContentLength: 4096, ContentType: 'video/webm' };
          }
          if (cmd instanceof GetObjectCommand) {
            return { Body: validWebmHeader };
          }
          return {};
        });

      try {
        const okWebm = await request(app.getHttpServer())
          .post(`/api/v1/media/${webmPresign.body.id}/confirm`)
          .set('X-Forwarded-For', nextIp())
          .set('Authorization', `Bearer ${ownerAToken}`)
          .expect(200);
        expect(okWebm.body.confirmed).toBe(true);
        expect(okWebm.body.mimeType).toBe('video/webm');
      } finally {
        s3WebmSpy.mockRestore();
      }
    });

    it('8.5 Warm latency benchmarks across Sprint 5 endpoints (all < 250ms)', async () => {
      const bench = async (label: string, fn: () => Promise<unknown>) => {
        await fn(); // warmup
        const t0 = performance.now();
        await fn();
        const ms = Math.round((performance.now() - t0) * 100) / 100;
        return { label, ms };
      };

      const results = [
        await bench('GET /admin/dashboard', () =>
          request(app.getHttpServer())
            .get('/api/v1/admin/dashboard')
            .set('X-Forwarded-For', nextIp())
            .set('Authorization', `Bearer ${adminToken}`)
            .expect(200),
        ),
        await bench('GET /salons/available-now', () =>
          request(app.getHttpServer())
            .get('/api/v1/salons/available-now?lat=24.814&lng=67.031&radiusKm=10&withinMinutes=120')
            .set('X-Forwarded-For', nextIp())
            .set('Authorization', `Bearer ${cust1Token}`)
            .expect(200),
        ),
        await bench('GET /chat/conversations', () =>
          request(app.getHttpServer())
            .get('/api/v1/chat/conversations')
            .set('X-Forwarded-For', nextIp())
            .set('Authorization', `Bearer ${cust1Token}`)
            .expect(200),
        ),
        await bench('GET /client/home', () =>
          request(app.getHttpServer())
            .get('/api/v1/client/home?lat=24.814&lng=67.031&radiusKm=10')
            .set('X-Forwarded-For', nextIp())
            .set('Authorization', `Bearer ${cust1Token}`)
            .expect(200),
        ),
      ];

      // eslint-disable-next-line no-console
      console.log('\nSPRINT5_LATENCY_BENCHMARKS:', JSON.stringify(results));

      for (const r of results) {
        expect(r.ms).toBeLessThan(250);
      }
    });
  });
});
