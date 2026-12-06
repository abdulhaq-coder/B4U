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
  localDateTimeToUtc,
} from '../src/common/utils/time.util';
import { MailService } from '../src/modules/mail/mail.service';
import { PrismaService } from '../src/prisma/prisma.service';

const ALL_WEEKDAYS: Weekday[] = [
  Weekday.MONDAY,
  Weekday.TUESDAY,
  Weekday.WEDNESDAY,
  Weekday.THURSDAY,
  Weekday.FRIDAY,
  Weekday.SATURDAY,
  Weekday.SUNDAY,
];

describe('Client Sprint 2 — Client Home, Saved Salons, Stylist Search, Dual Reviews, Reschedule & Rating Recomputation E2E', () => {
  jest.setTimeout(120000);

  let app: INestApplication;
  let prisma: PrismaService;

  const runId = Date.now();
  const otpSecret =
    process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';
  const defaultPassword = 'Password123!';

  const ownerAEmail = `cs2_owner_a_${runId}@example.com`;
  const ownerBEmail = `cs2_owner_b_${runId}@example.com`;
  const cust1Email = `cs2_cust1_${runId}@example.com`;
  const cust2Email = `cs2_cust2_${runId}@example.com`;
  const custDeleteEmail = `cs2_custdel_${runId}@example.com`;

  let adminToken = '';
  let ownerAToken = '';
  let ownerAId = '';
  let ownerBId = '';
  let cust1Token = '';
  let cust1Id = '';
  let cust2Token = '';
  let cust2Id = '';
  let custDeleteToken = '';
  let custDeleteId = '';

  let karachiCityId = '';
  let lahoreCityId = '';
  let categoryId = '';

  // Brands & Branches
  let brandAId = '';
  let branchMainId = ''; // Approved, Featured, Karachi (24.8615, 67.0020) ~0.12km from viewer
  let branchSecondId = ''; // Approved, Not Featured, Karachi (24.8800, 67.0300) ~3.6km from viewer
  let branchPendingId = ''; // PENDING_APPROVAL
  let branchSuspendedId = ''; // SUSPENDED

  let brandBId = '';
  let branchLahoreId = ''; // Approved, Featured, Lahore (31.5204, 74.3587)

  // Services on Brand A
  let svcHair60Id = ''; // 60 min, 2000 PKR
  let svcFacial45Id = ''; // 45 min, 1500 PKR
  let svcDisabledOnMainId = ''; // Unavailable via BranchService override on branchMain

  // Staff on branchMain
  let staffA1Id = ''; // Online, COMMISSION 20%, Hair60 + Facial45
  let staffA2Id = ''; // Online, COMMISSION 35%, Hair60 + Facial45
  let staffAUnassignedId = ''; // Online, SALARY, Facial45 ONLY
  let staffOfflineId = ''; // Offline, Hair60
  let staffSoftDeletedId = ''; // Soft-deleted, Hair60

  const staffA1FullName = `Zara UniqueStylist ${runId}`;
  const staffA1Title = `Bridal Contour Maestro ${runId}`;
  const staffOfflineFullName = `Offline GhostStylist ${runId}`;
  const staffOfflineTitle = `Hidden GhostRole ${runId}`;
  const staffDeletedFullName = `Deleted ArchivedStylist ${runId}`;
  const staffDeletedTitle = `Archived UniqueRole ${runId}`;

  // Dynamic future dates in Asia/Karachi
  let todayKarachi = '';
  let yesterdayKarachi = '';
  let dateHomeBase = ''; // +15..+25 for home upcoming bookings (never colliding with reschedule dates)
  let dateResched1 = ''; // +3
  let dateResched2 = ''; // +4
  let dateHoliday = ''; // +5
  let dateTimeOff = ''; // +6
  let dateRace = ''; // +7

  let ipCounter = 1;
  const nextIp = () => {
    ipCounter += 1;
    const third = Math.floor(ipCounter / 250) % 250;
    const fourth = (ipCounter % 250) + 1;
    return `10.92.${third}.${fourth}`;
  };

  const registerAndVerify = async (
    email: string,
    fullName: string,
    role: 'CUSTOMER' | 'OWNER',
    cityId: string,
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
        password: defaultPassword,
        confirmPassword: defaultPassword,
        acceptTerms: true,
      })
      .expect(201);

    const code = '246810';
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
          dateOfBirth: '1997-04-20',
          phone,
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId,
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
        key: `${purpose.toLowerCase()}/${ownerUserId}/cs2-${randomUUID()}.webp`,
        mimeType: 'image/webp',
        width: 800,
        height: 600,
        sizeBytes: 32_000,
        confirmedAt: new Date(),
      },
    });
    return asset.id;
  };

  const seedDirectBooking = async (params: {
    customerId: string;
    customerName: string;
    branchId: string;
    brandId: string;
    staffId: string;
    status: BookingStatus;
    startsAt: Date;
    durationMin?: number;
    serviceId?: string;
    serviceName?: string;
    price?: number;
  }) => {
    const durationMin = params.durationMin ?? 60;
    const price = params.price ?? 2000;
    const endsAt = new Date(params.startsAt.getTime() + durationMin * 60_000);
    return prisma.booking.create({
      data: {
        bookingCode: `CS2-${randomUUID().slice(0, 8).toUpperCase()}`,
        brandId: params.brandId,
        branchId: params.branchId,
        staffId: params.staffId,
        customerId: params.customerId,
        customerName: params.customerName,
        customerPhone: '+923001112233',
        source: BookingSource.APP,
        status: params.status,
        startsAt: params.startsAt,
        endsAt,
        totalDurationMin: durationMin,
        totalPrice: price,
        discountAmount: 0,
        currency: 'PKR',
        earningTypeSnapshot: EarningType.COMMISSION,
        commissionTotal: Math.round(price * 0.2),
        paymentMethod: PaymentMethod.CASH,
        paymentStatus:
          params.status === BookingStatus.COMPLETED ? PaymentStatus.PAID : PaymentStatus.UNPAID,
        paidAt: params.status === BookingStatus.COMPLETED ? endsAt : null,
        completedAt: params.status === BookingStatus.COMPLETED ? endsAt : null,
        acceptedAt:
          params.status === BookingStatus.CONFIRMED || params.status === BookingStatus.COMPLETED
            ? new Date()
            : null,
        cancelledAt: params.status === BookingStatus.CANCELLED ? new Date() : null,
        noShowAt: params.status === BookingStatus.NO_SHOW ? new Date() : null,
        items: {
          create: [
            {
              serviceId: params.serviceId ?? svcHair60Id,
              itemName: params.serviceName ?? 'Signature Haircut 60',
              unitPrice: price,
              durationMin,
              commissionPercent: 20,
              commissionAmount: Math.round(price * 0.2),
              sortOrder: 0,
            },
          ],
        },
      },
    });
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

    const now = new Date();
    todayKarachi = getLocalDateString(now, 'Asia/Karachi');
    yesterdayKarachi = addDaysToDateString(todayKarachi, -1);
    dateResched1 = addDaysToDateString(todayKarachi, 3);
    dateResched2 = addDaysToDateString(todayKarachi, 4);
    dateHoliday = addDaysToDateString(todayKarachi, 5);
    dateTimeOff = addDaysToDateString(todayKarachi, 6);
    dateRace = addDaysToDateString(todayKarachi, 7);
    dateHomeBase = addDaysToDateString(todayKarachi, 15);

    // Fetch 2 distinct active cities (Karachi & Lahore)
    const cities = await prisma.city.findMany({
      where: { isActive: true, countryCode: 'PK' },
      orderBy: { name: 'asc' },
    });
    const karachi = cities.find((c) => c.name.toLowerCase() === 'karachi') ?? cities[0];
    const lahore =
      cities.find((c) => c.name.toLowerCase() === 'lahore') ??
      cities.find((c) => c.id !== karachi.id)!;
    karachiCityId = karachi.id;
    lahoreCityId = lahore.id;

    // Fetch an active service category
    const cat = await prisma.serviceCategory.findFirst({
      where: { isActive: true, parentId: null },
      orderBy: { sortOrder: 'asc' },
    });
    categoryId = cat!.id;

    // Admin login for RBAC negative verification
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

    // Register users
    const ownerA = await registerAndVerify(ownerAEmail, 'Owner Alpha', 'OWNER', karachiCityId);
    ownerAToken = ownerA.token;
    ownerAId = ownerA.userId;

    const ownerB = await registerAndVerify(ownerBEmail, 'Owner Beta', 'OWNER', lahoreCityId);
    ownerBId = ownerB.userId;

    const cust1 = await registerAndVerify(
      cust1Email,
      'Customer One',
      'CUSTOMER',
      karachiCityId,
      '03005550001',
    );
    cust1Token = cust1.token;
    cust1Id = cust1.userId;

    const cust2 = await registerAndVerify(
      cust2Email,
      'Customer Two',
      'CUSTOMER',
      karachiCityId,
      '03005550002',
    );
    cust2Token = cust2.token;
    cust2Id = cust2.userId;

    const custDel = await registerAndVerify(
      custDeleteEmail,
      'Customer Delete',
      'CUSTOMER',
      karachiCityId,
      '03005550003',
    );
    custDeleteToken = custDel.token;
    custDeleteId = custDel.userId;

    // Seed Brand A (Karachi)
    const logoAId = await seedMediaAsset(ownerAId, MediaPurpose.BRAND_LOGO);
    const coverA1Id = await seedMediaAsset(ownerAId, MediaPurpose.BRANCH_IMAGE);
    const coverA2Id = await seedMediaAsset(ownerAId, MediaPurpose.BRANCH_IMAGE);

    const brandA = await prisma.brand.create({
      data: {
        ownerId: ownerAId,
        name: `CS2 Atelier ${runId}`,
        bio: 'Client Sprint 2 Flagship Salon',
        logoId: logoAId,
        currency: 'PKR',
        verifiedAt: new Date(),
      },
    });
    brandAId = brandA.id;

    const bMain = await prisma.branch.create({
      data: {
        brandId: brandAId,
        name: 'Clifton Main',
        type: SalonType.LADIES,
        phone: '+923008880001',
        addressLine: 'Plot 12, Clifton Block 4',
        cityId: karachiCityId,
        latitude: 24.8615,
        longitude: 67.002,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        isFeatured: true,
        ratingAvg: 0,
        reviewsCount: 0,
        hours: {
          create: ALL_WEEKDAYS.map((day) => ({
            day,
            opensAtMin: 600, // 10:00
            closesAtMin: 1140, // 19:00
          })),
        },
        images: {
          create: [{ mediaId: coverA1Id, sortOrder: 0 }],
        },
      },
    });
    branchMainId = bMain.id;

    const bSecond = await prisma.branch.create({
      data: {
        brandId: brandAId,
        name: 'DHA Phase 6',
        type: SalonType.UNISEX,
        phone: '+923008880002',
        addressLine: 'Bukhari Commercial, DHA',
        cityId: karachiCityId,
        latitude: 24.88,
        longitude: 67.03,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        isFeatured: false,
        ratingAvg: 4.2,
        reviewsCount: 5,
        hours: {
          create: ALL_WEEKDAYS.map((day) => ({
            day,
            opensAtMin: 600,
            closesAtMin: 1140,
          })),
        },
        images: {
          create: [{ mediaId: coverA2Id, sortOrder: 0 }],
        },
      },
    });
    branchSecondId = bSecond.id;

    const bPending = await prisma.branch.create({
      data: {
        brandId: brandAId,
        name: 'Pending Branch',
        type: SalonType.UNISEX,
        phone: '+923008880003',
        addressLine: 'Pending Lane',
        cityId: karachiCityId,
        latitude: 24.862,
        longitude: 67.003,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.PENDING_APPROVAL,
        isFeatured: true,
      },
    });
    branchPendingId = bPending.id;

    const bSuspended = await prisma.branch.create({
      data: {
        brandId: brandAId,
        name: 'Suspended Branch',
        type: SalonType.UNISEX,
        phone: '+923008880004',
        addressLine: 'Suspended Lane',
        cityId: karachiCityId,
        latitude: 24.8625,
        longitude: 67.0035,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.SUSPENDED,
        isFeatured: true,
      },
    });
    branchSuspendedId = bSuspended.id;

    // Seed Brand B (Lahore)
    const brandB = await prisma.brand.create({
      data: {
        ownerId: ownerBId,
        name: `CS2 Lahore Luxe ${runId}`,
        bio: 'Lahore Featured Salon',
        currency: 'PKR',
        verifiedAt: new Date(),
      },
    });
    brandBId = brandB.id;

    const bLahore = await prisma.branch.create({
      data: {
        brandId: brandBId,
        name: 'Gulberg III',
        type: SalonType.LADIES,
        phone: '+923008880005',
        addressLine: 'MM Alam Road, Gulberg',
        cityId: lahoreCityId,
        latitude: 31.5204,
        longitude: 74.3587,
        timezone: 'Asia/Karachi',
        currency: 'PKR',
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        isFeatured: true,
        ratingAvg: 4.9,
        reviewsCount: 12,
      },
    });
    branchLahoreId = bLahore.id;

    // Seed Services on Brand A
    const sHair = await prisma.service.create({
      data: {
        brandId: brandAId,
        categoryId,
        name: 'Signature Haircut 60',
        description: 'Cut and styling',
        price: 2000,
        discountPercent: 0,
        durationMin: 60,
        isActive: true,
      },
    });
    svcHair60Id = sHair.id;

    const sFacial = await prisma.service.create({
      data: {
        brandId: brandAId,
        categoryId,
        name: 'Glow Facial 45',
        description: 'Hydrating facial',
        price: 1500,
        discountPercent: 0,
        durationMin: 45,
        isActive: true,
      },
    });
    svcFacial45Id = sFacial.id;

    const sDisabled = await prisma.service.create({
      data: {
        brandId: brandAId,
        categoryId,
        name: 'Disabled At Main Service',
        description: 'Forces filterCandidatesByBranchAvailability path on explore',
        price: 1000,
        discountPercent: 0,
        durationMin: 30,
        isActive: true,
      },
    });
    svcDisabledOnMainId = sDisabled.id;

    await prisma.branchService.create({
      data: {
        branchId: branchMainId,
        serviceId: svcDisabledOnMainId,
        isAvailable: false,
      },
    });

    // Seed Staff on branchMain
    const st1 = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchMainId,
        fullName: staffA1FullName,
        title: staffA1Title,
        phone: '+923007770001',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 20,
        isOnline: true,
        services: {
          create: [
            { serviceId: svcHair60Id, commissionPercent: 20, isSpecialty: true },
            { serviceId: svcFacial45Id, commissionPercent: 20, isSpecialty: false },
          ],
        },
      },
    });
    staffA1Id = st1.id;

    const st2 = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchMainId,
        fullName: `Hina SecondArtist ${runId}`,
        title: 'Senior Hair Specialist',
        phone: '+923007770002',
        earningType: EarningType.COMMISSION,
        defaultCommissionPercent: 35,
        isOnline: true,
        services: {
          create: [
            { serviceId: svcHair60Id, commissionPercent: 35, isSpecialty: true },
            { serviceId: svcFacial45Id, commissionPercent: 35, isSpecialty: false },
          ],
        },
      },
    });
    staffA2Id = st2.id;

    const stUnassigned = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchMainId,
        fullName: `Nadia FacialOnly ${runId}`,
        title: 'Esthetician',
        phone: '+923007770003',
        earningType: EarningType.SALARY,
        baseSalary: 45000,
        isOnline: true,
        services: {
          create: [{ serviceId: svcFacial45Id, commissionPercent: 0, isSpecialty: true }],
        },
      },
    });
    staffAUnassignedId = stUnassigned.id;

    const stOffline = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchMainId,
        fullName: staffOfflineFullName,
        title: staffOfflineTitle,
        phone: '+923007770004',
        earningType: EarningType.SALARY,
        baseSalary: 40000,
        isOnline: false,
        services: {
          create: [{ serviceId: svcHair60Id, commissionPercent: 0 }],
        },
      },
    });
    staffOfflineId = stOffline.id;

    const stDeleted = await prisma.staff.create({
      data: {
        brandId: brandAId,
        branchId: branchMainId,
        fullName: staffDeletedFullName,
        title: staffDeletedTitle,
        phone: '+923007770005',
        earningType: EarningType.SALARY,
        baseSalary: 40000,
        isOnline: false,
        deletedAt: new Date(),
        services: {
          create: [{ serviceId: svcHair60Id, commissionPercent: 0 }],
        },
      },
    });
    staffSoftDeletedId = stDeleted.id;

    // Seed Holiday on dateHoliday & Staff Time-Off on dateTimeOff (13:00-15:00 local)
    await prisma.branchHoliday.create({
      data: {
        brandId: brandAId,
        branchId: branchMainId,
        date: dateHoliday,
        isFullDay: true,
        reason: 'Annual Salon Maintenance Holiday',
      },
    });

    await prisma.staffTimeOff.create({
      data: {
        brandId: brandAId,
        branchId: branchMainId,
        staffId: staffA1Id,
        startsAt: localDateTimeToUtc(dateTimeOff, 780, 'Asia/Karachi'), // 13:00
        endsAt: localDateTimeToUtc(dateTimeOff, 900, 'Asia/Karachi'), // 15:00
        reason: 'Doctor Appointment',
      },
    });
  });

  afterAll(async () => {
    const userIds = [ownerAId, ownerBId, cust1Id, cust2Id, custDeleteId].filter(Boolean);
    const brandIds = [brandAId, brandBId].filter(Boolean);

    if (userIds.length > 0) {
      await prisma.savedSalon.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.review.deleteMany({ where: { authorId: { in: userIds } } });
    }
    if (brandIds.length > 0) {
      await prisma.booking.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.staffTimeOff.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.branchHoliday.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.service.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.branch.deleteMany({ where: { brandId: { in: brandIds } } });
      await prisma.brand.deleteMany({ where: { id: { in: brandIds } } });
    }
    if (userIds.length > 0) {
      await prisma.mediaAsset.deleteMany({ where: { ownerId: { in: userIds } } });
      await prisma.otpCode.deleteMany({
        where: {
          email: { in: [ownerAEmail, ownerBEmail, cust1Email, cust2Email, custDeleteEmail] },
        },
      });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await app.close();
  });

  // =========================================================================
  // 1. Client Home (GET /api/v1/client/home)
  // =========================================================================
  describe('1. Client Home Aggregator (GET /api/v1/client/home)', () => {
    it('1.1 Guest (unauthenticated) returns empty upcomingBookings, zero counters, isSaved=false, featured/nearby/popular carousels, and rejects unpaired lat/lng', async () => {
      // Unpaired coordinates rejected with 400
      const badLat = await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .query({ lat: 24.8607 })
        .set('X-Forwarded-For', nextIp())
        .expect(400);
      expect(badLat.body.code).toBe('INVALID_COORDINATES');

      const badLng = await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .query({ lng: 67.0011 })
        .set('X-Forwarded-For', nextIp())
        .expect(400);
      expect(badLng.body.code).toBe('INVALID_COORDINATES');

      // Out-of-range latitude -> 400
      await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .query({ lat: 95, lng: 67 })
        .set('X-Forwarded-For', nextIp())
        .expect(400);

      // Guest Karachi geo home
      const res = await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .query({
          lat: 24.8607,
          lng: 67.0011,
          radiusKm: 25,
          cityId: karachiCityId,
          limit: 20,
        })
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      expect(res.body.cityId).toBe(karachiCityId);
      expect(res.body.upcomingBookings).toEqual([]);
      expect(res.body.hasUpcomingBookings).toBe(false);
      expect(res.body.unreadNotificationsCount).toBe(0);
      expect(res.body.savedSalonsCount).toBe(0);

      // Featured carousel: ONLY isFeatured=true and APPROVED
      expect(res.body.featuredSalons.length).toBeGreaterThanOrEqual(1);
      for (const card of res.body.featuredSalons) {
        expect(card.isFeatured).toBe(true);
        expect(card.isSaved).toBe(false);
      }
      const featuredIds = res.body.featuredSalons.map((b: any) => b.id);
      expect(featuredIds).toContain(branchMainId);
      expect(featuredIds).not.toContain(branchSecondId);
      expect(featuredIds).not.toContain(branchPendingId);
      expect(featuredIds).not.toContain(branchSuspendedId);
      expect(featuredIds).not.toContain(branchLahoreId);

      // Nearby carousel: sorted by exact distanceKm ASC (branchMain before branchSecond)
      const nearbyIds = res.body.nearbySalons.map((b: any) => b.id);
      expect(nearbyIds).toContain(branchMainId);
      expect(nearbyIds).toContain(branchSecondId);
      expect(nearbyIds).not.toContain(branchLahoreId);
      expect(nearbyIds.indexOf(branchMainId)).toBeLessThan(nearbyIds.indexOf(branchSecondId));
      for (let i = 1; i < res.body.nearbySalons.length; i++) {
        expect(res.body.nearbySalons[i].distanceKm).toBeGreaterThanOrEqual(
          res.body.nearbySalons[i - 1].distanceKm,
        );
      }
      for (const card of res.body.nearbySalons) {
        expect(typeof card.distanceKm).toBe('number');
        expect(card.isSaved).toBe(false);
      }

      // Popular carousel: respects cityId
      const popularIds = res.body.popularSalons.map((b: any) => b.id);
      expect(popularIds).toContain(branchMainId);
      expect(popularIds).not.toContain(branchLahoreId);
      for (const card of res.body.popularSalons) {
        expect(card.cityId).toBe(karachiCityId);
        expect(card.isSaved).toBe(false);
      }

      // Lahore cityId filter returns Lahore branch in featured & popular
      const lahoreRes = await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .query({ cityId: lahoreCityId, limit: 20 })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(lahoreRes.body.cityId).toBe(lahoreCityId);
      expect(lahoreRes.body.popularSalons.map((b: any) => b.id)).toContain(branchLahoreId);
      expect(lahoreRes.body.popularSalons.map((b: any) => b.id)).not.toContain(branchMainId);
    });

    it('1.2 Logged-in Customer with ZERO bookings returns upcomingBookings=[], hasUpcomingBookings=false, and defaults cityId to user city', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      expect(res.body.cityId).toBe(karachiCityId);
      expect(res.body.upcomingBookings).toEqual([]);
      expect(res.body.hasUpcomingBookings).toBe(false);
      expect(res.body.savedSalonsCount).toBe(0);
    });

    it('1.3 Logged-in Customer with mixed bookings returns ONLY future PENDING|CONFIRMED sorted startsAt ASC (capped at 5) with branch, staff & services summary', async () => {
      // Seed 6 future PENDING/CONFIRMED bookings (out of order) + 1 past COMPLETED + 1 future CANCELLED + 1 future NO_SHOW
      const futureDay1 = addDaysToDateString(dateHomeBase, 1);
      const futureDay2 = addDaysToDateString(dateHomeBase, 2);
      const futureDay3 = addDaysToDateString(dateHomeBase, 3);
      const futureDay4 = addDaysToDateString(dateHomeBase, 4);
      const futureDay5 = addDaysToDateString(dateHomeBase, 5);
      const futureDay6 = addDaysToDateString(dateHomeBase, 6);
      const futureDay7 = addDaysToDateString(dateHomeBase, 7);
      const futureDay8 = addDaysToDateString(dateHomeBase, 8);

      const b6 = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.CONFIRMED,
        startsAt: localDateTimeToUtc(futureDay6, 660, 'Asia/Karachi'),
      });
      const b2 = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.CONFIRMED,
        startsAt: localDateTimeToUtc(futureDay2, 660, 'Asia/Karachi'),
      });
      const b1 = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.PENDING,
        startsAt: localDateTimeToUtc(futureDay1, 660, 'Asia/Karachi'),
      });
      const b4 = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.PENDING,
        startsAt: localDateTimeToUtc(futureDay4, 660, 'Asia/Karachi'),
      });
      const b3 = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.CONFIRMED,
        startsAt: localDateTimeToUtc(futureDay3, 660, 'Asia/Karachi'),
      });
      const b5 = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.CONFIRMED,
        startsAt: localDateTimeToUtc(futureDay5, 660, 'Asia/Karachi'),
      });

      // Non-upcoming statuses that MUST be excluded
      const bPastCompleted = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.COMPLETED,
        startsAt: new Date(Date.now() - 48 * 3_600_000),
      });
      const bFutureCancelled = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.CANCELLED,
        startsAt: localDateTimeToUtc(futureDay7, 660, 'Asia/Karachi'),
      });
      const bFutureNoShow = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.NO_SHOW,
        startsAt: localDateTimeToUtc(futureDay8, 660, 'Asia/Karachi'),
      });

      const res = await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      expect(res.body.hasUpcomingBookings).toBe(true);
      expect(res.body.upcomingBookings).toHaveLength(5);
      expect(res.body.upcomingBookings.map((b: any) => b.id)).toEqual([
        b1.id,
        b2.id,
        b3.id,
        b4.id,
        b5.id,
      ]);

      // Verify b6 (6th future), completed, cancelled, noShow are NOT included
      const returnedIds = res.body.upcomingBookings.map((b: any) => b.id);
      expect(returnedIds).not.toContain(b6.id);
      expect(returnedIds).not.toContain(bPastCompleted.id);
      expect(returnedIds).not.toContain(bFutureCancelled.id);
      expect(returnedIds).not.toContain(bFutureNoShow.id);

      // Verify rich booking card payload
      const firstCard = res.body.upcomingBookings[0];
      expect(firstCard.bookingCode).toBe(b1.bookingCode);
      expect(firstCard.status).toBe(BookingStatus.PENDING);
      expect(firstCard.date).toBe(futureDay1);
      expect(firstCard.startTime).toBe('11:00');
      expect(firstCard.endTime).toBe('12:00');
      expect(firstCard.totalDurationMin).toBe(60);
      expect(firstCard.totalPrice).toBe(2000);
      expect(firstCard.currency).toBe('PKR');
      expect(firstCard.branch.id).toBe(branchMainId);
      expect(firstCard.branch.branchName).toBe('Clifton Main');
      expect(firstCard.branch.coverUrl).toBeTruthy();
      expect(firstCard.branch.logoUrl).toBeTruthy();
      expect(firstCard.staff.id).toBe(staffA1Id);
      expect(firstCard.staff.fullName).toBe(staffA1FullName);
      expect(firstCard.servicesSummary).toContain('Signature Haircut 60');
      expect(Array.isArray(firstCard.items)).toBe(true);
      expect(firstCard.items).toHaveLength(1);
    });

    it('1.4 Reflects saved salons (isSaved=true across all 3 carousels), savedSalonsCount, unreadNotificationsCount, and satisfies <300ms local latency SLA', async () => {
      // Save branchMain for cust1
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchMainId}/save`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      // Seed 2 unread + 1 read notification for cust1
      await prisma.notification.createMany({
        data: [
          {
            userId: cust1Id,
            type: NotificationType.BOOKING_CONFIRMED,
            title: 'Unread 1',
            body: 'Body 1',
            readAt: null,
          },
          {
            userId: cust1Id,
            type: NotificationType.BOOKING_REMINDER,
            title: 'Unread 2',
            body: 'Body 2',
            readAt: null,
          },
          {
            userId: cust1Id,
            type: NotificationType.BOOKING_COMPLETED,
            title: 'Already Read',
            body: 'Read Body',
            readAt: new Date(),
          },
        ],
      });

      const expectedUnread = await prisma.notification.count({
        where: { userId: cust1Id, readAt: null },
      });
      expect(expectedUnread).toBeGreaterThanOrEqual(2);

      // Warm-up call then timed SLA call
      await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .query({ lat: 24.8607, lng: 67.0011, cityId: karachiCityId, limit: 20 })
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      const t0 = performance.now();
      const res = await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .query({ lat: 24.8607, lng: 67.0011, cityId: karachiCityId, limit: 20 })
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const elapsedMs = performance.now() - t0;

      expect(res.body.savedSalonsCount).toBe(1);
      expect(res.body.unreadNotificationsCount).toBe(expectedUnread);

      const featMain = res.body.featuredSalons.find((b: any) => b.id === branchMainId);
      const nearMain = res.body.nearbySalons.find((b: any) => b.id === branchMainId);
      const popMain = res.body.popularSalons.find((b: any) => b.id === branchMainId);
      const nearSecond = res.body.nearbySalons.find((b: any) => b.id === branchSecondId);

      expect(featMain?.isSaved).toBe(true);
      expect(nearMain?.isSaved).toBe(true);
      expect(popMain?.isSaved).toBe(true);
      expect(nearSecond?.isSaved).toBe(false);

      // Local latency SLA check (< 300ms)
      console.log(`[CS2 Benchmark] GET /api/v1/client/home warm latency: ${elapsedMs.toFixed(1)}ms`);
      expect(elapsedMs).toBeLessThan(300);

      // Cleanup cust1 save so suite 2 starts clean
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchMainId}/save`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
    });

    it('1.5 Strictly enforces Option A RBAC on GET /api/v1/client/home: blocks OWNER and ADMIN with 403 while allowing guest and CUSTOMER with 200', async () => {
      // Guest -> 200
      await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      // Customer -> 200
      await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      // Owner -> 403 Forbidden
      await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('X-Forwarded-For', nextIp())
        .expect(403);

      // Admin -> 403 Forbidden
      await request(app.getHttpServer())
        .get('/api/v1/client/home')
        .set('Authorization', `Bearer ${adminToken}`)
        .set('X-Forwarded-For', nextIp())
        .expect(403);
    });
  });

  // =========================================================================
  // 2. Saved / Favorite Salons
  // =========================================================================
  describe('2. Saved / Favorite Salons (POST /salons/:branchId/save, GET /salons/saved, isSaved propagation)', () => {
    it('2.1 Blocks unauthenticated access with 401, blocks OWNER & ADMIN with 403, and rejects non-approved/non-existent branches with 404', async () => {
      // Unauthenticated -> 401
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchMainId}/save`)
        .set('X-Forwarded-For', nextIp())
        .expect(401);

      await request(app.getHttpServer())
        .get('/api/v1/salons/saved')
        .set('X-Forwarded-For', nextIp())
        .expect(401);

      // OWNER -> 403 Forbidden on both save & saved
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchMainId}/save`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('X-Forwarded-For', nextIp())
        .expect(403);

      await request(app.getHttpServer())
        .get('/api/v1/salons/saved')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('X-Forwarded-For', nextIp())
        .expect(403);

      // ADMIN -> 403 Forbidden on both save & saved
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchMainId}/save`)
        .set('Authorization', `Bearer ${adminToken}`)
        .set('X-Forwarded-For', nextIp())
        .expect(403);

      await request(app.getHttpServer())
        .get('/api/v1/salons/saved')
        .set('Authorization', `Bearer ${adminToken}`)
        .set('X-Forwarded-For', nextIp())
        .expect(403);

      const pendingRes = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchPendingId}/save`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(404);
      expect(pendingRes.body.code).toBe('SALON_NOT_FOUND');

      const suspRes = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchSuspendedId}/save`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(404);
      expect(suspRes.body.code).toBe('SALON_NOT_FOUND');

      const missingRes = await request(app.getHttpServer())
        .post(`/api/v1/salons/${randomUUID()}/save`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(404);
      expect(missingRes.body.code).toBe('SALON_NOT_FOUND');
    });

    it('2.2 Toggles ON -> OFF -> ON accurately and handles parallel Promise.all double-save concurrency with zero 500s', async () => {
      const on1 = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchMainId}/save`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(on1.body).toEqual({
        branchId: branchMainId,
        saved: true,
        savedSalonsCount: 1,
      });

      const off1 = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchMainId}/save`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(off1.body).toEqual({
        branchId: branchMainId,
        saved: false,
        savedSalonsCount: 0,
      });

      // Parallel double-save race on unsaved branch (5 concurrent toggles)
      const raceResults = await Promise.all(
        Array.from({ length: 5 }, () =>
          request(app.getHttpServer())
            .post(`/api/v1/salons/${branchMainId}/save`)
            .set('Authorization', `Bearer ${cust2Token}`)
            .set('X-Forwarded-For', nextIp()),
        ),
      );
      for (const r of raceResults) {
        expect(r.status).toBe(200);
        expect(typeof r.body.saved).toBe('boolean');
        expect(r.body.savedSalonsCount).toBeGreaterThanOrEqual(0);
      }

      // Ensure DB has at most 1 savedSalon row for (cust2, branchMain)
      const countAfterRace = await prisma.savedSalon.count({
        where: { userId: cust2Id, branchId: branchMainId },
      });
      expect(countAfterRace).toBeLessThanOrEqual(1);

      // Normalize state: ensure branchMain is saved=false before 2.3 ordering test
      if (countAfterRace === 1) {
        await request(app.getHttpServer())
          .post(`/api/v1/salons/${branchMainId}/save`)
          .set('Authorization', `Bearer ${cust2Token}`)
          .set('X-Forwarded-For', nextIp())
          .expect(200);
      }
    });

    it('2.3 GET /salons/saved orders newest-first, paginates, computes distanceKm (rejects unpaired lat/lng), excludes suspended branches, and propagates isSaved on explore & profile', async () => {
      // Save branchSecond first, then branchMain so branchMain is newest
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchSecondId}/save`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      await new Promise((r) => setTimeout(r, 30));

      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchMainId}/save`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      // Unpaired lat -> 400
      const badCoords = await request(app.getHttpServer())
        .get('/api/v1/salons/saved')
        .query({ lat: 24.8607 })
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(400);
      expect(badCoords.body.code).toBe('INVALID_COORDINATES');

      // Full list with paired coords
      const savedRes = await request(app.getHttpServer())
        .get('/api/v1/salons/saved')
        .query({ lat: 24.8607, lng: 67.0011 })
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      expect(savedRes.body.total).toBe(2);
      expect(savedRes.body.data).toHaveLength(2);
      expect(savedRes.body.data[0].branchId).toBe(branchMainId);
      expect(savedRes.body.data[1].branchId).toBe(branchSecondId);
      expect(savedRes.body.data[0].isSaved).toBe(true);
      expect(typeof savedRes.body.data[0].distanceKm).toBe('number');
      expect(typeof savedRes.body.data[1].distanceKm).toBe('number');
      expect(savedRes.body.data[0].distanceKm).toBeLessThan(savedRes.body.data[1].distanceKm);

      // Pagination check
      const page1 = await request(app.getHttpServer())
        .get('/api/v1/salons/saved')
        .query({ page: 1, limit: 1 })
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(page1.body.total).toBe(2);
      expect(page1.body.totalPages).toBe(2);
      expect(page1.body.data).toHaveLength(1);
      expect(page1.body.data[0].branchId).toBe(branchMainId);

      const page2 = await request(app.getHttpServer())
        .get('/api/v1/salons/saved')
        .query({ page: 2, limit: 1 })
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(page2.body.data).toHaveLength(1);
      expect(page2.body.data[0].branchId).toBe(branchSecondId);

      // Temporarily suspend branchSecond -> must be excluded from GET /salons/saved
      await prisma.branch.update({
        where: { id: branchSecondId },
        data: { status: BranchStatus.SUSPENDED },
      });
      try {
        const afterSuspend = await request(app.getHttpServer())
          .get('/api/v1/salons/saved')
          .set('Authorization', `Bearer ${cust2Token}`)
          .set('X-Forwarded-For', nextIp())
          .expect(200);
        expect(afterSuspend.body.total).toBe(1);
        expect(afterSuspend.body.data.map((d: any) => d.branchId)).toEqual([branchMainId]);
      } finally {
        await prisma.branch.update({
          where: { id: branchSecondId },
          data: { status: BranchStatus.APPROVED },
        });
      }

      // Unsave branchSecond so cust2 has ONLY branchMain saved, then verify isSaved propagation
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchSecondId}/save`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      // Authenticated GET /salons/explore
      const exploreAuth = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({ search: `CS2 Atelier ${runId}` })
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const cardMainAuth = exploreAuth.body.data.find((b: any) => b.id === branchMainId);
      const cardSecondAuth = exploreAuth.body.data.find((b: any) => b.id === branchSecondId);
      expect(cardMainAuth?.isSaved).toBe(true);
      expect(cardSecondAuth?.isSaved).toBe(false);

      // Guest GET /salons/explore
      const exploreGuest = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({ search: `CS2 Atelier ${runId}` })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      for (const b of exploreGuest.body.data) {
        expect(b.isSaved).toBe(false);
      }

      // Authenticated vs Guest GET /salons/:branchId
      const profAuth = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchMainId}`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(profAuth.body.isSaved).toBe(true);
      expect(profAuth.body.branch.isSaved).toBe(true);

      const profGuest = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchMainId}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(profGuest.body.isSaved).toBe(false);
      expect(profGuest.body.branch.isSaved).toBe(false);
    });
  });

  // =========================================================================
  // 3. Stylist Search on GET /salons/explore
  // =========================================================================
  describe('3. Stylist Search on GET /salons/explore', () => {
    it('3.1 Matches online active stylist by fullName and title (including with branch service override & geo), and excludes offline or soft-deleted stylists', async () => {
      // Online stylist fullName (non-geo)
      const byName = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({ search: staffA1FullName })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(byName.body.data.map((b: any) => b.id)).toEqual([branchMainId]);

      // Online stylist title (geo-filtered path too)
      const byTitleGeo = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({
          search: staffA1Title.toLowerCase(),
          lat: 24.8607,
          lng: 67.0011,
          radiusKm: 25,
        })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(byTitleGeo.body.data.map((b: any) => b.id)).toEqual([branchMainId]);

      // Offline stylist fullName -> must NOT return branchMain
      const byOfflineName = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({ search: staffOfflineFullName })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(byOfflineName.body.data).toHaveLength(0);

      // Offline stylist title -> must NOT return branchMain
      const byOfflineTitle = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({ search: staffOfflineTitle })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(byOfflineTitle.body.data).toHaveLength(0);

      // Soft-deleted stylist fullName & title -> must NOT return branchMain
      const byDeletedName = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({ search: staffDeletedFullName })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(byDeletedName.body.data).toHaveLength(0);

      const byDeletedTitle = await request(app.getHttpServer())
        .get('/api/v1/salons/explore')
        .query({ search: staffDeletedTitle })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(byDeletedTitle.body.data).toHaveLength(0);
    });
  });

  // =========================================================================
  // 4. Dual Salon + Stylist Booking Reviews, My Bookings Flags & Recomputation
  // =========================================================================
  describe('4. Dual Booking Reviews, My Bookings Flags, Concurrency, Edit/Delete & Account Deletion Recomputation', () => {
    let completedBooking1Id = '';
    let completedBooking2Id = '';
    let completedBookingRaceId = '';
    let review1Id = '';
    let review2Id = '';

    it('4.1 Blocks non-COMPLETED bookings (409), cross-customer IDOR (404), owner role (403), and invalid ratings (400)', async () => {
      const bPending = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.PENDING,
        startsAt: localDateTimeToUtc(addDaysToDateString(dateHomeBase, 10), 600, 'Asia/Karachi'),
      });
      const bConfirmed = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.CONFIRMED,
        startsAt: localDateTimeToUtc(addDaysToDateString(dateHomeBase, 11), 600, 'Asia/Karachi'),
      });
      const bCancelled = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.CANCELLED,
        startsAt: localDateTimeToUtc(addDaysToDateString(dateHomeBase, 12), 600, 'Asia/Karachi'),
      });

      for (const b of [bPending, bConfirmed, bCancelled]) {
        const res = await request(app.getHttpServer())
          .post(`/api/v1/bookings/${b.id}/review`)
          .set('Authorization', `Bearer ${cust1Token}`)
          .set('X-Forwarded-For', nextIp())
          .send({ rating: 5, comment: 'Too early!' })
          .expect(409);
        expect(res.body.code).toBe('BOOKING_NOT_COMPLETED');

        // Verify GET /bookings/:id shows canReview: false, hasReviewed: false
        const detail = await request(app.getHttpServer())
          .get(`/api/v1/bookings/${b.id}`)
          .set('Authorization', `Bearer ${cust1Token}`)
          .set('X-Forwarded-For', nextIp())
          .expect(200);
        expect(detail.body.hasReviewed).toBe(false);
        expect(detail.body.canReview).toBe(false);
        expect(detail.body.review).toBeNull();
      }

      // Seed 3 COMPLETED bookings for cust1 on branchMain + staffA1
      const c1 = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.COMPLETED,
        startsAt: new Date(Date.now() - 72 * 3_600_000),
      });
      completedBooking1Id = c1.id;

      const c2 = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.COMPLETED,
        startsAt: new Date(Date.now() - 60 * 3_600_000),
      });
      completedBooking2Id = c2.id;

      const cRace = await seedDirectBooking({
        customerId: cust2Id,
        customerName: 'CS2 Customer Two',
        branchId: branchSecondId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.COMPLETED,
        startsAt: new Date(Date.now() - 50 * 3_600_000),
      });
      completedBookingRaceId = cRace.id;

      // Cross-customer IDOR -> 404 BOOKING_NOT_FOUND
      const idorRes = await request(app.getHttpServer())
        .post(`/api/v1/bookings/${completedBooking1Id}/review`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ rating: 5, comment: 'IDOR attempt' })
        .expect(404);
      expect(idorRes.body.code).toBe('BOOKING_NOT_FOUND');

      // Owner role -> 403
      await request(app.getHttpServer())
        .post(`/api/v1/bookings/${completedBooking1Id}/review`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({ rating: 5, comment: 'Owner self-review' })
        .expect(403);

      // Validation failure (rating > 5 / staffRating < 1) -> 400
      await request(app.getHttpServer())
        .post(`/api/v1/bookings/${completedBooking1Id}/review`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ rating: 6, staffRating: 0 })
        .expect(400);
    });

    it('4.2 Dual booking review updates Branch + Staff real ratingAvg, notifies Owner, and flips hasReviewed/canReview on GET /bookings & GET /bookings/:id', async () => {
      // Before review: GET /bookings/:id and GET /bookings show hasReviewed=false, canReview=true, review=null
      const preDetail = await request(app.getHttpServer())
        .get(`/api/v1/bookings/${completedBooking1Id}`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(preDetail.body.hasReviewed).toBe(false);
      expect(preDetail.body.canReview).toBe(true);
      expect(preDetail.body.review).toBeNull();

      const preList = await request(app.getHttpServer())
        .get('/api/v1/bookings')
        .query({ status: 'completed', limit: 20 })
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const listRowPre = preList.body.data.find((b: any) => b.id === completedBooking1Id);
      expect(listRowPre.hasReviewed).toBe(false);
      expect(listRowPre.canReview).toBe(true);
      expect(listRowPre.review).toBeNull();

      // Submit dual review (salon=5, staff=4)
      const revRes = await request(app.getHttpServer())
        .post(`/api/v1/bookings/${completedBooking1Id}/review`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          rating: 5,
          comment: 'Spotless salon, punctual and welcoming!',
          staffRating: 4,
          staffComment: 'Zara did an awesome haircut!',
        })
        .expect(201);

      review1Id = revRes.body.id;
      expect(revRes.body.isVerifiedBooking).toBe(true);
      expect(revRes.body.bookingId).toBe(completedBooking1Id);
      expect(revRes.body.staffId).toBe(staffA1Id);
      expect(revRes.body.rating).toBe(5);
      expect(revRes.body.staffRating).toBe(4);
      expect(revRes.body.branchRatingAvg).toBe(5);
      expect(revRes.body.branchReviewsCount).toBe(1);
      expect(revRes.body.staffRatingAvg).toBe(4);
      expect(revRes.body.staffReviewsCount).toBe(1);

      // Verify DB Branch & Staff aggregates
      const [branchRow, staffRow] = await Promise.all([
        prisma.branch.findUniqueOrThrow({ where: { id: branchMainId } }),
        prisma.staff.findUniqueOrThrow({ where: { id: staffA1Id } }),
      ]);
      expect(branchRow.ratingAvg).toBe(5);
      expect(branchRow.reviewsCount).toBe(1);
      expect(Number(staffRow.ratingAvg)).toBe(4);
      expect(staffRow.reviewsCount).toBe(1);

      // Verify GET /salons/:branchId/staff returns real Staff ratingAvg=4 (not branch's 5!)
      const publicStaff = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchMainId}/staff`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const staffA1Card = publicStaff.body.data.find((s: any) => s.id === staffA1Id);
      expect(staffA1Card.ratingAvg).toBe(4);

      // Verify Owner received REVIEW_RECEIVED notification
      const ownerNotif = await prisma.notification.findFirst({
        where: {
          userId: ownerAId,
          type: NotificationType.REVIEW_RECEIVED,
        },
        orderBy: { createdAt: 'desc' },
      });
      expect(ownerNotif).toBeTruthy();
      expect((ownerNotif!.data as any).reviewId).toBe(review1Id);
      expect((ownerNotif!.data as any).bookingId).toBe(completedBooking1Id);
      expect((ownerNotif!.data as any).rating).toBe(5);
      expect((ownerNotif!.data as any).staffRating).toBe(4);

      // After review: GET /bookings/:id & GET /bookings flip flags & embed review
      const postDetail = await request(app.getHttpServer())
        .get(`/api/v1/bookings/${completedBooking1Id}`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(postDetail.body.hasReviewed).toBe(true);
      expect(postDetail.body.canReview).toBe(false);
      expect(postDetail.body.review).toMatchObject({
        id: review1Id,
        rating: 5,
        staffRating: 4,
      });

      const postList = await request(app.getHttpServer())
        .get('/api/v1/bookings')
        .query({ status: 'completed', limit: 20 })
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const listRowPost = postList.body.data.find((b: any) => b.id === completedBooking1Id);
      expect(listRowPost.hasReviewed).toBe(true);
      expect(listRowPost.canReview).toBe(false);
      expect(listRowPost.review.id).toBe(review1Id);
    });

    it('4.3 Concurrency duplicate review race (Promise.all): strictly 1x 201 and 1x 409 BOOKING_ALREADY_REVIEWED', async () => {
      const [r1, r2] = await Promise.all([
        request(app.getHttpServer())
          .post(`/api/v1/bookings/${completedBookingRaceId}/review`)
          .set('Authorization', `Bearer ${cust2Token}`)
          .set('X-Forwarded-For', nextIp())
          .send({ rating: 5, comment: 'Race attempt A' }),
        request(app.getHttpServer())
          .post(`/api/v1/bookings/${completedBookingRaceId}/review`)
          .set('Authorization', `Bearer ${cust2Token}`)
          .set('X-Forwarded-For', nextIp())
          .send({ rating: 5, comment: 'Race attempt B' }),
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);
      const conflictRes = r1.status === 409 ? r1 : r2;
      expect(conflictRes.body.code).toBe('BOOKING_ALREADY_REVIEWED');

      // Clean up race review on branchSecond so staffA1/branchMain math stays isolated
      const createdRes = r1.status === 201 ? r1 : r2;
      await request(app.getHttpServer())
        .delete(`/api/v1/reviews/${createdRes.body.id}`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
    });

    it('4.4 Returning customer 2nd visit review updates Branch & Staff averages (4.5), and PATCH/DELETE /reviews/:id recompute BOTH accurately', async () => {
      // Same customer (cust1) reviews 2nd completed booking on branchMain + staffA1: rating=3, staffRating=5
      const rev2Res = await request(app.getHttpServer())
        .post(`/api/v1/bookings/${completedBooking2Id}/review`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          rating: 3,
          comment: 'Busy weekend, still nice',
          staffRating: 5,
          staffComment: 'Zara was perfection on visit 2!',
        })
        .expect(201);

      review2Id = rev2Res.body.id;
      expect(rev2Res.body.branchRatingAvg).toBe(4); // (5 + 3) / 2
      expect(rev2Res.body.branchReviewsCount).toBe(2);
      expect(rev2Res.body.staffRatingAvg).toBe(4.5); // (4 + 5) / 2
      expect(rev2Res.body.staffReviewsCount).toBe(2);

      // Verify public /staff reflects 4.5
      const pubStaff = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchMainId}/staff`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(pubStaff.body.data.find((s: any) => s.id === staffA1Id).ratingAvg).toBe(4.5);

      // Edit review 2: rating 3 -> 4, staffRating 5 -> 3 => branch avg=(5+4)/2=4.5, staff avg=(4+3)/2=3.5
      const editRes = await request(app.getHttpServer())
        .patch(`/api/v1/reviews/${review2Id}`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          rating: 4,
          comment: 'Updated: actually great overall!',
          staffRating: 3,
          staffComment: 'Updated stylist note',
        })
        .expect(200);

      expect(editRes.body.rating).toBe(4);
      expect(editRes.body.staffRating).toBe(3);
      expect(editRes.body.branchSummary).toEqual({ ratingAvg: 4.5, reviewsCount: 2 });

      const staffAfterEdit = await prisma.staff.findUniqueOrThrow({ where: { id: staffA1Id } });
      expect(Number(staffAfterEdit.ratingAvg)).toBe(3.5);
      expect(staffAfterEdit.reviewsCount).toBe(2);

      // Delete review 2 => branch avg back to 5 (count 1), staff avg back to 4 (count 1)
      const delRes = await request(app.getHttpServer())
        .delete(`/api/v1/reviews/${review2Id}`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      expect(delRes.body.branchSummary).toEqual({ ratingAvg: 5, reviewsCount: 1 });

      const staffAfterDelete = await prisma.staff.findUniqueOrThrow({ where: { id: staffA1Id } });
      expect(Number(staffAfterDelete.ratingAvg)).toBe(4);
      expect(staffAfterDelete.reviewsCount).toBe(1);
    });

    it('4.5 Standalone POST /salons/:branchId/reviews duplicate protection returns 409 REVIEW_ALREADY_EXISTS cleanly', async () => {
      const firstStandalone = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchSecondId}/reviews`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ rating: 5, comment: 'Lovely standalone visit review!' })
        .expect(201);

      const dupStandalone = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchSecondId}/reviews`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ rating: 4, comment: 'Duplicate standalone review attempt!' })
        .expect(409);
      expect(dupStandalone.body.code).toBe('REVIEW_ALREADY_EXISTS');

      // Cleanup standalone review
      await request(app.getHttpServer())
        .delete(`/api/v1/reviews/${firstStandalone.body.id}`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);
    });

    it('4.6 Account deletion (DELETE /users/me) deletes authored reviews and recomputes BOTH Branch and Staff ratingAvg/reviewsCount', async () => {
      const delBooking = await seedDirectBooking({
        customerId: custDeleteId,
        customerName: 'CS2 Delete Target',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.COMPLETED,
        startsAt: new Date(Date.now() - 36 * 3_600_000),
      });

      // custDelete submits 1-star salon + 2-star staff review => branch=(5+1)/2=3, staff=(4+2)/2=3
      const delRev = await request(app.getHttpServer())
        .post(`/api/v1/bookings/${delBooking.id}/review`)
        .set('Authorization', `Bearer ${custDeleteToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({ rating: 1, comment: 'Low score before deletion', staffRating: 2 })
        .expect(201);
      expect(delRev.body.branchRatingAvg).toBe(3);
      expect(delRev.body.branchReviewsCount).toBe(2);
      expect(delRev.body.staffRatingAvg).toBe(3);
      expect(delRev.body.staffReviewsCount).toBe(2);

      // Delete custDelete's account
      await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', `Bearer ${custDeleteToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({ password: defaultPassword })
        .expect(200);
      custDeleteId = '';

      // Verify BOTH Branch and Staff ratings recomputed back to (5, count=1) and (4, count=1)
      const [branchAfter, staffAfter] = await Promise.all([
        prisma.branch.findUniqueOrThrow({ where: { id: branchMainId } }),
        prisma.staff.findUniqueOrThrow({ where: { id: staffA1Id } }),
      ]);
      expect(branchAfter.ratingAvg).toBe(5);
      expect(branchAfter.reviewsCount).toBe(1);
      expect(Number(staffAfter.ratingAvg)).toBe(4);
      expect(staffAfter.reviewsCount).toBe(1);
    });
  });

  // =========================================================================
  // 5. Customer Self-Reschedule (PATCH /bookings/:id/reschedule)
  // =========================================================================
  describe('5. Customer Self-Reschedule (PATCH /bookings/:id/reschedule)', () => {
    let primaryBookingId = '';

    it('5.1 Happy path on PENDING & CONFIRMED bookings (>2h out): moves slot, frees old slot, notifies owner, increments rescheduleCount 1->2->3, blocks 4th with 409 RESCHEDULE_LIMIT_REACHED', async () => {
      // Create booking on dateResched1 at 10:00 with staffA1 (starts as PENDING)
      const createRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchMainId,
          staffId: staffA1Id,
          serviceIds: [svcHair60Id],
          date: dateResched1,
          startTime: '10:00',
        })
        .expect(201);
      primaryBookingId = createRes.body.id;
      expect(createRes.body.status).toBe(BookingStatus.PENDING);
      expect(createRes.body.rescheduleCount).toBe(0);

      // Reschedule #1 (while PENDING): 10:00 -> 12:00 on dateResched1
      const r1 = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${primaryBookingId}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          date: dateResched1,
          startTime: '12:00',
          reason: 'Morning conflict',
        })
        .expect(200);
      expect(r1.body.startTime).toBe('12:00');
      expect(r1.body.endTime).toBe('13:00');
      expect(r1.body.rescheduleCount).toBe(1);
      expect(r1.body.rescheduledAt).toBeTruthy();

      // Verify old slot (10:00) is freed and new slot (12:00) is occupied on /slots
      const slotsAfter = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchMainId}/slots`)
        .query({ date: dateResched1, serviceIds: svcHair60Id, staffId: staffA1Id, slotIntervalMin: 60 })
        .set('X-Forwarded-For', nextIp())
        .expect(200);
      const availTimes = slotsAfter.body.slots.map((s: any) => s.startTime);
      expect(availTimes).toContain('10:00');
      expect(availTimes).not.toContain('12:00');

      // Verify owner received BOOKING_RESCHEDULED notification
      const ownerNotif = await prisma.notification.findFirst({
        where: {
          userId: ownerAId,
          type: NotificationType.BOOKING_RESCHEDULED,
        },
        orderBy: { createdAt: 'desc' },
      });
      expect(ownerNotif).toBeTruthy();
      expect((ownerNotif!.data as any).bookingId).toBe(primaryBookingId);

      // Owner accepts booking -> CONFIRMED
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/bookings/${primaryBookingId}/accept`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('X-Forwarded-For', nextIp())
        .expect(200);

      // Reschedule #2 (while CONFIRMED): 12:00 -> 14:00
      const r2 = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${primaryBookingId}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched1, startTime: '14:00' })
        .expect(200);
      expect(r2.body.status).toBe(BookingStatus.CONFIRMED);
      expect(r2.body.startTime).toBe('14:00');
      expect(r2.body.rescheduleCount).toBe(2);

      // Reschedule #3: 14:00 -> 16:00
      const r3 = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${primaryBookingId}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched1, startTime: '16:00' })
        .expect(200);
      expect(r3.body.rescheduleCount).toBe(3);

      // Reschedule #4 -> strictly 409 RESCHEDULE_LIMIT_REACHED
      const r4 = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${primaryBookingId}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched1, startTime: '11:00' })
        .expect(409);
      expect(r4.body.code).toBe('RESCHEDULE_LIMIT_REACHED');
    });

    it('5.2 Enforces 2-hour cutoff (409 RESCHEDULE_CUTOFF_PASSED) and rejects terminal statuses (COMPLETED, CANCELLED, NO_SHOW -> 409 INVALID_BOOKING_TRANSITION)', async () => {
      // Booking starting in 60 minutes (< 2h cutoff)
      const soonBooking = await seedDirectBooking({
        customerId: cust1Id,
        customerName: 'CS2 Customer One',
        branchId: branchMainId,
        brandId: brandAId,
        staffId: staffA1Id,
        status: BookingStatus.CONFIRMED,
        startsAt: new Date(Date.now() + 60 * 60_000),
      });

      const cutoffRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${soonBooking.id}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '11:00' })
        .expect(409);
      expect(cutoffRes.body.code).toBe('RESCHEDULE_CUTOFF_PASSED');

      // Terminal statuses
      for (const status of [BookingStatus.COMPLETED, BookingStatus.CANCELLED, BookingStatus.NO_SHOW]) {
        const terminalBooking = await seedDirectBooking({
          customerId: cust1Id,
          customerName: 'CS2 Customer One',
          branchId: branchMainId,
          brandId: brandAId,
          staffId: staffA1Id,
          status,
          startsAt: localDateTimeToUtc(dateResched2, 600, 'Asia/Karachi'),
        });

        const termRes = await request(app.getHttpServer())
          .patch(`/api/v1/bookings/${terminalBooking.id}/reschedule`)
          .set('Authorization', `Bearer ${cust1Token}`)
          .set('X-Forwarded-For', nextIp())
          .send({ date: dateResched2, startTime: '15:00' })
          .expect(409);
        expect(termRes.body.code).toBe('INVALID_BOOKING_TRANSITION');
      }
    });

    it('5.3 Rejects occupied slots (409), holidays (409), staff time-off (409), outside operating hours (400), and past times (400)', async () => {
      // Create a fresh booking to test all target-slot blocks
      const movable = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchMainId,
          staffId: staffA1Id,
          serviceIds: [svcHair60Id],
          date: dateResched2,
          startTime: '10:00',
        })
        .expect(201);

      // Occupy 15:00 on dateResched2 with cust2
      await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchMainId,
          staffId: staffA1Id,
          serviceIds: [svcHair60Id],
          date: dateResched2,
          startTime: '15:00',
        })
        .expect(201);

      // Occupied slot -> 409 SLOT_ALREADY_BOOKED
      const occRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${movable.body.id}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '15:00' })
        .expect(409);
      expect(occRes.body.code).toBe('SLOT_ALREADY_BOOKED');

      // Full-day holiday -> 409 BRANCH_HOLIDAY
      const holRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${movable.body.id}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateHoliday, startTime: '11:00' })
        .expect(409);
      expect(holRes.body.code).toBe('BRANCH_HOLIDAY');

      // Staff time-off (13:00-15:00 on dateTimeOff) -> 409 STAFF_ON_TIME_OFF
      const toRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${movable.body.id}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateTimeOff, startTime: '13:30' })
        .expect(409);
      expect(toRes.body.code).toBe('STAFF_ON_TIME_OFF');

      // Outside operating hours (08:00 before 10:00 open, and 18:30 ending after 19:00 close) -> 400
      const earlyRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${movable.body.id}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '08:00' })
        .expect(400);
      expect(earlyRes.body.code).toBe('OUTSIDE_OPERATING_HOURS');

      const lateRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${movable.body.id}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '18:30' })
        .expect(400);
      expect(lateRes.body.code).toBe('OUTSIDE_OPERATING_HOURS');

      // Past time -> 400 PAST_TIME_SLOT
      const pastRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${movable.body.id}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: yesterdayKarachi, startTime: '12:00' })
        .expect(400);
      expect(pastRes.body.code).toBe('PAST_TIME_SLOT');
    });

    it('5.4 Staff switching: rejects unassigned (400), offline/deleted (404), and succeeds for qualified online staff with commission recalculation', async () => {
      const bookingRes = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchMainId,
          staffId: staffA1Id,
          serviceIds: [svcHair60Id],
          date: dateResched2,
          startTime: '12:00',
        })
        .expect(201);
      const bookingId = bookingRes.body.id;

      // Verify initial commission is 20% of 2000 = 400
      const beforeRow = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
      expect(beforeRow.commissionTotal).toBe(400);

      // Unassigned staff (only has Facial45, not Hair60) -> 400 STAFF_NOT_ASSIGNED_TO_SERVICE
      const unassRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '13:00', staffId: staffAUnassignedId })
        .expect(400);
      expect(unassRes.body.code).toBe('STAFF_NOT_ASSIGNED_TO_SERVICE');

      // Offline staff -> 404 STAFF_NOT_FOUND
      const offRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '13:00', staffId: staffOfflineId })
        .expect(404);
      expect(offRes.body.code).toBe('STAFF_NOT_FOUND');

      // Soft-deleted staff -> 404 STAFF_NOT_FOUND
      const delStaffRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '13:00', staffId: staffSoftDeletedId })
        .expect(404);
      expect(delStaffRes.body.code).toBe('STAFF_NOT_FOUND');

      // Qualified online staffA2 (35% commission) -> 200 & commission recalculated to 700!
      const switchRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/reschedule`)
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '13:00', staffId: staffA2Id })
        .expect(200);
      expect(switchRes.body.staff.id).toBe(staffA2Id);
      expect(switchRes.body.startTime).toBe('13:00');
      expect(switchRes.body.rescheduleCount).toBe(1);

      const afterRow = await prisma.booking.findUniqueOrThrow({
        where: { id: bookingId },
        include: { items: true },
      });
      expect(afterRow.staffId).toBe(staffA2Id);
      expect(afterRow.commissionTotal).toBe(700);
      expect(afterRow.items[0].commissionPercent).toBe(35);
      expect(afterRow.items[0].commissionAmount).toBe(700);

      // IDOR: Customer B trying to reschedule Customer A's booking -> 404 BOOKING_NOT_FOUND
      const idorRes = await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/reschedule`)
        .set('Authorization', `Bearer ${cust2Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '16:00' })
        .expect(404);
      expect(idorRes.body.code).toBe('BOOKING_NOT_FOUND');

      // Owner role -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/reschedule`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '16:00' })
        .expect(403);

      // Unauth -> 401
      await request(app.getHttpServer())
        .patch(`/api/v1/bookings/${bookingId}/reschedule`)
        .set('X-Forwarded-For', nextIp())
        .send({ date: dateResched2, startTime: '16:00' })
        .expect(401);
    });

    it('5.5 Concurrency race (Promise.all): Customer A reschedules into slot X while Customer B books slot X simultaneously -> strictly 1 wins (200/201) and 1 fails (409 SLOT_ALREADY_BOOKED)', async () => {
      // Customer A starts with a booking at 10:00 on dateRace
      const custABooking = await request(app.getHttpServer())
        .post('/api/v1/bookings')
        .set('Authorization', `Bearer ${cust1Token}`)
        .set('X-Forwarded-For', nextIp())
        .send({
          branchId: branchMainId,
          staffId: staffA1Id,
          serviceIds: [svcHair60Id],
          date: dateRace,
          startTime: '10:00',
        })
        .expect(201);

      // Fire reschedule (10:00 -> 14:00) AND fresh booking (14:00) on the exact same staffA1 & slot X simultaneously
      const [reschedRes, createRes] = await Promise.all([
        request(app.getHttpServer())
          .patch(`/api/v1/bookings/${custABooking.body.id}/reschedule`)
          .set('Authorization', `Bearer ${cust1Token}`)
          .set('X-Forwarded-For', nextIp())
          .send({ date: dateRace, startTime: '14:00' }),
        request(app.getHttpServer())
          .post('/api/v1/bookings')
          .set('Authorization', `Bearer ${cust2Token}`)
          .set('X-Forwarded-For', nextIp())
          .send({
            branchId: branchMainId,
            staffId: staffA1Id,
            serviceIds: [svcHair60Id],
            date: dateRace,
            startTime: '14:00',
          }),
      ]);

      const winners = [reschedRes, createRes].filter((r) => r.status === 200 || r.status === 201);
      const conflicts = [reschedRes, createRes].filter((r) => r.status === 409);

      expect(winners).toHaveLength(1);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].body.code).toBe('SLOT_ALREADY_BOOKED');

      // Verify zero double-bookings in DB for staffA1 at 14:00 on dateRace
      const slotStartUtc = localDateTimeToUtc(dateRace, 840, 'Asia/Karachi');
      const slotEndUtc = localDateTimeToUtc(dateRace, 900, 'Asia/Karachi');
      const overlappingCount = await prisma.booking.count({
        where: {
          staffId: staffA1Id,
          status: { in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
          startsAt: { lt: slotEndUtc },
          endsAt: { gt: slotStartUtc },
        },
      });
      expect(overlappingCount).toBe(1);
    });
  });
});
