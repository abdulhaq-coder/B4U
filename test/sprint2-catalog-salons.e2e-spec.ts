import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { BranchStatus, MediaPurpose, SalonType, Weekday } from '@prisma/client';
import cookieParser from 'cookie-parser';
import { createHmac, randomUUID } from 'crypto';
import helmet from 'helmet';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

describe('Sprint 2 QA — Services, Branch Overrides, Deals, Explore Nearby Salons, Profile, Reviews & Posts Linking', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;

  const runId = Date.now();
  const otpSecret =
    process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

  const ownerAEmail = `s2cs_ownera_${runId}@example.com`;
  const ownerBEmail = `s2cs_ownerb_${runId}@example.com`;
  const ownerNoBrandEmail = `s2cs_nobrand_${runId}@example.com`;
  const cust1Email = `s2cs_cust1_${runId}@example.com`;
  const cust2Email = `s2cs_cust2_${runId}@example.com`;
  const cust3Email = `s2cs_cust3_${runId}@example.com`;

  let adminToken = '';
  let ownerAToken = '';
  let ownerAId = '';
  let ownerBToken = '';
  let ownerBId = '';
  let ownerNoBrandToken = '';
  let ownerNoBrandId = '';
  let cust1Token = '';
  let cust1Id = '';
  let cust2Token = '';
  let cust2Id = '';
  let cust3Token = '';
  let cust3Id = '';

  let karachiCityId = '';
  let lahoreCityId = '';

  let branchA1Id = ''; // Karachi Clifton (24.8138, 67.0300) LADIES APPROVED
  let branchA2Id = ''; // Karachi Gulshan (24.9200, 67.0900) LADIES APPROVED
  let draftBranchAId = ''; // Karachi DHA (24.8200, 67.0400) LADIES DRAFT
  let branchB1Id = ''; // Karachi DHA (24.8050, 67.0350) GENTS APPROVED
  let branchB2Id = ''; // Lahore Gulberg (31.5204, 74.3587) UNISEX APPROVED

  let rootCat1Id = '';
  let subCat1Id = '';
  let rootCat2Id = '';
  let subCat2Id = '';

  // Dedicated temporary categories created via Admin API (for Service category protection & isolated explore tests)
  let tempRootCatId = '';
  let tempSubCatId = '';

  // Created catalog entities shared across suites
  let svcA1Id = '';
  let svcA2Id = '';
  let svcA3Id = ''; // Uses tempRootCatId/tempSubCatId; marked unavailable on branchA2
  let svcAInactiveId = '';
  let svcB1Id = '';
  let svcA1Img1Id = '';
  let svcA1Img2Id = '';

  let dealA1Id = ''; // Featured, brand-wide (svcA1 + svcA2)
  let dealA2BranchOnlyId = ''; // Targeted ONLY to branchA1
  let dealAExpiredId = ''; // Expired deal
  let dealAFutureId = ''; // Future deal
  let dealB1Id = ''; // Owner B, targeted ONLY to branchB2 (Lahore)
  let dealA1ImgId = '';

  let linkedPostId = '';
  let review1Id = '';
  let review2Id = '';
  let review3Id = '';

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
          dateOfBirth: '1996-08-15',
          phone: '03005556677',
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
        key: `${purpose.toLowerCase()}/${ownerId}/s2cs-${randomUUID()}.webp`,
        mimeType: 'image/webp',
        width: 1200,
        height: 900,
        sizeBytes: 95_000,
        confirmedAt,
      },
    });
    return asset.id;
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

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

    // Clear insights cache before tests
    if (redis.isReady()) {
      const keys = await redis.getClient().keys('salons:insights:*');
      if (keys.length) await redis.getClient().del(...keys);
    }

    // Fetch cities
    const citiesRes = await request(app.getHttpServer())
      .get('/api/v1/locations/cities?countryCode=PK')
      .set('X-Forwarded-For', '10.30.0.1')
      .expect(200);

    const karachi = citiesRes.body.find((c: any) => c.name === 'Karachi') ?? citiesRes.body[0];
    const lahore = citiesRes.body.find((c: any) => c.name === 'Lahore') ?? citiesRes.body[1];
    karachiCityId = karachi.id;
    lahoreCityId = lahore.id;

    // Admin login
    const adminLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', '10.30.0.2')
      .send({
        email: process.env.ADMIN_EMAIL || 'admin@salon.local',
        password: process.env.ADMIN_PASSWORD || 'ChangeMe-Strong-Pass-123',
        role: 'ADMIN',
      })
      .expect(200);
    adminToken = adminLogin.body.accessToken;

    // Fetch seeded categories
    const catsRes = await request(app.getHttpServer())
      .get('/api/v1/categories')
      .set('X-Forwarded-For', '10.30.0.3')
      .expect(200);

    const rootsWithChildren = (catsRes.body.data as any[]).filter(
      (c) => Array.isArray(c.children) && c.children.length > 0,
    );
    expect(rootsWithChildren.length).toBeGreaterThanOrEqual(2);
    rootCat1Id = rootsWithChildren[0].id;
    subCat1Id = rootsWithChildren[0].children[0].id;
    rootCat2Id = rootsWithChildren[1].id;
    subCat2Id = rootsWithChildren[1].children[0].id;

    // Create dedicated temporary category + subcategory for service-protection & isolated explore filter tests
    const tempRootRes = await request(app.getHttpServer())
      .post('/api/v1/admin/categories')
      .set('X-Forwarded-For', '10.30.0.4')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: `QA Temp Rituals ${runId}`,
        icon: 'sparkles',
        genderScope: 'UNISEX',
      })
      .expect(201);
    tempRootCatId = tempRootRes.body.id;

    const tempSubRes = await request(app.getHttpServer())
      .post('/api/v1/admin/categories')
      .set('X-Forwarded-For', '10.30.0.4')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: `QA Temp Scalp Spa ${runId}`,
        parentId: tempRootCatId,
        genderScope: 'UNISEX',
      })
      .expect(201);
    tempSubCatId = tempSubRes.body.id;

    // Register actors
    const a = await registerAndVerify(ownerAEmail, 'Amina Owner A', 'OWNER', 'OwnerPass123', '10.30.0.10');
    ownerAToken = a.token;
    ownerAId = a.userId;

    const b = await registerAndVerify(ownerBEmail, 'Hamza Owner B', 'OWNER', 'OwnerPass123', '10.30.0.11');
    ownerBToken = b.token;
    ownerBId = b.userId;

    const nb = await registerAndVerify(ownerNoBrandEmail, 'NoBrand Owner', 'OWNER', 'OwnerPass123', '10.30.0.12');
    ownerNoBrandToken = nb.token;
    ownerNoBrandId = nb.userId;

    const c1 = await registerAndVerify(cust1Email, 'Hira Customer One', 'CUSTOMER', 'CustomerPass123', '10.30.0.13');
    cust1Token = c1.token;
    cust1Id = c1.userId;

    const c2 = await registerAndVerify(cust2Email, 'Maha Customer Two', 'CUSTOMER', 'CustomerPass123', '10.30.0.14');
    cust2Token = c2.token;
    cust2Id = c2.userId;

    const c3 = await registerAndVerify(cust3Email, 'Noor Customer Three', 'CUSTOMER', 'CustomerPass123', '10.30.0.15');
    cust3Token = c3.token;
    cust3Id = c3.userId;

    // Seed Brand A + 2 approved branches + 1 draft branch
    const brandALogo = await seedMediaAsset(ownerAId, MediaPurpose.BRAND_LOGO);
    const brandA = await prisma.brand.create({
      data: {
        ownerId: ownerAId,
        name: `Lumiere Luxe ${runId}`,
        bio: 'Signature bridal, hair, and skin artistry',
        logoId: brandALogo,
        verifiedAt: new Date(),
      },
    });
    await prisma.mediaAsset.update({
      where: { id: brandALogo },
      data: { usedBy: `BRAND:${brandA.id}` },
    });

    const bA1Img = await seedMediaAsset(ownerAId, MediaPurpose.BRANCH_IMAGE);
    const branchA1 = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'Clifton Flagship',
        phone: '+923001000001',
        addressLine: 'Block 4, Clifton, Karachi',
        cityId: karachiCityId,
        latitude: 24.8138,
        longitude: 67.03,
        type: SalonType.LADIES,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        images: { create: { mediaId: bA1Img, sortOrder: 0 } },
        hours: {
          create: [
            { day: Weekday.FRIDAY, opensAtMin: 840, closesAtMin: 1320 },
            { day: Weekday.MONDAY, opensAtMin: 600, closesAtMin: 1260 },
          ],
        },
      },
    });
    await prisma.mediaAsset.update({ where: { id: bA1Img }, data: { usedBy: `BRANCH:${branchA1.id}` } });
    branchA1Id = branchA1.id;

    const bA2Img = await seedMediaAsset(ownerAId, MediaPurpose.BRANCH_IMAGE);
    const branchA2 = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'Gulshan Studio',
        phone: '+923001000002',
        addressLine: 'Block 10-A, Gulshan-e-Iqbal, Karachi',
        cityId: karachiCityId,
        latitude: 24.92,
        longitude: 67.09,
        type: SalonType.LADIES,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        images: { create: { mediaId: bA2Img, sortOrder: 0 } },
      },
    });
    await prisma.mediaAsset.update({ where: { id: bA2Img }, data: { usedBy: `BRANCH:${branchA2.id}` } });
    branchA2Id = branchA2.id;

    const draftBranchA = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'DHA Draft Annex',
        phone: '+923001000003',
        addressLine: 'Phase 8, DHA, Karachi',
        cityId: karachiCityId,
        latitude: 24.82,
        longitude: 67.04,
        type: SalonType.LADIES,
        status: BranchStatus.DRAFT,
      },
    });
    draftBranchAId = draftBranchA.id;

    // Seed Brand B + 1 Karachi GENTS branch + 1 Lahore UNISEX branch
    const brandB = await prisma.brand.create({
      data: {
        ownerId: ownerBId,
        name: `Crown Grooming ${runId}`,
        bio: 'Modern grooming & unisex lounge',
        verifiedAt: new Date(),
      },
    });

    const bB1Img = await seedMediaAsset(ownerBId, MediaPurpose.BRANCH_IMAGE);
    const branchB1 = await prisma.branch.create({
      data: {
        brandId: brandB.id,
        name: 'DHA Phase 6',
        phone: '+923002000001',
        addressLine: 'Bukhari Commercial, DHA, Karachi',
        cityId: karachiCityId,
        latitude: 24.805,
        longitude: 67.035,
        type: SalonType.GENTS,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        images: { create: { mediaId: bB1Img, sortOrder: 0 } },
      },
    });
    await prisma.mediaAsset.update({ where: { id: bB1Img }, data: { usedBy: `BRANCH:${branchB1.id}` } });
    branchB1Id = branchB1.id;

    const bB2Img = await seedMediaAsset(ownerBId, MediaPurpose.BRANCH_IMAGE);
    const branchB2 = await prisma.branch.create({
      data: {
        brandId: brandB.id,
        name: 'Gulberg III',
        phone: '+923002000002',
        addressLine: 'MM Alam Road, Gulberg, Lahore',
        cityId: lahoreCityId,
        latitude: 31.5204,
        longitude: 74.3587,
        type: SalonType.UNISEX,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        images: { create: { mediaId: bB2Img, sortOrder: 0 } },
      },
    });
    await prisma.mediaAsset.update({ where: { id: bB2Img }, data: { usedBy: `BRANCH:${branchB2.id}` } });
    branchB2Id = branchB2.id;
  });

  afterAll(async () => {
    // Log latency summary for QA report visibility
    if (Object.keys(latencyReport).length > 0) {
      // eslint-disable-next-line no-console
      console.log('LATENCY_BENCHMARKS_MS=' + JSON.stringify(latencyReport));
    }

    const userIds = [ownerAId, ownerBId, ownerNoBrandId, cust1Id, cust2Id, cust3Id].filter(Boolean);

    if (userIds.length) {
      await prisma.review.deleteMany({ where: { authorId: { in: userIds } } });
      await prisma.post.deleteMany({ where: { authorId: { in: userIds } } });
      await prisma.brand.deleteMany({ where: { ownerId: { in: userIds } } });
      await prisma.mediaAsset.deleteMany({ where: { ownerId: { in: userIds } } });
      await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }

    if (tempSubCatId) {
      await prisma.serviceCategory.deleteMany({ where: { id: tempSubCatId } });
    }
    if (tempRootCatId) {
      await prisma.serviceCategory.deleteMany({ where: { id: tempRootCatId } });
    }

    await prisma.otpCode.deleteMany({
      where: {
        email: {
          in: [ownerAEmail, ownerBEmail, ownerNoBrandEmail, cust1Email, cust2Email, cust3Email],
        },
      },
    });

    await app.close();
  });

  // =========================================================================
  // 1. OWNER SERVICES CRUD, VALIDATION, OVERRIDES, IDOR & CATEGORY PROTECTION
  // =========================================================================

  describe('1. Owner Services CRUD, Validation, Branch Overrides, IDOR & Category Protection', () => {
    it('1.1 RBAC & brand-guard: blocks unauth (401), Customer (403), and Owner without brand (400 on POST, empty on GET)', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.1')
        .send({ name: 'Unauth Cut', price: 1000, categoryId: rootCat1Id })
        .expect(401);

      await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.1')
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ name: 'Cust Cut', price: 1000, categoryId: rootCat1Id })
        .expect(403);

      await request(app.getHttpServer())
        .get('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.1')
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(403);

      const noBrandPost = await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.2')
        .set('Authorization', `Bearer ${ownerNoBrandToken}`)
        .send({ name: 'No Brand Cut', price: 1000, categoryId: rootCat1Id })
        .expect(400);
      expect(noBrandPost.body.code).toBe('BRAND_NOT_FOUND');

      const noBrandGet = await request(app.getHttpServer())
        .get('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.2')
        .set('Authorization', `Bearer ${ownerNoBrandToken}`)
        .expect(200);
      expect(noBrandGet.body.total).toBe(0);
      expect(noBrandGet.body.data).toEqual([]);
    });

    it('1.2 Validation guards: rejects invalid price, discountPercent, duration, category hierarchy, and wrong media purpose (400)', async () => {
      const badCases = [
        { name: 'A', price: 1000, categoryId: rootCat1Id }, // too short
        { name: 'Zero Price', price: 0, categoryId: rootCat1Id },
        { name: 'Negative Price', price: -100, categoryId: rootCat1Id },
        { name: 'Bad Discount 100', price: 1000, discountPercent: 100, categoryId: rootCat1Id },
        { name: 'Bad Discount -1', price: 1000, discountPercent: -1, categoryId: rootCat1Id },
        { name: 'Short Duration', price: 1000, durationMin: 4, categoryId: rootCat1Id },
        { name: 'Subcat As Root', price: 1000, categoryId: subCat1Id },
        { name: 'Mismatched Subcat', price: 1000, categoryId: rootCat1Id, subcategoryId: subCat2Id },
      ];

      for (const payload of badCases) {
        await request(app.getHttpServer())
          .post('/api/v1/owner/services')
          .set('X-Forwarded-For', '10.31.1.3')
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send(payload)
          .expect(400);
      }

      // Wrong media purpose (DEAL_IMAGE passed to service)
      const wrongPurposeImg = await seedMediaAsset(ownerAId, MediaPurpose.DEAL_IMAGE);
      await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Wrong Media Svc',
          price: 1500,
          categoryId: rootCat1Id,
          imageId: wrongPurposeImg,
        })
        .expect(400);
    });

    it('1.3 Creates services with SERVICE_IMAGE, computes discountedPrice, and seeds Brand A & B catalog', async () => {
      svcA1Img1Id = await seedMediaAsset(ownerAId, MediaPurpose.SERVICE_IMAGE);
      svcA1Img2Id = await seedMediaAsset(ownerAId, MediaPurpose.SERVICE_IMAGE);

      const res1 = await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.5')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: `Signature Blowdry ${runId}`,
          description: 'Wash, trim, and glossy blowout',
          price: 5000,
          discountPercent: 10,
          durationMin: 60,
          categoryId: rootCat1Id,
          subcategoryId: subCat1Id,
          imageId: svcA1Img1Id,
          sortOrder: 1,
        })
        .expect(201);

      expect(res1.body.price).toBe(5000);
      expect(res1.body.discountPercent).toBe(10);
      expect(res1.body.discountedPrice).toBe(4500);
      expect(res1.body.currency).toBe('PKR');
      expect(res1.body.imageUrl).toContain(svcA1Img1Id ? 'service_image/' : '');
      expect(res1.body.activeDealsCount).toBe(0);
      expect(res1.body.postsCount).toBe(0);
      svcA1Id = res1.body.id;

      const res2 = await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.5')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: `Hydra Glow Facial ${runId}`,
          price: 6000,
          durationMin: 45,
          categoryId: rootCat2Id,
          subcategoryId: subCat2Id,
          sortOrder: 2,
        })
        .expect(201);
      svcA2Id = res2.body.id;

      // Dedicated temp category service (for category protection & branch override explore test)
      const res3 = await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.5')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: `Exclusive Ritual ${runId}`,
          price: 4000,
          durationMin: 50,
          categoryId: tempRootCatId,
          subcategoryId: tempSubCatId,
          sortOrder: 3,
        })
        .expect(201);
      svcA3Id = res3.body.id;

      // Inactive service for deal & search exclusion checks
      const resInactive = await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.5')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: `ArchivedSecretService ${runId}`,
          price: 3000,
          durationMin: 30,
          categoryId: rootCat1Id,
          isActive: false,
        })
        .expect(201);
      svcAInactiveId = resInactive.body.id;

      // Owner B service
      const resB = await request(app.getHttpServer())
        .post('/api/v1/owner/services')
        .set('X-Forwarded-For', '10.31.1.6')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({
          name: `Executive Beard Trim ${runId}`,
          price: 2000,
          durationMin: 30,
          categoryId: rootCat1Id,
        })
        .expect(201);
      svcB1Id = resB.body.id;
    });

    it('1.4 Lists owner services with filters (categoryId, isActive, search) & cross-brand isolation', async () => {
      const allA = await request(app.getHttpServer())
        .get('/api/v1/owner/services?limit=20')
        .set('X-Forwarded-For', '10.31.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(allA.body.total).toBe(4);
      expect(allA.body.data.some((s: any) => s.id === svcB1Id)).toBe(false);

      const inactiveOnly = await request(app.getHttpServer())
        .get('/api/v1/owner/services?isActive=false')
        .set('X-Forwarded-For', '10.31.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(inactiveOnly.body.total).toBe(1);
      expect(inactiveOnly.body.data[0].id).toBe(svcAInactiveId);

      const bySubcat = await request(app.getHttpServer())
        .get(`/api/v1/owner/services?categoryId=${tempSubCatId}`)
        .set('X-Forwarded-For', '10.31.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(bySubcat.body.total).toBe(1);
      expect(bySubcat.body.data[0].id).toBe(svcA3Id);

      const searchRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/services?search=${encodeURIComponent('Hydra Glow')}`)
        .set('X-Forwarded-For', '10.31.1.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(searchRes.body.total).toBe(1);
      expect(searchRes.body.data[0].id).toBe(svcA2Id);
    });

    it('1.5 Updates service (image swap releasing old asset, nullable clear), enforces IDOR (403) & 404', async () => {
      // IDOR: Owner B cannot update Owner A service
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}`)
        .set('X-Forwarded-For', '10.31.1.8')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ price: 999 })
        .expect(403);

      // 404 unknown UUID
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${randomUUID()}`)
        .set('X-Forwarded-For', '10.31.1.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ price: 5100 })
        .expect(404);

      // Swap image & clear description
      const patched = await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}`)
        .set('X-Forwarded-For', '10.31.1.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          description: null,
          imageId: svcA1Img2Id,
          discountPercent: 20,
        })
        .expect(200);

      expect(patched.body.description).toBeNull();
      expect(patched.body.discountPercent).toBe(20);
      expect(patched.body.discountedPrice).toBe(4000);

      // Verify old image released (usedBy === null) and new image claimed
      const oldImg = await prisma.mediaAsset.findUnique({ where: { id: svcA1Img1Id } });
      const newImg = await prisma.mediaAsset.findUnique({ where: { id: svcA1Img2Id } });
      expect(oldImg?.usedBy).toBeNull();
      expect(newImg?.usedBy).toBe(`SERVICE:${svcA1Id}`);
    });

    it('1.6 Category protection: blocks DELETE and reparent PATCH on categories referenced by a Service (409)', async () => {
      const delSub = await request(app.getHttpServer())
        .delete(`/api/v1/admin/categories/${tempSubCatId}`)
        .set('X-Forwarded-For', '10.31.1.9')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(409);
      expect(delSub.body.code).toBe('CATEGORY_IN_USE');

      const reparentSub = await request(app.getHttpServer())
        .patch(`/api/v1/admin/categories/${tempSubCatId}`)
        .set('X-Forwarded-For', '10.31.1.9')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ parentId: rootCat1Id })
        .expect(409);
      expect(reparentSub.body.code).toBe('CATEGORY_IN_USE');

      const reparentRoot = await request(app.getHttpServer())
        .patch(`/api/v1/admin/categories/${tempRootCatId}`)
        .set('X-Forwarded-For', '10.31.1.9')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ parentId: rootCat1Id })
        .expect(409);
      expect(reparentRoot.body.code).toBe('CATEGORY_IN_USE');
    });

    it('1.7 Branch Service Overrides: validation (400), cross-owner IDOR (403), 404, override upsert & null reset', async () => {
      // Invalid override values -> 400
      for (const bad of [
        { priceOverride: 0 },
        { priceOverride: -1 },
        { discountPercentOverride: -1 },
        { discountPercentOverride: 100 },
        { durationMinOverride: 3 },
      ]) {
        await request(app.getHttpServer())
          .patch(`/api/v1/owner/services/${svcA1Id}/branches/${branchA1Id}`)
          .set('X-Forwarded-For', '10.31.1.10')
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send(bad)
          .expect(400);
      }

      // Cross-owner IDOR -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}/branches/${branchB1Id}`)
        .set('X-Forwarded-For', '10.31.1.10')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ priceOverride: 4200 })
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}/branches/${branchA1Id}`)
        .set('X-Forwarded-For', '10.31.1.10')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ priceOverride: 4200 })
        .expect(403);

      // 404 missing branch
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}/branches/${randomUUID()}`)
        .set('X-Forwarded-For', '10.31.1.10')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ priceOverride: 4200 })
        .expect(404);

      // Happy path override on branchA2 for svcA1
      const ovRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}/branches/${branchA2Id}`)
        .set('X-Forwarded-For', '10.31.1.11')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          priceOverride: 5500,
          discountPercentOverride: 10,
          durationMinOverride: 75,
          isAvailable: true,
        })
        .expect(200);
      expect(ovRes.body.effective.price).toBe(5500);
      expect(ovRes.body.effective.discountPercent).toBe(10);
      expect(ovRes.body.effective.discountedPrice).toBe(4950);
      expect(ovRes.body.effective.durationMin).toBe(75);

      // Reset overrides back to null -> reverts to brand base price (5000, 20%)
      const resetRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}/branches/${branchA2Id}`)
        .set('X-Forwarded-For', '10.31.1.11')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          priceOverride: null,
          discountPercentOverride: null,
          durationMinOverride: null,
        })
        .expect(200);
      expect(resetRes.body.priceOverride).toBeNull();
      expect(resetRes.body.effective.price).toBe(5000);
      expect(resetRes.body.effective.discountPercent).toBe(20);
      expect(resetRes.body.effective.discountedPrice).toBe(4000);

      // Re-apply price override on branchA2 for public profile/services verification
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}/branches/${branchA2Id}`)
        .set('X-Forwarded-For', '10.31.1.11')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ priceOverride: 5200, discountPercentOverride: 0 })
        .expect(200);

      // Mark svcA3 unavailable on branchA2 (isolated tempRootCatId!)
      const hideRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA3Id}/branches/${branchA2Id}`)
        .set('X-Forwarded-For', '10.31.1.11')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ isAvailable: false })
        .expect(200);
      expect(hideRes.body.isAvailable).toBe(false);
    });
  });

  // =========================================================================
  // 2. OWNER DEALS CRUD, PRICING/DATE GUARDS, BRANCH TARGETING & PROTECTION
  // =========================================================================

  describe('2. Owner Deals CRUD, Pricing/Date Guards, Multi-Branch Targeting & Service Protection', () => {
    it('2.1 RBAC & validation guards (401/403/400): price, dates, duplicate/cross-brand services & branches', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.1')
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ name: 'Cust Deal', discountedPrice: 1000, serviceIds: [svcA1Id] })
        .expect(403);

      // No brand owner -> 400 BRAND_NOT_FOUND
      const nbRes = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.1')
        .set('Authorization', `Bearer ${ownerNoBrandToken}`)
        .send({ name: 'NoBrand Deal', discountedPrice: 1000, serviceIds: [svcA1Id] })
        .expect(400);
      expect(nbRes.body.code).toBe('BRAND_NOT_FOUND');

      // discountedPrice >= combined price (5000 + 6000 = 11000) -> 400 INVALID_DEAL_PRICE
      const badPriceEq = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ name: 'No Savings Deal', discountedPrice: 11000, serviceIds: [svcA1Id, svcA2Id] })
        .expect(400);
      expect(badPriceEq.body.code).toBe('INVALID_DEAL_PRICE');

      // startsAt > endsAt -> 400 INVALID_DATE_RANGE
      const badDates = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Backwards Dates',
          discountedPrice: 8000,
          serviceIds: [svcA1Id, svcA2Id],
          startsAt: '2026-10-10T00:00:00.000Z',
          endsAt: '2026-10-01T00:00:00.000Z',
        })
        .expect(400);
      expect(badDates.body.code).toBe('INVALID_DATE_RANGE');

      // Duplicate serviceId -> 400
      await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ name: 'Dup Services', discountedPrice: 4000, serviceIds: [svcA1Id, svcA1Id] })
        .expect(400);

      // Cross-brand serviceId -> 400 INVALID_SERVICE
      const crossSvc = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ name: 'Cross Brand Svc', discountedPrice: 4000, serviceIds: [svcA1Id, svcB1Id] })
        .expect(400);
      expect(crossSvc.body.code).toBe('INVALID_SERVICE');

      // Cross-brand branchId -> 400 INVALID_BRANCHES
      const crossBranch = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Cross Brand Branch',
          discountedPrice: 8000,
          serviceIds: [svcA1Id, svcA2Id],
          branchIds: [branchB1Id],
        })
        .expect(400);
      expect(crossBranch.body.code).toBe('INVALID_BRANCHES');
    });

    it('2.2 [AUDIT PROBE] Rejects creating a deal with an INACTIVE service in serviceIds (400)', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Inactive Svc Deal',
          discountedPrice: 2000,
          serviceIds: [svcAInactiveId],
        });

      // Clean up bogus deal if bug allowed creation so downstream profile/deals counts stay isolated
      if (res.status === 201 && res.body?.id) {
        await prisma.deal.delete({ where: { id: res.body.id } });
      }

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_SERVICE');
    });

    it('2.3 Creates active brand-wide, branch-targeted, expired, and future deals with auto-fallback description & savings', async () => {
      dealA1ImgId = await seedMediaAsset(ownerAId, MediaPurpose.DEAL_IMAGE);

      // Brand-wide featured deal (no description -> auto-generated "Svc1 + Svc2")
      const d1 = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: `Bridal Glow Bundle ${runId}`,
          discountedPrice: 8800,
          serviceIds: [svcA1Id, svcA2Id],
          imageId: dealA1ImgId,
          isFeatured: true,
        })
        .expect(201);

      expect(d1.body.originalPrice).toBe(11000);
      expect(d1.body.discountedPrice).toBe(8800);
      expect(d1.body.savingsAmount).toBe(2200);
      expect(d1.body.savingsPercent).toBe(20);
      expect(d1.body.totalDurationMin).toBe(105);
      expect(d1.body.description).toContain(`Signature Blowdry ${runId}`);
      expect(d1.body.description).toContain(`Hydra Glow Facial ${runId}`);
      expect(d1.body.branchIds).toEqual([]);
      expect(d1.body.imageUrl).toContain('deal_image/');
      dealA1Id = d1.body.id;

      // Branch-targeted deal ONLY on branchA1
      const d2 = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: `CliftonOnlyFlashDeal ${runId}`,
          description: 'Exclusive to Clifton Flagship',
          discountedPrice: 4000,
          serviceIds: [svcA1Id],
          branchIds: [branchA1Id],
        })
        .expect(201);
      expect(d2.body.branchIds).toEqual([branchA1Id]);
      dealA2BranchOnlyId = d2.body.id;

      // Expired deal (endsAt in the past)
      const pastStart = new Date(Date.now() - 48 * 3600_000).toISOString();
      const pastEnd = new Date(Date.now() - 2 * 3600_000).toISOString();
      const dExp = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: `ExpiredFlashPromo ${runId}`,
          discountedPrice: 3500,
          serviceIds: [svcA2Id],
          startsAt: pastStart,
          endsAt: pastEnd,
        })
        .expect(201);
      dealAExpiredId = dExp.body.id;

      // Future deal (startsAt in the future)
      const futStart = new Date(Date.now() + 24 * 3600_000).toISOString();
      const futEnd = new Date(Date.now() + 96 * 3600_000).toISOString();
      const dFut = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: `UpcomingEidDeal ${runId}`,
          discountedPrice: 3500,
          serviceIds: [svcA2Id],
          startsAt: futStart,
          endsAt: futEnd,
        })
        .expect(201);
      dealAFutureId = dFut.body.id;

      // Owner B creates a deal targeted ONLY to branchB2 (Lahore)
      const dB = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.5')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({
          name: `LahoreGroomingSpecial ${runId}`,
          discountedPrice: 1500,
          serviceIds: [svcB1Id],
          branchIds: [branchB2Id],
          isFeatured: true,
        })
        .expect(201);
      dealB1Id = dB.body.id;

      // Owner B also creates an EXPIRED deal on branchB1 (Karachi) to prove hasDeals=true ignores expired deals!
      await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.5')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({
          name: `KarachiExpiredDealB ${runId}`,
          discountedPrice: 1400,
          serviceIds: [svcB1Id],
          branchIds: [branchB1Id],
          startsAt: pastStart,
          endsAt: pastEnd,
        })
        .expect(201);
    });

    it('2.4 Lists, updates, and deletes deals with IDOR (403) & media release checks', async () => {
      const listA = await request(app.getHttpServer())
        .get('/api/v1/owner/deals?isFeatured=true')
        .set('X-Forwarded-For', '10.31.2.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(listA.body.total).toBe(1);
      expect(listA.body.data[0].id).toBe(dealA1Id);

      // IDOR: Owner B cannot update or delete Owner A's deal
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/deals/${dealA1Id}`)
        .set('X-Forwarded-For', '10.31.2.6')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ discountedPrice: 7000 })
        .expect(403);

      await request(app.getHttpServer())
        .delete(`/api/v1/owner/deals/${dealA1Id}`)
        .set('X-Forwarded-For', '10.31.2.6')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // Create & delete a disposable deal with DEAL_IMAGE -> verify media released
      const tmpDealImg = await seedMediaAsset(ownerAId, MediaPurpose.DEAL_IMAGE);
      const tmpDeal = await request(app.getHttpServer())
        .post('/api/v1/owner/deals')
        .set('X-Forwarded-For', '10.31.2.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Temp Delete Deal',
          discountedPrice: 3000,
          serviceIds: [svcA3Id],
          imageId: tmpDealImg,
        })
        .expect(201);

      await request(app.getHttpServer())
        .delete(`/api/v1/owner/deals/${tmpDeal.body.id}`)
        .set('X-Forwarded-For', '10.31.2.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      const released = await prisma.mediaAsset.findUnique({ where: { id: tmpDealImg } });
      expect(released?.usedBy).toBeNull();
    });

    it('2.5 Blocks DELETE /owner/services/:id when service is inside an active deal (409)', async () => {
      const res = await request(app.getHttpServer())
        .delete(`/api/v1/owner/services/${svcA1Id}`)
        .set('X-Forwarded-For', '10.31.2.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(409);
      expect(res.body.code).toBe('SERVICE_IN_ACTIVE_DEAL');
    });

    it('2.6 [AUDIT PROBE] Blocks PATCH /owner/services/:id lowering price so an active deal has discountedPrice >= originalPrice', async () => {
      // dealA2BranchOnly has service [svcA1 (price 5000)] and discountedPrice 4000.
      // Lowering svcA1 price to 3000 breaks the active deal's discountedPrice < originalPrice invariant!
      const res = await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}`)
        .set('X-Forwarded-For', '10.31.2.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ price: 3000 });

      // Restore price if bug allowed the update so downstream tests remain consistent
      if (res.status === 200) {
        await prisma.service.update({ where: { id: svcA1Id }, data: { price: 5000 } });
      }

      expect([400, 409]).toContain(res.status);
    });

    it('2.7 [AUDIT PROBE] Blocks PATCH /owner/services/:id setting isActive: false on a service inside an active deal', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/v1/owner/services/${svcA1Id}`)
        .set('X-Forwarded-For', '10.31.2.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ isActive: false });

      // Restore isActive if bug allowed deactivation so downstream tests remain consistent
      if (res.status === 200) {
        await prisma.service.update({ where: { id: svcA1Id }, data: { isActive: true } });
      }

      expect([400, 409]).toContain(res.status);
    });
  });

  // =========================================================================
  // 3. POSTS <-> SERVICES / DEALS LINKING & CROSS-BRAND ISOLATION
  // =========================================================================

  describe('3. Posts <-> Services / Deals Linking & Cross-Brand Isolation', () => {
    it('3.1 Rejects linking cross-brand serviceId or dealId on POST /owner/posts (400)', async () => {
      const postImg = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE);

      const badSvc = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.31.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          caption: 'Cross brand service link attempt',
          categoryId: rootCat1Id,
          serviceId: svcB1Id,
          media: [{ mediaId: postImg }],
        })
        .expect(400);
      expect(badSvc.body.code).toBe('INVALID_SERVICE');

      const badDeal = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.31.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          caption: 'Cross brand deal link attempt',
          categoryId: rootCat1Id,
          dealId: dealB1Id,
          media: [{ mediaId: postImg }],
        })
        .expect(400);
      expect(badDeal.body.code).toBe('INVALID_DEAL');
    });

    it('3.2 Creates post linked to serviceId & dealId, filters Explore/Owner feeds, and supports PATCH clear/re-link', async () => {
      const postImg = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE);

      const created = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.31.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: branchA1Id,
          caption: `Bridal look linked to service & deal ${runId}`,
          categoryId: rootCat1Id,
          subcategoryId: subCat1Id,
          serviceId: svcA1Id,
          dealId: dealA1Id,
          media: [{ mediaId: postImg }],
        })
        .expect(201);

      expect(created.body.service?.id).toBe(svcA1Id);
      expect(created.body.deal?.id).toBe(dealA1Id);
      linkedPostId = created.body.id;

      // Explore filter by serviceId & dealId
      const bySvc = await request(app.getHttpServer())
        .get(`/api/v1/posts?serviceId=${svcA1Id}`)
        .set('X-Forwarded-For', '10.31.3.3')
        .expect(200);
      expect(bySvc.body.data.some((p: any) => p.id === linkedPostId)).toBe(true);

      const byDeal = await request(app.getHttpServer())
        .get(`/api/v1/posts?dealId=${dealA1Id}`)
        .set('X-Forwarded-For', '10.31.3.3')
        .expect(200);
      expect(byDeal.body.data.some((p: any) => p.id === linkedPostId)).toBe(true);

      // PATCH clear serviceId/dealId to null, reject cross-brand on PATCH, then re-link
      const cleared = await request(app.getHttpServer())
        .patch(`/api/v1/owner/posts/${linkedPostId}`)
        .set('X-Forwarded-For', '10.31.3.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: null, dealId: null })
        .expect(200);
      expect(cleared.body.service).toBeNull();
      expect(cleared.body.deal).toBeNull();

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/posts/${linkedPostId}`)
        .set('X-Forwarded-For', '10.31.3.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: svcB1Id })
        .expect(400);

      await request(app.getHttpServer())
        .patch(`/api/v1/owner/posts/${linkedPostId}`)
        .set('X-Forwarded-For', '10.31.3.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ serviceId: svcA1Id, dealId: dealA1Id })
        .expect(200);
    });
  });

  // =========================================================================
  // 4. EXPLORE NEARBY SALONS + MARKET INSIGHTS, PROFILE, SERVICES & DEALS
  // =========================================================================

  describe('4. Explore Nearby Salons, Geo/Filters, Market Insights, Full Profile, Branch Services & Deals', () => {
    it('4.1 Rejects invalid coordinates (lat without lng, lng without lat, out-of-range lat/lng/radiusKm) with 400', async () => {
      const badQueries = [
        'lat=24.86',
        'lng=67.03',
        'lat=999&lng=67.03',
        'lat=24.86&lng=200',
        'lat=24.86&lng=67.03&radiusKm=0',
        'lat=24.86&lng=67.03&radiusKm=500',
        'sort=invalid_sort',
      ];

      for (const qs of badQueries) {
        await request(app.getHttpServer())
          .get(`/api/v1/salons/explore?${qs}`)
          .set('X-Forwarded-For', '10.31.4.1')
          .expect(400);
      }

      // Empty ?lat=&lng= must be treated as omitted (200, distanceKm: null), NOT coerced to (0, 0) Null Island
      const emptyCoords = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?lat=&lng=&search=${encodeURIComponent(String(runId))}`)
        .set('X-Forwarded-For', '10.31.4.1')
        .expect(200);
      expect(emptyCoords.body.total).toBe(4);
      expect(emptyCoords.body.data.every((b: any) => b.distanceKm === null)).toBe(true);
    });

    it('4.2 Geo bounding-box + Haversine nearest sorting, pagination accuracy (page=2&limit=1), and Draft exclusion', async () => {
      // Viewer right at Clifton (24.8138, 67.0300), radius 20km
      // Expected nearest order among our Karachi branches: branchA1 (0 km) < branchB1 (~1.1 km) < branchA2 (~13.3 km)
      // draftBranchA MUST be excluded; branchB2 (Lahore) MUST be excluded
      const resAll = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/explore?lat=24.8138&lng=67.0300&radiusKm=20&sort=nearest&search=${encodeURIComponent(String(runId))}`,
        )
        .set('X-Forwarded-For', '10.31.4.2')
        .expect(200);

      expect(resAll.body.total).toBe(3);
      expect(resAll.body.data.map((b: any) => b.id)).toEqual([branchA1Id, branchB1Id, branchA2Id]);
      expect(resAll.body.data[0].distanceKm).toBe(0);
      expect(resAll.body.data[1].distanceKm).toBeGreaterThan(0);
      expect(resAll.body.data[1].distanceKm).toBeLessThan(resAll.body.data[2].distanceKm);
      expect(resAll.body.data.some((b: any) => b.id === draftBranchAId)).toBe(false);
      expect(resAll.body.data.some((b: any) => b.id === branchB2Id)).toBe(false);

      // Pagination check after Haversine filtering: page=2&limit=1 must return exact 2nd nearest (branchB1) & total=3
      const page2 = await request(app.getHttpServer())
        .get(
          `/api/v1/salons/explore?lat=24.8138&lng=67.0300&radiusKm=20&sort=nearest&search=${encodeURIComponent(String(runId))}&page=2&limit=1`,
        )
        .set('X-Forwarded-For', '10.31.4.2')
        .expect(200);

      expect(page2.body.total).toBe(3);
      expect(page2.body.totalPages).toBe(3);
      expect(page2.body.data).toHaveLength(1);
      expect(page2.body.data[0].id).toBe(branchB1Id);
    });

    it('4.3 Filters: cityId, type, excludeOwn, hasDeals (excludes expired/future/other-branch deals) & search (excludes inactive/expired)', async () => {
      // cityId = Lahore
      const lhr = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?cityId=${lahoreCityId}&search=${encodeURIComponent(String(runId))}`)
        .set('X-Forwarded-For', '10.31.4.3')
        .expect(200);
      expect(lhr.body.data.map((b: any) => b.id)).toEqual([branchB2Id]);

      // type = GENTS
      const gents = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?type=GENTS&search=${encodeURIComponent(String(runId))}`)
        .set('X-Forwarded-For', '10.31.4.3')
        .expect(200);
      expect(gents.body.data.map((b: any) => b.id)).toEqual([branchB1Id]);

      // excludeOwn=true as Owner A -> excludes branchA1 & branchA2, keeps branchB1 & branchB2
      const excl = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?excludeOwn=true&search=${encodeURIComponent(String(runId))}`)
        .set('X-Forwarded-For', '10.31.4.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      const exclIds = excl.body.data.map((b: any) => b.id);
      expect(exclIds).not.toContain(branchA1Id);
      expect(exclIds).not.toContain(branchA2Id);
      expect(exclIds).toContain(branchB1Id);
      expect(exclIds).toContain(branchB2Id);

      // hasDeals=true -> branchB1 (has ONLY an expired deal + Lahore-only deal) MUST be excluded!
      const dealsOnly = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?hasDeals=true&search=${encodeURIComponent(String(runId))}`)
        .set('X-Forwarded-For', '10.31.4.4')
        .expect(200);
      const dealBranchIds = dealsOnly.body.data.map((b: any) => b.id);
      expect(dealBranchIds).toContain(branchA1Id);
      expect(dealBranchIds).toContain(branchA2Id); // brand-wide dealA1
      expect(dealBranchIds).toContain(branchB2Id); // Lahore-targeted dealB1
      expect(dealBranchIds).not.toContain(branchB1Id); // only expired deal on branchB1!

      // search MUST NOT match inactive service, expired deal, or future deal
      const searchInactive = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?search=${encodeURIComponent(`ArchivedSecretService ${runId}`)}`)
        .set('X-Forwarded-For', '10.31.4.4')
        .expect(200);
      expect(searchInactive.body.total).toBe(0);

      const searchExpired = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?search=${encodeURIComponent(`ExpiredFlashPromo ${runId}`)}`)
        .set('X-Forwarded-For', '10.31.4.4')
        .expect(200);
      expect(searchExpired.body.total).toBe(0);

      const searchFuture = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?search=${encodeURIComponent(`UpcomingEidDeal ${runId}`)}`)
        .set('X-Forwarded-For', '10.31.4.4')
        .expect(200);
      expect(searchFuture.body.total).toBe(0);

      // Verify marketInsights payload shape
      expect(dealsOnly.body.marketInsights).toEqual(
        expect.objectContaining({
          activeDealsCount: expect.any(Number),
          specialties: expect.any(Array),
        }),
      );
    });

    it('4.4 [AUDIT PROBE] Explore categoryId filter MUST exclude branches where matching service is overridden isAvailable: false', async () => {
      // svcA3 is the ONLY service in tempRootCatId, and svcA3 has isAvailable: false on branchA2!
      const res = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?categoryId=${tempRootCatId}`)
        .set('X-Forwarded-For', '10.31.4.5')
        .expect(200);

      const ids = res.body.data.map((b: any) => b.id);
      expect(ids).toContain(branchA1Id);
      expect(ids).not.toContain(branchA2Id);
    });

    it('4.5 [AUDIT PROBE] Explore search by branch-restricted deal name MUST exclude sibling branches where deal does not apply', async () => {
      // dealA2BranchOnly is targeted ONLY to branchA1, NOT branchA2!
      const res = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?search=${encodeURIComponent(`CliftonOnlyFlashDeal ${runId}`)}`)
        .set('X-Forwarded-For', '10.31.4.5')
        .expect(200);

      const ids = res.body.data.map((b: any) => b.id);
      expect(ids).toContain(branchA1Id);
      expect(ids).not.toContain(branchA2Id);
    });

    it('4.6 [AUDIT PROBE] MarketInsights cache key must not poison cityId-wide results when cityId + narrow lat/lng are sent together', async () => {
      if (redis.isReady()) {
        await redis.getClient().del(`salons:insights:city:${karachiCityId}`);
      }

      // First call: cityId=Karachi + remote lat/lng in middle of ocean (radiusKm=1) -> 0 branches in intersection
      const narrow = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?cityId=${karachiCityId}&lat=10.0&lng=10.0&radiusKm=1`)
        .set('X-Forwarded-For', '10.31.4.6')
        .expect(200);
      expect(narrow.body.marketInsights.activeDealsCount).toBe(0);

      // Second call: cityId=Karachi ONLY (no lat/lng) -> must NOT receive poisoned 0-deals cached value!
      const cityWide = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?cityId=${karachiCityId}`)
        .set('X-Forwarded-For', '10.31.4.6')
        .expect(200);
      expect(cityWide.body.marketInsights.activeDealsCount).toBeGreaterThan(0);
    });

    it('4.7 Full Salon Profile (GET /salons/:branchId): rich payload + Draft branch visibility (404 anon/cust/other-owner, 200 owner/admin)', async () => {
      const profile = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}`)
        .set('X-Forwarded-For', '10.31.4.7')
        .expect(200);

      expect(profile.body.branch.id).toBe(branchA1Id);
      expect(profile.body.branch.displayName).toContain('Clifton Flagship');
      expect(profile.body.gallery).toHaveLength(1);
      expect(profile.body.totalServicesCount).toBe(3); // svcA1, svcA2, svcA3 (excludes svcAInactive)
      expect(profile.body.totalDealsCount).toBe(2); // dealA1 + dealA2BranchOnly (excludes expired & future)
      expect(profile.body.totalPostsCount).toBe(1);
      expect(profile.body.recentPosts[0].service?.id).toBe(svcA1Id);
      expect(profile.body.recentPosts[0].deal?.id).toBe(dealA1Id);
      // Opening hours sorted MONDAY before FRIDAY
      expect(profile.body.openingHours.map((h: any) => h.day)).toEqual(['MONDAY', 'FRIDAY']);
      expect(profile.body.openingHours[0].opensAt).toBe('10:00');

      // Draft branch isolation
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}`)
        .set('X-Forwarded-For', '10.31.4.7')
        .expect(404);

      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}`)
        .set('X-Forwarded-For', '10.31.4.7')
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(404);

      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}`)
        .set('X-Forwarded-For', '10.31.4.7')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}`)
        .set('X-Forwarded-For', '10.31.4.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}`)
        .set('X-Forwarded-For', '10.31.4.7')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
    });

    it('4.8 Branch Services & Deals endpoints: overrides, relatedPostsPreview, branch targeting & Draft isolation', async () => {
      // branchA1 services: svcA1 has relatedPostsCount=1 & preview
      const svcA1List = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/services`)
        .set('X-Forwarded-For', '10.31.4.8')
        .expect(200);
      expect(svcA1List.body.total).toBe(3);
      const s1 = svcA1List.body.data.find((s: any) => s.id === svcA1Id);
      expect(s1.price).toBe(5000);
      expect(s1.relatedPostsCount).toBe(1);
      expect(s1.relatedPostsPreview).toHaveLength(1);
      expect(s1.relatedPostsPreview[0].id).toBe(linkedPostId);

      // branchA2 services: hides svcA3 (isAvailable: false) & shows priceOverride 5200 on svcA1
      const svcA2List = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA2Id}/services`)
        .set('X-Forwarded-For', '10.31.4.8')
        .expect(200);
      expect(svcA2List.body.total).toBe(2);
      expect(svcA2List.body.data.some((s: any) => s.id === svcA3Id)).toBe(false);
      const s1AtA2 = svcA2List.body.data.find((s: any) => s.id === svcA1Id);
      expect(s1AtA2.price).toBe(5200);
      expect(s1AtA2.discountPercent).toBe(0);
      expect(s1AtA2.discountedPrice).toBe(5200);

      // branchA1 deals: dealA1 + dealA2BranchOnly (excludes expired & future); dealA1 has relatedPostsPreview
      const dealsA1 = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/deals`)
        .set('X-Forwarded-For', '10.31.4.8')
        .expect(200);
      expect(dealsA1.body.total).toBe(2);
      const d1 = dealsA1.body.data.find((d: any) => d.id === dealA1Id);
      expect(d1.relatedPostsCount).toBe(1);
      expect(d1.relatedPostsPreview[0].id).toBe(linkedPostId);

      // branchA2 deals: ONLY brand-wide dealA1 (excludes branchA1-only dealA2BranchOnly)
      const dealsA2 = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA2Id}/deals`)
        .set('X-Forwarded-For', '10.31.4.8')
        .expect(200);
      expect(dealsA2.body.total).toBe(1);
      expect(dealsA2.body.data[0].id).toBe(dealA1Id);

      // Draft branch /services & /deals: 404 for anon/customer, 200 for Owner A
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}/services`)
        .set('X-Forwarded-For', '10.31.4.9')
        .expect(404);
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}/deals`)
        .set('X-Forwarded-For', '10.31.4.9')
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(404);
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}/services`)
        .set('X-Forwarded-For', '10.31.4.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}/deals`)
        .set('X-Forwarded-For', '10.31.4.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
    });
  });

  // =========================================================================
  // 5. CLIENT STORIES (REVIEWS): RBAC, ATOMIC RATING MATH, IDOR & DELETION
  // =========================================================================

  describe('5. Client Stories (Reviews) — RBAC, Draft Isolation, Atomic Ratings, IDOR & Account Deletion', () => {
    it('5.1 Draft-branch isolation (404) & RBAC/Validation/Cross-brand checks (401/403/400)', async () => {
      // Draft branch GET & POST reviews -> 404
      await request(app.getHttpServer())
        .get(`/api/v1/salons/${draftBranchAId}/reviews`)
        .set('X-Forwarded-For', '10.31.5.1')
        .expect(404);

      await request(app.getHttpServer())
        .post(`/api/v1/salons/${draftBranchAId}/reviews`)
        .set('X-Forwarded-For', '10.31.5.1')
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ rating: 5, comment: 'Trying to review a draft branch' })
        .expect(404);

      // Unauth -> 401
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', '10.31.5.1')
        .send({ rating: 5, comment: 'Unauth review' })
        .expect(401);

      // OWNER -> 403
      await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', '10.31.5.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ rating: 5, comment: 'Owner self-review attempt' })
        .expect(403);

      // Validation errors -> 400
      for (const bad of [
        { rating: 0, comment: 'Too low rating' },
        { rating: 6, comment: 'Too high rating' },
        { rating: 5, comment: 'Ok' }, // < 3 chars
        { rating: 5, comment: 'Wrong brand service', serviceId: svcB1Id },
        { rating: 5, comment: 'Wrong brand deal', dealId: dealB1Id },
      ]) {
        await request(app.getHttpServer())
          .post(`/api/v1/salons/${branchA1Id}/reviews`)
          .set('X-Forwarded-For', '10.31.5.2')
          .set('Authorization', `Bearer ${cust1Token}`)
          .send(bad)
          .expect(400);
      }
    });

    it('5.2 Creates reviews, blocks duplicate review (409), and atomically updates ratingAvg, reviewsCount & breakdown', async () => {
      // Customer 1 -> 5 stars (with svcA1Id)
      const r1 = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', '10.31.5.3')
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({
          rating: 5,
          comment: 'Absolutely loved the signature blowout! Spotless studio.',
          serviceId: svcA1Id,
        })
        .expect(201);
      expect(r1.body.branchSummary).toEqual({ ratingAvg: 5, reviewsCount: 1 });
      review1Id = r1.body.id;

      // Duplicate by same customer -> 409
      const dup = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', '10.31.5.3')
        .set('Authorization', `Bearer ${cust1Token}`)
        .send({ rating: 4, comment: 'Second review attempt by same customer' })
        .expect(409);
      expect(dup.body.code).toBe('REVIEW_ALREADY_EXISTS');

      // Customer 2 -> 4 stars (with dealA1Id)
      const r2 = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', '10.31.5.4')
        .set('Authorization', `Bearer ${cust2Token}`)
        .send({
          rating: 4,
          comment: 'Great value bridal bundle, very friendly staff.',
          dealId: dealA1Id,
        })
        .expect(201);
      expect(r2.body.branchSummary).toEqual({ ratingAvg: 4.5, reviewsCount: 2 });
      review2Id = r2.body.id;

      // Customer 3 -> 3 stars
      const r3 = await request(app.getHttpServer())
        .post(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', '10.31.5.5')
        .set('Authorization', `Bearer ${cust3Token}`)
        .send({
          rating: 3,
          comment: 'Good service overall, slight wait time on weekend.',
        })
        .expect(201);
      expect(r3.body.branchSummary).toEqual({ ratingAvg: 4, reviewsCount: 3 });
      review3Id = r3.body.id;

      // List reviews with breakdown, filtering & sorting
      const listLowest = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/reviews?sort=lowest`)
        .set('X-Forwarded-For', '10.31.5.6')
        .expect(200);
      expect(listLowest.body.total).toBe(3);
      expect(listLowest.body.summary).toEqual({
        ratingAvg: 4,
        reviewsCount: 3,
        breakdown: { 1: 0, 2: 0, 3: 1, 4: 1, 5: 1 },
      });
      expect(listLowest.body.data.map((r: any) => r.rating)).toEqual([3, 4, 5]);

      const byDeal = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/reviews?dealId=${dealA1Id}`)
        .set('X-Forwarded-For', '10.31.5.6')
        .expect(200);
      expect(byDeal.body.total).toBe(1);
      expect(byDeal.body.data[0].id).toBe(review2Id);

      // Explore sort=rating & sort=popular puts branchA1 first among our runId branches
      const byRating = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?sort=rating&search=${encodeURIComponent(String(runId))}`)
        .set('X-Forwarded-For', '10.31.5.6')
        .expect(200);
      expect(byRating.body.data[0].id).toBe(branchA1Id);
      expect(byRating.body.data[0].ratingAvg).toBe(4);
      expect(byRating.body.data[0].reviewsCount).toBe(3);

      const byPopular = await request(app.getHttpServer())
        .get(`/api/v1/salons/explore?sort=popular&search=${encodeURIComponent(String(runId))}`)
        .set('X-Forwarded-For', '10.31.5.6')
        .expect(200);
      expect(byPopular.body.data[0].id).toBe(branchA1Id);
    });

    it('5.3 Edit/Delete IDOR (403), Customer edit recomputes avg, Admin delete & Account Deletion recomputes Branch ratings', async () => {
      // Another customer cannot edit or delete review1Id -> 403
      await request(app.getHttpServer())
        .patch(`/api/v1/reviews/${review1Id}`)
        .set('X-Forwarded-For', '10.31.5.7')
        .set('Authorization', `Bearer ${cust2Token}`)
        .send({ rating: 1 })
        .expect(403);

      await request(app.getHttpServer())
        .delete(`/api/v1/reviews/${review1Id}`)
        .set('X-Forwarded-For', '10.31.5.7')
        .set('Authorization', `Bearer ${cust2Token}`)
        .expect(403);

      // Owner cannot delete customer review -> 403
      await request(app.getHttpServer())
        .delete(`/api/v1/reviews/${review1Id}`)
        .set('X-Forwarded-For', '10.31.5.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(403);

      // Customer 2 updates own review rating 4 -> 2 and clears dealId: null -> avg = (5+2+3)/3 = 3.33
      const edited = await request(app.getHttpServer())
        .patch(`/api/v1/reviews/${review2Id}`)
        .set('X-Forwarded-For', '10.31.5.8')
        .set('Authorization', `Bearer ${cust2Token}`)
        .send({ rating: 2, dealId: null })
        .expect(200);
      expect(edited.body.rating).toBe(2);
      expect(edited.body.deal).toBeNull();
      expect(edited.body.branchSummary).toEqual({ ratingAvg: 3.33, reviewsCount: 3 });

      // Admin deletes review2Id -> remaining (5, 3) => avg = 4, count = 2
      const adminDel = await request(app.getHttpServer())
        .delete(`/api/v1/reviews/${review2Id}`)
        .set('X-Forwarded-For', '10.31.5.8')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(adminDel.body.branchSummary).toEqual({ ratingAvg: 4, reviewsCount: 2 });

      // Customer 3 deletes their account via DELETE /users/me -> review3Id removed & branchA1 ratingAvg becomes 5, reviewsCount 1!
      await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('X-Forwarded-For', '10.31.5.9')
        .set('Authorization', `Bearer ${cust3Token}`)
        .send({ password: 'CustomerPass123' })
        .expect(200);
      cust3Id = ''; // already deleted

      const afterAccountDel = await request(app.getHttpServer())
        .get(`/api/v1/salons/${branchA1Id}/reviews`)
        .set('X-Forwarded-For', '10.31.5.9')
        .expect(200);
      expect(afterAccountDel.body.summary).toEqual({
        ratingAvg: 5,
        reviewsCount: 1,
        breakdown: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1 },
      });

      // Customer 1 deletes own review -> ratingAvg 0, reviewsCount 0
      const selfDel = await request(app.getHttpServer())
        .delete(`/api/v1/reviews/${review1Id}`)
        .set('X-Forwarded-For', '10.31.5.10')
        .set('Authorization', `Bearer ${cust1Token}`)
        .expect(200);
      expect(selfDel.body.branchSummary).toEqual({ ratingAvg: 0, reviewsCount: 0 });
    });
  });

  // =========================================================================
  // 6. LOCAL LATENCY BENCHMARKS (< 500ms)
  // =========================================================================

  describe('6. Local Latency Benchmarks (< 500ms per endpoint)', () => {
    it('6.1 Measures & asserts < 500ms response latency across all 7 key catalog & discovery endpoints', async () => {
      const benchmarks: Array<{ name: string; path: string; token?: string }> = [
        {
          name: 'GET /salons/explore',
          path: '/api/v1/salons/explore?lat=24.8138&lng=67.0300&radiusKm=25&sort=nearest',
        },
        { name: 'GET /salons/:branchId', path: `/api/v1/salons/${branchA1Id}` },
        { name: 'GET /salons/:branchId/services', path: `/api/v1/salons/${branchA1Id}/services` },
        { name: 'GET /salons/:branchId/deals', path: `/api/v1/salons/${branchA1Id}/deals` },
        { name: 'GET /salons/:branchId/reviews', path: `/api/v1/salons/${branchA1Id}/reviews` },
        { name: 'GET /owner/services', path: '/api/v1/owner/services', token: ownerAToken },
        { name: 'GET /owner/deals', path: '/api/v1/owner/deals', token: ownerAToken },
      ];

      for (const item of benchmarks) {
        const start = performance.now();
        const req = request(app.getHttpServer())
          .get(item.path)
          .set('X-Forwarded-For', '10.31.6.1');
        if (item.token) req.set('Authorization', `Bearer ${item.token}`);
        await req.expect(200);
        const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
        latencyReport[item.name] = elapsedMs;
        expect(elapsedMs).toBeLessThan(500);
      }
    });
  });
});
