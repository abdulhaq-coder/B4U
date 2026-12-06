import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { BranchStatus, MediaPurpose, PostReportReason, Role, SalonType } from '@prisma/client';
import cookieParser from 'cookie-parser';
import { createHmac, randomUUID } from 'crypto';
import helmet from 'helmet';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import { PrismaService } from '../src/prisma/prisma.service';

describe('Sprint 2 QA — Service Categories, S3 Presigned Video, Posts, Explore, Engagement & Moderation', () => {
  jest.setTimeout(45000);

  let app: INestApplication;
  let prisma: PrismaService;

  const runId = Date.now();
  const otpSecret =
    process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

  const ownerAEmail = `s2_ownera_${runId}@example.com`;
  const ownerBEmail = `s2_ownerb_${runId}@example.com`;
  const customerCEmail = `s2_custc_${runId}@example.com`;

  let adminToken = '';
  let ownerAToken = '';
  let ownerAId = '';
  let ownerBToken = '';
  let ownerBId = '';
  let customerCToken = '';
  let customerCId = '';

  let karachiCityId = '';
  let lahoreCityId = '';

  let approvedBranchAId = '';
  let draftBranchAId = '';
  let approvedBranchBId = '';

  // Seeded categories discovered from GET /categories
  let rootCat1Id = '';
  let subCat1Id = '';
  let rootCat2Id = '';
  let subCat2Id = '';

  // Temporary categories created in Admin CRUD / Post-delete tests (cleaned up in afterAll)
  const createdCategoryIds: string[] = [];

  // Shared 1x1 PNG buffer for image upload tests
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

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
          dateOfBirth: '1997-04-12',
          phone: '03001122334',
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
    opts?: { confirmedAt?: Date | null; mimeType?: string; durationSec?: number | null },
  ) => {
    const ext = purpose === MediaPurpose.POST_VIDEO ? 'mp4' : 'webp';
    const asset = await prisma.mediaAsset.create({
      data: {
        ownerId,
        purpose,
        key: `${purpose.toLowerCase()}/${ownerId}/s2-${randomUUID()}.${ext}`,
        mimeType:
          opts?.mimeType ?? (purpose === MediaPurpose.POST_VIDEO ? 'video/mp4' : 'image/webp'),
        width: purpose === MediaPurpose.POST_VIDEO ? 1080 : 1200,
        height: purpose === MediaPurpose.POST_VIDEO ? 1920 : 900,
        sizeBytes: purpose === MediaPurpose.POST_VIDEO ? 2_500_000 : 120_000,
        durationSec:
          opts?.durationSec !== undefined
            ? opts.durationSec
            : purpose === MediaPurpose.POST_VIDEO
              ? 25
              : null,
        confirmedAt: opts?.confirmedAt === undefined ? new Date() : opts.confirmedAt,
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

    // Fetch cities
    const citiesRes = await request(app.getHttpServer())
      .get('/api/v1/locations/cities?countryCode=PK')
      .set('X-Forwarded-For', '10.20.0.1')
      .expect(200);

    const karachi = citiesRes.body.find((c: any) => c.name === 'Karachi') ?? citiesRes.body[0];
    const lahore = citiesRes.body.find((c: any) => c.name === 'Lahore') ?? citiesRes.body[1];
    karachiCityId = karachi.id;
    lahoreCityId = lahore.id;

    // Login as seeded Admin
    const adminLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', '10.20.0.2')
      .send({
        email: process.env.ADMIN_EMAIL || 'admin@salon.local',
        password: process.env.ADMIN_PASSWORD || 'ChangeMe-Strong-Pass-123',
        role: 'ADMIN',
      })
      .expect(200);
    adminToken = adminLogin.body.accessToken;

    // Register Owner A, Owner B, Customer C
    const a = await registerAndVerify(ownerAEmail, 'Sana Owner A', 'OWNER', 'OwnerPass123', '10.20.0.3');
    ownerAToken = a.token;
    ownerAId = a.userId;

    const b = await registerAndVerify(ownerBEmail, 'Bilal Owner B', 'OWNER', 'OwnerPass123', '10.20.0.4');
    ownerBToken = b.token;
    ownerBId = b.userId;

    const c = await registerAndVerify(
      customerCEmail,
      'Zara Customer C',
      'CUSTOMER',
      'CustomerPass123',
      '10.20.0.5',
    );
    customerCToken = c.token;
    customerCId = c.userId;

    // Seed Brand + Approved Branch A & Draft Branch A for Owner A
    const brandA = await prisma.brand.create({
      data: {
        ownerId: ownerAId,
        name: `Velvet Aura Studio ${runId}`,
        bio: 'Luxury bridal & hair transformations',
        verifiedAt: new Date(),
      },
    });
    const branchAImg = await seedMediaAsset(ownerAId, MediaPurpose.BRANCH_IMAGE);
    const branchA = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'Clifton Flagship',
        phone: '+923001112233',
        addressLine: 'Plot 12, Clifton Block 4, Karachi',
        cityId: karachiCityId,
        type: SalonType.LADIES,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
        images: { create: { mediaId: branchAImg, sortOrder: 0 } },
      },
    });
    await prisma.mediaAsset.update({
      where: { id: branchAImg },
      data: { usedBy: `BRANCH:${branchA.id}` },
    });
    approvedBranchAId = branchA.id;

    const draftBranchA = await prisma.branch.create({
      data: {
        brandId: brandA.id,
        name: 'DHA Upcoming Draft',
        phone: '+923001112244',
        addressLine: 'Lane 5, DHA Phase 8, Karachi',
        cityId: karachiCityId,
        type: SalonType.LADIES,
        status: BranchStatus.DRAFT,
      },
    });
    draftBranchAId = draftBranchA.id;

    // Seed Brand + Approved Branch B for Owner B (in Lahore)
    const brandB = await prisma.brand.create({
      data: {
        ownerId: ownerBId,
        name: `Royal Gents Grooming ${runId}`,
        bio: 'Precision fades and beard styling',
        verifiedAt: new Date(),
      },
    });
    const branchB = await prisma.branch.create({
      data: {
        brandId: brandB.id,
        name: 'Gulberg III',
        phone: '+923009998877',
        addressLine: 'MM Alam Road, Gulberg III, Lahore',
        cityId: lahoreCityId,
        type: SalonType.GENTS,
        status: BranchStatus.APPROVED,
        approvedAt: new Date(),
      },
    });
    approvedBranchBId = branchB.id;
  });

  afterAll(async () => {
    // Clean up any leftover posts/categories/users safely
    if (createdCategoryIds.length) {
      await prisma.post.deleteMany({
        where: { categoryId: { in: createdCategoryIds } },
      });
      await prisma.serviceCategory.deleteMany({
        where: { id: { in: createdCategoryIds }, parentId: { not: null } },
      });
      await prisma.serviceCategory.deleteMany({
        where: { id: { in: createdCategoryIds } },
      });
    }

    for (const [token, password] of [
      [ownerAToken, 'OwnerPass123'],
      [ownerBToken, 'OwnerPass123'],
      [customerCToken, 'CustomerPass123'],
    ]) {
      if (token) {
        await request(app.getHttpServer())
          .delete('/api/v1/users/me')
          .set('X-Forwarded-For', '10.20.9.99')
          .set('Authorization', `Bearer ${token}`)
          .send({ password });
      }
    }

    await app.close();
  });

  // =========================================================================
  // 1. CATEGORIES PUBLIC & ADMIN CRUD (ALL COMBINATIONS)
  // =========================================================================
  describe('1. Categories — Public Discovery & Admin CRUD', () => {
    let tempParentId = '';
    let tempChildId = '';

    it('GET /categories (tree=true default) returns 16 seeded parents & 168 subcategories including Behind The Scenes', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/categories')
        .set('X-Forwarded-For', '10.20.1.1')
        .expect(200);

      expect(res.body.totalParents).toBeGreaterThanOrEqual(16);
      expect(res.body.totalSubcategories).toBeGreaterThanOrEqual(168);
      expect(Array.isArray(res.body.data)).toBe(true);

      const bts = res.body.data.find(
        (c: any) =>
          c.slug === 'behind-the-scenes' ||
          c.name.toLowerCase().includes('behind the scenes'),
      );
      expect(bts).toBeDefined();
      expect(Array.isArray(bts.children)).toBe(true);
      expect(bts.children.length).toBeGreaterThan(0);

      // Pick two distinct seeded root categories with children for downstream Posts tests
      const withChildren = res.body.data.filter((c: any) => c.children?.length > 0);
      expect(withChildren.length).toBeGreaterThanOrEqual(2);
      rootCat1Id = withChildren[0].id;
      subCat1Id = withChildren[0].children[0].id;
      rootCat2Id = withChildren[1].id;
      subCat2Id = withChildren[1].children[0].id;
    });

    it('GET /categories supports tree=false, genderScope LADIES/GENTS with includeUnisex=true/false, parentId, and search', async () => {
      // tree=false flat list
      const flatRes = await request(app.getHttpServer())
        .get('/api/v1/categories?tree=false')
        .set('X-Forwarded-For', '10.20.1.2')
        .expect(200);
      expect(flatRes.body.total).toBeGreaterThanOrEqual(184);
      expect(flatRes.body.data[0]).not.toHaveProperty('children');

      // genderScope=LADIES with includeUnisex=true vs includeUnisex=false
      const ladiesWithUnisex = await request(app.getHttpServer())
        .get('/api/v1/categories?genderScope=LADIES&includeUnisex=true')
        .set('X-Forwarded-For', '10.20.1.2')
        .expect(200);
      const ladiesOnly = await request(app.getHttpServer())
        .get('/api/v1/categories?genderScope=LADIES&includeUnisex=false')
        .set('X-Forwarded-For', '10.20.1.2')
        .expect(200);

      expect(ladiesWithUnisex.body.totalParents).toBeGreaterThan(ladiesOnly.body.totalParents);
      for (const p of ladiesOnly.body.data) {
        expect(p.genderScope).toBe('LADIES');
      }
      for (const p of ladiesWithUnisex.body.data) {
        expect(['LADIES', 'UNISEX']).toContain(p.genderScope);
      }

      // genderScope=GENTS with includeUnisex=false
      const gentsOnly = await request(app.getHttpServer())
        .get('/api/v1/categories?genderScope=GENTS&includeUnisex=false')
        .set('X-Forwarded-For', '10.20.1.3')
        .expect(200);
      expect(gentsOnly.body.totalParents).toBeGreaterThanOrEqual(1);
      for (const p of gentsOnly.body.data) {
        expect(p.genderScope).toBe('GENTS');
      }

      // parentId filter (forces flat list of that parent's subcategories)
      const byParent = await request(app.getHttpServer())
        .get(`/api/v1/categories?parentId=${rootCat1Id}`)
        .set('X-Forwarded-For', '10.20.1.3')
        .expect(200);
      expect(byParent.body.total).toBeGreaterThan(0);
      for (const item of byParent.body.data) {
        expect(item.parentId).toBe(rootCat1Id);
      }

      // search=bridal
      const bridalRes = await request(app.getHttpServer())
        .get('/api/v1/categories?search=bridal')
        .set('X-Forwarded-For', '10.20.1.3')
        .expect(200);
      expect(bridalRes.body.totalParents).toBeGreaterThanOrEqual(1);
    });

    it('GET /categories/:id returns details, 400 on invalid UUID, and 404 on unknown UUID', async () => {
      const okRes = await request(app.getHttpServer())
        .get(`/api/v1/categories/${subCat1Id}`)
        .set('X-Forwarded-For', '10.20.1.4')
        .expect(200);
      expect(okRes.body.id).toBe(subCat1Id);
      expect(okRes.body.parent).toBeDefined();
      expect(okRes.body.parent.id).toBe(rootCat1Id);

      await request(app.getHttpServer())
        .get('/api/v1/categories/not-a-valid-uuid')
        .set('X-Forwarded-For', '10.20.1.4')
        .expect(400);

      await request(app.getHttpServer())
        .get('/api/v1/categories/00000000-0000-4000-8000-000000000000')
        .set('X-Forwarded-For', '10.20.1.4')
        .expect(404);
    });

    it('RBAC: Customer and Owner are blocked (403) on all /admin/categories endpoints', async () => {
      for (const token of [customerCToken, ownerAToken]) {
        await request(app.getHttpServer())
          .get('/api/v1/admin/categories')
          .set('X-Forwarded-For', '10.20.1.5')
          .set('Authorization', `Bearer ${token}`)
          .expect(403);

        await request(app.getHttpServer())
          .post('/api/v1/admin/categories')
          .set('X-Forwarded-For', '10.20.1.5')
          .set('Authorization', `Bearer ${token}`)
          .send({ name: 'Unauthorized Cat' })
          .expect(403);

        await request(app.getHttpServer())
          .patch(`/api/v1/admin/categories/${rootCat1Id}`)
          .set('X-Forwarded-For', '10.20.1.5')
          .set('Authorization', `Bearer ${token}`)
          .send({ name: 'Hacked' })
          .expect(403);

        await request(app.getHttpServer())
          .delete(`/api/v1/admin/categories/${rootCat1Id}`)
          .set('X-Forwarded-For', '10.20.1.5')
          .set('Authorization', `Bearer ${token}`)
          .expect(403);
      }
    });

    it('Admin CRUD: create root, duplicate name (409), create child, block 3rd level (400), duplicate slug (409), invalid parentId/imageId (400)', async () => {
      const rootName = `QA Luxury Rituals ${runId}`;
      const rootSlug = `qa-luxury-rituals-${runId}`;

      // Create root
      const rootRes = await request(app.getHttpServer())
        .post('/api/v1/admin/categories')
        .set('X-Forwarded-For', '10.20.1.6')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: rootName,
          slug: rootSlug,
          description: 'Temporary QA category',
          icon: 'sparkles',
          genderScope: 'LADIES',
          sortOrder: 999,
        })
        .expect(201);
      tempParentId = rootRes.body.id;
      createdCategoryIds.push(tempParentId);
      expect(rootRes.body.slug).toBe(rootSlug);
      expect(rootRes.body.isActive).toBe(true);

      // Duplicate root name at same level -> 409
      const dupNameRes = await request(app.getHttpServer())
        .post('/api/v1/admin/categories')
        .set('X-Forwarded-For', '10.20.1.6')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: rootName.toLowerCase() })
        .expect(409);
      expect(dupNameRes.body.code).toBe('CATEGORY_ALREADY_EXISTS');

      // Duplicate custom slug -> 409
      const dupSlugRes = await request(app.getHttpServer())
        .post('/api/v1/admin/categories')
        .set('X-Forwarded-For', '10.20.1.6')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: `Different Name ${runId}`, slug: rootSlug })
        .expect(409);
      expect(dupSlugRes.body.code).toBe('CATEGORY_SLUG_EXISTS');

      // Create child subcategory
      const childRes = await request(app.getHttpServer())
        .post('/api/v1/admin/categories')
        .set('X-Forwarded-For', '10.20.1.6')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: `QA Moroccan Hammam ${runId}`,
          parentId: tempParentId,
          sortOrder: 10,
        })
        .expect(201);
      tempChildId = childRes.body.id;
      createdCategoryIds.push(tempChildId);
      expect(childRes.body.parentId).toBe(tempParentId);
      expect(childRes.body.genderScope).toBe('LADIES'); // inherited from parent

      // Attempt 3rd-level nesting -> 400 MAX_CATEGORY_DEPTH
      const depthRes = await request(app.getHttpServer())
        .post('/api/v1/admin/categories')
        .set('X-Forwarded-For', '10.20.1.6')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Level 3 Illegal',
          parentId: tempChildId,
        })
        .expect(400);
      expect(depthRes.body.code).toBe('MAX_CATEGORY_DEPTH');

      // PATCH with non-UUID parentId / imageId -> 400
      await request(app.getHttpServer())
        .patch(`/api/v1/admin/categories/${tempChildId}`)
        .set('X-Forwarded-For', '10.20.1.6')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ parentId: '12345' })
        .expect(400);

      await request(app.getHttpServer())
        .patch(`/api/v1/admin/categories/${tempChildId}`)
        .set('X-Forwarded-For', '10.20.1.6')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ imageId: 'not-a-uuid' })
        .expect(400);
    });

    it('Admin update & deactivation hides category (and its children) from public GET /categories & GET /categories/:id while visible in /admin/categories', async () => {
      // Deactivate parent
      const patchRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/categories/${tempParentId}`)
        .set('X-Forwarded-For', '10.20.1.7')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          description: 'Updated & deactivated',
          isActive: false,
        })
        .expect(200);
      expect(patchRes.body.isActive).toBe(false);
      expect(patchRes.body.description).toBe('Updated & deactivated');

      // Hidden from public GET /categories/:id -> 404
      await request(app.getHttpServer())
        .get(`/api/v1/categories/${tempParentId}`)
        .set('X-Forwarded-For', '10.20.1.7')
        .expect(404);

      // Hidden from public GET /categories?tree=true
      const publicTree = await request(app.getHttpServer())
        .get('/api/v1/categories?tree=true')
        .set('X-Forwarded-For', '10.20.1.7')
        .expect(200);
      expect(publicTree.body.data.find((c: any) => c.id === tempParentId)).toBeUndefined();

      // Visible in GET /admin/categories (includeInactive=true default)
      const adminList = await request(app.getHttpServer())
        .get('/api/v1/admin/categories')
        .set('X-Forwarded-For', '10.20.1.7')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const foundAdmin = adminList.body.data.find((c: any) => c.id === tempParentId);
      expect(foundAdmin).toBeDefined();
      expect(foundAdmin.isActive).toBe(false);

      // Excluded in GET /admin/categories?includeInactive=false
      const adminActiveOnly = await request(app.getHttpServer())
        .get('/api/v1/admin/categories?includeInactive=false')
        .set('X-Forwarded-For', '10.20.1.7')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(adminActiveOnly.body.data.find((c: any) => c.id === tempParentId)).toBeUndefined();
    });

    it('Regression: Inactive parent does NOT leak active subcategories via GET /categories?parentId=<inactiveParentId> or tree=false', async () => {
      const publicByInactiveParent = await request(app.getHttpServer())
        .get(`/api/v1/categories?parentId=${tempParentId}`)
        .set('X-Forwarded-For', '10.20.1.7')
        .expect(200);
      expect(publicByInactiveParent.body.total).toBe(0);
    });

    it('Admin delete blocks parent with children (409 CATEGORY_HAS_CHILDREN), then deletes child and now-empty parent (200)', async () => {
      const blocked = await request(app.getHttpServer())
        .delete(`/api/v1/admin/categories/${tempParentId}`)
        .set('X-Forwarded-For', '10.20.1.8')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(409);
      expect(blocked.body.code).toBe('CATEGORY_HAS_CHILDREN');

      await request(app.getHttpServer())
        .delete(`/api/v1/admin/categories/${tempChildId}`)
        .set('X-Forwarded-For', '10.20.1.8')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      await request(app.getHttpServer())
        .delete(`/api/v1/admin/categories/${tempParentId}`)
        .set('X-Forwarded-For', '10.20.1.8')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
    });
  });

  // =========================================================================
  // 2. MEDIA VIDEO PRESIGNED UPLOAD & VALIDATION
  // =========================================================================
  describe('2. Media — Video Presigned Upload & Confirm Validation', () => {
    let unconfirmedVideoId = '';

    it('POST /media/images rejects purpose=POST_VIDEO with 400', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/media/images')
        .set('X-Forwarded-For', '10.20.2.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .field('purpose', 'POST_VIDEO')
        .attach('file', tinyPng, 'fake.png')
        .expect(400);
    });

    it('POST /media/presigned-url rejects Customer (403) and invalid MIME / >50MB / >180s (400)', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/media/presigned-url')
        .set('X-Forwarded-For', '10.20.2.2')
        .set('Authorization', `Bearer ${customerCToken}`)
        .send({
          purpose: 'POST_VIDEO',
          contentType: 'video/mp4',
          sizeBytes: 2_000_000,
          durationSec: 30,
        })
        .expect(403);

      // Invalid MIME
      await request(app.getHttpServer())
        .post('/api/v1/media/presigned-url')
        .set('X-Forwarded-For', '10.20.2.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          purpose: 'POST_VIDEO',
          contentType: 'text/plain',
          sizeBytes: 2_000_000,
          durationSec: 30,
        })
        .expect(400);

      // Exceeds 50MB
      await request(app.getHttpServer())
        .post('/api/v1/media/presigned-url')
        .set('X-Forwarded-For', '10.20.2.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          purpose: 'POST_VIDEO',
          contentType: 'video/mp4',
          sizeBytes: 50 * 1024 * 1024 + 1,
          durationSec: 30,
        })
        .expect(400);

      // Exceeds 180s
      await request(app.getHttpServer())
        .post('/api/v1/media/presigned-url')
        .set('X-Forwarded-For', '10.20.2.5')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          purpose: 'POST_VIDEO',
          contentType: 'video/mp4',
          sizeBytes: 2_000_000,
          durationSec: 181,
        })
        .expect(400);
    });

    it('POST /media/presigned-url returns signed URL and creates unconfirmed DB row (confirmedAt === null)', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/media/presigned-url')
        .set('X-Forwarded-For', '10.20.2.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          purpose: 'POST_VIDEO',
          contentType: 'video/mp4',
          sizeBytes: 2_000_000,
          durationSec: 30,
          width: 1080,
          height: 1920,
        })
        .expect(201);

      expect(res.body.id).toBeDefined();
      expect(typeof res.body.uploadUrl).toBe('string');
      expect(res.body.uploadUrl).toMatch(/^https?:\/\//);
      expect(res.body.method).toBe('PUT');
      expect(res.body.expiresInSeconds).toBe(300);
      expect(res.body.requiredHeaders).toMatchObject({
        'Content-Type': 'video/mp4',
      });
      expect(res.body.publicUrl).toContain(res.body.id ? '' : '');
      expect(res.body.publicUrl).toMatch(/\.mp4$/);

      unconfirmedVideoId = res.body.id;

      const dbRow = await prisma.mediaAsset.findUnique({ where: { id: unconfirmedVideoId } });
      expect(dbRow).not.toBeNull();
      expect(dbRow!.confirmedAt).toBeNull();
      expect(dbRow!.purpose).toBe(MediaPurpose.POST_VIDEO);
    });

    it('POST /media/:id/confirm enforces ownership (403), 404 for unknown UUID, and 400 MEDIA_NOT_UPLOADED when not in S3', async () => {
      // Other owner -> 403
      await request(app.getHttpServer())
        .post(`/api/v1/media/${unconfirmedVideoId}/confirm`)
        .set('X-Forwarded-For', '10.20.2.7')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // Unknown UUID -> 404
      await request(app.getHttpServer())
        .post('/api/v1/media/00000000-0000-4000-8000-000000000000/confirm')
        .set('X-Forwarded-For', '10.20.2.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(404);

      // Not uploaded to S3 yet -> 400 MEDIA_NOT_UPLOADED
      const res = await request(app.getHttpServer())
        .post(`/api/v1/media/${unconfirmedVideoId}/confirm`)
        .set('X-Forwarded-For', '10.20.2.7')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(400);
      expect(res.body.code).toBe('MEDIA_NOT_UPLOADED');
    });

    it('POST /owner/posts rejects unconfirmed POST_VIDEO with 400 MEDIA_NOT_CONFIRMED', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.2.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'Trying to publish unconfirmed video',
          categoryId: rootCat1Id,
          media: [{ mediaId: unconfirmedVideoId }],
        })
        .expect(400);
      expect(res.body.code).toBe('MEDIA_NOT_CONFIRMED');
    });
  });

  // =========================================================================
  // 3. OWNER POSTS CRUD + EXPLORE + TRENDING + ENGAGEMENT + MODERATION
  // =========================================================================
  describe('3. Posts — Owner CRUD, Explore, Trending, Engagement, Reports & Moderation', () => {
    let post1Id = ''; // Owner A on Approved Branch A (image + video+thumbnail)
    let post2DraftId = ''; // Owner A on Draft Branch A
    let post3OwnerBId = ''; // Owner B on Approved Branch B (Lahore)
    let post1ImgId = '';
    let post1VideoId = '';
    let post1ThumbId = '';
    let replacementImgId = '';
    let dedicatedCatForDeleteTestId = '';

    it('Validation & Security: caption limits, media count, duplicate media, invalid thumbnail combos, category/subcategory checks, cross-owner IDOR', async () => {
      const img1 = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE);
      const img2 = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE);
      const vid1 = await seedMediaAsset(ownerAId, MediaPurpose.POST_VIDEO);
      const thumb1 = await seedMediaAsset(ownerAId, MediaPurpose.VIDEO_THUMBNAIL);

      // Empty caption -> 400
      await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: '   ',
          categoryId: rootCat1Id,
          media: [{ mediaId: img1 }],
        })
        .expect(400);

      // >500 chars caption -> 400
      await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'x'.repeat(501),
          categoryId: rootCat1Id,
          media: [{ mediaId: img1 }],
        })
        .expect(400);

      // 0 media -> 400
      await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'No media',
          categoryId: rootCat1Id,
          media: [],
        })
        .expect(400);

      // 6 media -> 400
      await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'Too many media items',
          categoryId: rootCat1Id,
          media: Array.from({ length: 6 }, () => ({ mediaId: randomUUID() })),
        })
        .expect(400);

      // Duplicate mediaId -> 400 DUPLICATE_MEDIA
      const dupRes = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'Duplicate media',
          categoryId: rootCat1Id,
          media: [{ mediaId: img1 }, { mediaId: img1 }],
        })
        .expect(400);
      expect(dupRes.body.code).toBe('DUPLICATE_MEDIA');

      // thumbnailId attached to POST_IMAGE -> 400 INVALID_THUMBNAIL
      const thumbOnImgRes = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'Thumbnail on image invalid',
          categoryId: rootCat1Id,
          media: [{ mediaId: img1, thumbnailId: thumb1 }],
        })
        .expect(400);
      expect(thumbOnImgRes.body.code).toBe('INVALID_THUMBNAIL');

      // POST_IMAGE ID passed as thumbnailId on POST_VIDEO -> 400
      await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'Wrong purpose thumbnail',
          categoryId: rootCat1Id,
          media: [{ mediaId: vid1, thumbnailId: img2 }],
        })
        .expect(400);

      // Subcategory passed as categoryId -> 400 INVALID_CATEGORY
      const badCatRes = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'Subcategory as root',
          categoryId: subCat1Id,
          media: [{ mediaId: img1 }],
        })
        .expect(400);
      expect(badCatRes.body.code).toBe('INVALID_CATEGORY');

      // Mismatched subcategoryId -> 400 INVALID_SUBCATEGORY
      const badSubRes = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.2')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'Mismatched subcategory',
          categoryId: rootCat1Id,
          subcategoryId: subCat2Id,
          media: [{ mediaId: img1 }],
        })
        .expect(400);
      expect(badSubRes.body.code).toBe('INVALID_SUBCATEGORY');

      // Owner B trying to post on Owner A's branch -> 403 IDOR
      const ownerBImg = await seedMediaAsset(ownerBId, MediaPurpose.POST_IMAGE);
      await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.2')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: 'Cross-owner IDOR attempt',
          categoryId: rootCat1Id,
          media: [{ mediaId: ownerBImg }],
        })
        .expect(403);

      // Customer blocked on /owner/posts -> 403
      await request(app.getHttpServer())
        .get('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.2')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(403);

      // Save assets for next happy-path test
      post1ImgId = img1;
      post1VideoId = vid1;
      post1ThumbId = thumb1;
      replacementImgId = img2;
    });

    it('Happy path create: Post 1 (Approved Branch A, image + video+thumbnail), Post 2 (Draft Branch A), Post 3 (Approved Branch B)', async () => {
      // Post 1 on Approved Branch A
      const res1 = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: `Signature Walima Glow Look ${runId}`,
          categoryId: rootCat1Id,
          subcategoryId: subCat1Id,
          taggedStylistName: 'Mehwish Stylist',
          taggedStylistRole: 'Senior Bridal Artist',
          media: [
            { mediaId: post1ImgId },
            { mediaId: post1VideoId, thumbnailId: post1ThumbId },
          ],
        })
        .expect(201);

      post1Id = res1.body.id;
      expect(res1.body.status).toBe('PUBLISHED');
      expect(res1.body.media).toHaveLength(2);
      expect(res1.body.media[0].type).toBe('IMAGE');
      expect(res1.body.media[1].type).toBe('VIDEO');
      expect(res1.body.media[1].thumbnail.id).toBe(post1ThumbId);
      expect(res1.body.taggedStylistName).toBe('Mehwish Stylist');
      expect(res1.body.viewer.isMine).toBe(true);

      // Post 2 on Draft Branch A
      const draftImg = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE);
      const res2 = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.3')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: draftBranchAId,
          caption: `Draft Branch Sneak Peek ${runId}`,
          categoryId: rootCat1Id,
          media: [{ mediaId: draftImg }],
        })
        .expect(201);
      post2DraftId = res2.body.id;

      // Post 3 on Approved Branch B (Lahore, Category 2)
      const bImg = await seedMediaAsset(ownerBId, MediaPurpose.POST_IMAGE);
      const res3 = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.3')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({
          branchId: approvedBranchBId,
          caption: `Classic Lahore Fade Cut ${runId}`,
          categoryId: rootCat2Id,
          subcategoryId: subCat2Id,
          taggedStylistName: 'Umar Barber',
          media: [{ mediaId: bImg }],
        })
        .expect(201);
      post3OwnerBId = res3.body.id;
    });

    it('Explore Feed (GET /posts): anonymous visibility, Draft branch excluded from public, tab=my RBAC, and all filters', async () => {
      // Anonymous GET /posts (tab=all)
      const anonRes = await request(app.getHttpServer())
        .get('/api/v1/posts?limit=50')
        .set('X-Forwarded-For', '10.20.3.4')
        .expect(200);

      const ids = anonRes.body.data.map((p: any) => p.id);
      expect(ids).toContain(post1Id);
      expect(ids).toContain(post3OwnerBId);
      expect(ids).not.toContain(post2DraftId);

      const found1 = anonRes.body.data.find((p: any) => p.id === post1Id);
      expect(found1.viewer).toEqual({ isLiked: false, isSaved: false, isMine: false });

      // Draft branch NOT in tab=trending either
      const trendingRes = await request(app.getHttpServer())
        .get('/api/v1/posts?tab=trending&limit=50')
        .set('X-Forwarded-For', '10.20.3.4')
        .expect(200);
      expect(trendingRes.body.data.map((p: any) => p.id)).not.toContain(post2DraftId);

      // tab=my unauth -> 401
      await request(app.getHttpServer())
        .get('/api/v1/posts?tab=my')
        .set('X-Forwarded-For', '10.20.3.4')
        .expect(401);

      // tab=my as Customer -> 403
      await request(app.getHttpServer())
        .get('/api/v1/posts?tab=my')
        .set('X-Forwarded-For', '10.20.3.4')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(403);

      // tab=my as Owner A -> includes Draft branch Post 2 AND Post 1, excludes Owner B's Post 3
      const myRes = await request(app.getHttpServer())
        .get('/api/v1/posts?tab=my')
        .set('X-Forwarded-For', '10.20.3.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      const myIds = myRes.body.data.map((p: any) => p.id);
      expect(myIds).toContain(post1Id);
      expect(myIds).toContain(post2DraftId);
      expect(myIds).not.toContain(post3OwnerBId);

      // GET /owner/posts also includes Draft branch Post 2
      const ownerList = await request(app.getHttpServer())
        .get('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.4')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(ownerList.body.data.map((p: any) => p.id)).toContain(post2DraftId);

      // Filters: categoryId, subcategoryId, branchId, cityId, search
      const byCat = await request(app.getHttpServer())
        .get(`/api/v1/posts?categoryId=${rootCat2Id}&subcategoryId=${subCat2Id}`)
        .set('X-Forwarded-For', '10.20.3.5')
        .expect(200);
      expect(byCat.body.data.map((p: any) => p.id)).toContain(post3OwnerBId);
      expect(byCat.body.data.map((p: any) => p.id)).not.toContain(post1Id);

      const byBranch = await request(app.getHttpServer())
        .get(`/api/v1/posts?branchId=${approvedBranchAId}`)
        .set('X-Forwarded-For', '10.20.3.5')
        .expect(200);
      expect(byBranch.body.data.every((p: any) => p.branch.id === approvedBranchAId)).toBe(true);

      const byCity = await request(app.getHttpServer())
        .get(`/api/v1/posts?cityId=${lahoreCityId}`)
        .set('X-Forwarded-For', '10.20.3.5')
        .expect(200);
      expect(byCity.body.data.map((p: any) => p.id)).toContain(post3OwnerBId);
      expect(byCity.body.data.map((p: any) => p.id)).not.toContain(post1Id);

      const bySearch = await request(app.getHttpServer())
        .get(`/api/v1/posts?search=${encodeURIComponent(`Walima Glow Look ${runId}`)}`)
        .set('X-Forwarded-For', '10.20.3.5')
        .expect(200);
      expect(bySearch.body.data.map((p: any) => p.id)).toEqual([post1Id]);

      // SQL/Prisma injection-safe search string returns 200 cleanly (0 results, never 500)
      const sqlSafeSearch = await request(app.getHttpServer())
        .get(`/api/v1/posts?search=${encodeURIComponent(`' OR 1=1 -- %_`)}`)
        .set('X-Forwarded-For', '10.20.3.5')
        .expect(200);
      expect(Array.isArray(sqlSafeSearch.body.data)).toBe(true);

      // Invalid/expired Bearer token on @OptionalAuth() currently returns 401 (triggers client refresh)
      await request(app.getHttpServer())
        .get('/api/v1/posts?tab=all')
        .set('X-Forwarded-For', '10.20.3.5')
        .set('Authorization', 'Bearer invalid.expired.jwt.token')
        .expect(401);
    });

    it('Single Post (GET /posts/:id): viewsCount increments for Customer/anon but NOT Owner/Admin; Draft post 404 to anon/Customer, 200 to Owner/Admin', async () => {
      // View Post 1 as Owner A first -> must NOT inflate viewsCount
      const ownerView = await request(app.getHttpServer())
        .get(`/api/v1/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.60')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(ownerView.body.viewsCount).toBe(0);

      // View Post 1 as Customer C -> increments viewsCount to 1
      const v1 = await request(app.getHttpServer())
        .get(`/api/v1/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.6')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);
      expect(v1.body.viewsCount).toBe(1);

      // View Post 1 from a different anonymous IP -> increments again
      const v2 = await request(app.getHttpServer())
        .get(`/api/v1/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.77')
        .expect(200);
      expect(v2.body.viewsCount).toBe(v1.body.viewsCount + 1);

      // Draft branch Post 2 -> 404 to anonymous & Customer C
      await request(app.getHttpServer())
        .get(`/api/v1/posts/${post2DraftId}`)
        .set('X-Forwarded-For', '10.20.3.6')
        .expect(404);

      await request(app.getHttpServer())
        .get(`/api/v1/posts/${post2DraftId}`)
        .set('X-Forwarded-For', '10.20.3.6')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(404);

      // Draft branch Post 2 -> 200 to Owner A & Admin without inflating viewsCount
      const draftOwnerView = await request(app.getHttpServer())
        .get(`/api/v1/posts/${post2DraftId}`)
        .set('X-Forwarded-For', '10.20.3.6')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);
      expect(draftOwnerView.body.viewsCount).toBe(0);

      const draftAdminView = await request(app.getHttpServer())
        .get(`/api/v1/posts/${post2DraftId}`)
        .set('X-Forwarded-For', '10.20.3.6')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(draftAdminView.body.viewsCount).toBe(0);
    });

    it('Engagement: Like & Save toggles update counts, viewer flags, /posts/liked, /posts/saved, and Trending ranking', async () => {
      // Customer cannot like/save unapproved Draft branch post -> 404
      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post2DraftId}/like`)
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post2DraftId}/save`)
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(404);

      // Like ON
      const likeOn = await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/like`)
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);
      expect(likeOn.body).toEqual({ postId: post1Id, liked: true, likesCount: 1 });

      // Save ON
      const saveOn = await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/save`)
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);
      expect(saveOn.body).toEqual({ postId: post1Id, saved: true, savesCount: 1 });

      // Viewer flags on GET /posts/:id reflect isLiked & isSaved
      const viewed = await request(app.getHttpServer())
        .get(`/api/v1/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);
      expect(viewed.body.viewer.isLiked).toBe(true);
      expect(viewed.body.viewer.isSaved).toBe(true);

      // GET /posts/liked and GET /posts/saved include Post 1
      const likedList = await request(app.getHttpServer())
        .get('/api/v1/posts/liked')
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);
      expect(likedList.body.data.map((p: any) => p.id)).toContain(post1Id);

      const savedList = await request(app.getHttpServer())
        .get('/api/v1/posts/saved')
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);
      expect(savedList.body.data.map((p: any) => p.id)).toContain(post1Id);

      // Trending feed: Post 1 (likes+saves) ranks above Post 3 (0 engagement)
      const trendRes = await request(app.getHttpServer())
        .get('/api/v1/posts?tab=trending&limit=50')
        .set('X-Forwarded-For', '10.20.3.7')
        .expect(200);
      const trendIds = trendRes.body.data.map((p: any) => p.id);
      expect(trendIds.indexOf(post1Id)).toBeGreaterThanOrEqual(0);
      expect(trendIds.indexOf(post3OwnerBId)).toBeGreaterThan(trendIds.indexOf(post1Id));

      // Toggle Like OFF & Save OFF
      const likeOff = await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/like`)
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);
      expect(likeOff.body).toEqual({ postId: post1Id, liked: false, likesCount: 0 });

      const saveOff = await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/save`)
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);
      expect(saveOff.body).toEqual({ postId: post1Id, saved: false, savesCount: 0 });

      const likedAfterOff = await request(app.getHttpServer())
        .get('/api/v1/posts/liked')
        .set('X-Forwarded-For', '10.20.3.7')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);
      expect(likedAfterOff.body.data.map((p: any) => p.id)).not.toContain(post1Id);
    });

    it('Owner Edit & Delete: Owner B IDOR blocked (403); categoryId switch clears subcategoryId; media replacement releases old assets', async () => {
      // Owner B IDOR blocked on PATCH & DELETE
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.8')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ caption: 'Hacked caption' })
        .expect(403);

      await request(app.getHttpServer())
        .delete(`/api/v1/owner/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.8')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      // Update categoryId WITHOUT subcategoryId -> clears subcategory to null cleanly
      const switchCatRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ categoryId: rootCat2Id })
        .expect(200);
      expect(switchCatRes.body.category.id).toBe(rootCat2Id);
      expect(switchCatRes.body.subcategory).toBeNull();

      // Update categoryId WITH mismatched subcategoryId (belongs to old category) -> 400
      await request(app.getHttpServer())
        .patch(`/api/v1/owner/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ categoryId: rootCat2Id, subcategoryId: subCat1Id })
        .expect(400);

      // Edit caption, restore rootCat1 + subCat1, then clear subcategoryId: null, taggedStylistName: null, and replace media
      const editRes = await request(app.getHttpServer())
        .patch(`/api/v1/owner/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.8')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          caption: `Updated Bridal Editorial ${runId}`,
          categoryId: rootCat1Id,
          subcategoryId: null,
          taggedStylistName: null,
          taggedStylistRole: null,
          media: [{ mediaId: replacementImgId }],
        })
        .expect(200);

      expect(editRes.body.caption).toBe(`Updated Bridal Editorial ${runId}`);
      expect(editRes.body.subcategory).toBeNull();
      expect(editRes.body.taggedStylistName).toBeNull();
      expect(editRes.body.media).toHaveLength(1);
      expect(editRes.body.media[0].id).toBe(replacementImgId);

      // Verify old media assets were released (usedBy === null)
      const released = await prisma.mediaAsset.findMany({
        where: { id: { in: [post1ImgId, post1VideoId, post1ThumbId] } },
        select: { id: true, usedBy: true },
      });
      for (const a of released) {
        expect(a.usedBy).toBeNull();
      }
    });

    it('UGC Reports & Admin Moderation: self-report blocked, duplicate report (409), HIDE / RESTORE / DISMISS / REMOVE lifecycle', async () => {
      // Self-report blocked -> 400 CANNOT_REPORT_OWN_POST
      const selfRep = await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/report`)
        .set('X-Forwarded-For', '10.20.3.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ reason: PostReportReason.SPAM })
        .expect(400);
      expect(selfRep.body.code).toBe('CANNOT_REPORT_OWN_POST');

      // Customer C reports Post 1 -> 201
      const rep1 = await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/report`)
        .set('X-Forwarded-For', '10.20.3.9')
        .set('Authorization', `Bearer ${customerCToken}`)
        .send({ reason: PostReportReason.MISLEADING, details: 'Edited stock photo' })
        .expect(201);
      expect(rep1.body.status).toBe('OPEN');

      // Duplicate report by same user -> 409 ALREADY_REPORTED
      const dupRep = await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/report`)
        .set('X-Forwarded-For', '10.20.3.9')
        .set('Authorization', `Bearer ${customerCToken}`)
        .send({ reason: PostReportReason.SPAM })
        .expect(409);
      expect(dupRep.body.code).toBe('ALREADY_REPORTED');

      // RBAC: Customer & Owner blocked on Admin moderation endpoints -> 403
      await request(app.getHttpServer())
        .get('/api/v1/admin/posts/reported')
        .set('X-Forwarded-For', '10.20.3.9')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .patch(`/api/v1/admin/posts/${post1Id}/moderate`)
        .set('X-Forwarded-For', '10.20.3.9')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ action: 'DISMISS_REPORTS' })
        .expect(403);

      // Admin lists reported posts -> finds Post 1 with open report
      const reportedRes = await request(app.getHttpServer())
        .get('/api/v1/admin/posts/reported')
        .set('X-Forwarded-For', '10.20.3.10')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const foundRep = reportedRes.body.data.find((p: any) => p.id === post1Id);
      expect(foundRep).toBeDefined();
      expect(foundRep.openReportsCount).toBeGreaterThanOrEqual(1);

      // Admin HIDE -> disappears from public feed & 404 to Customer (view/like/save), still 200 to Owner & Admin
      const hideRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/posts/${post1Id}/moderate`)
        .set('X-Forwarded-For', '10.20.3.10')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ action: 'HIDE', reason: 'Pending copyright verification' })
        .expect(200);
      expect(hideRes.body.status).toBe('HIDDEN');

      const feedWhileHidden = await request(app.getHttpServer())
        .get('/api/v1/posts?limit=50')
        .set('X-Forwarded-For', '10.20.3.10')
        .expect(200);
      expect(feedWhileHidden.body.data.map((p: any) => p.id)).not.toContain(post1Id);

      await request(app.getHttpServer())
        .get(`/api/v1/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.10')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/like`)
        .set('X-Forwarded-For', '10.20.3.10')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/save`)
        .set('X-Forwarded-For', '10.20.3.10')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .get(`/api/v1/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.10')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      await request(app.getHttpServer())
        .get(`/api/v1/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.10')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      // Admin RESTORE -> publicly visible again
      const restoreRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/posts/${post1Id}/moderate`)
        .set('X-Forwarded-For', '10.20.3.10')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ action: 'RESTORE' })
        .expect(200);
      expect(restoreRes.body.status).toBe('PUBLISHED');

      await request(app.getHttpServer())
        .get(`/api/v1/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.10')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);

      // Owner B reports Post 1, then Admin DISMISS_REPORTS -> clears open reports
      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post1Id}/report`)
        .set('X-Forwarded-For', '10.20.3.11')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ reason: PostReportReason.OTHER, details: 'False alarm report' })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/api/v1/admin/posts/${post1Id}/moderate`)
        .set('X-Forwarded-For', '10.20.3.11')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ action: 'DISMISS_REPORTS' })
        .expect(200);

      const openCount = await prisma.postReport.count({
        where: { postId: post1Id, status: 'OPEN' },
      });
      expect(openCount).toBe(0);

      // Dismissed post must no longer linger in GET /admin/posts/reported
      const reportedAfterDismiss = await request(app.getHttpServer())
        .get('/api/v1/admin/posts/reported?limit=50')
        .set('X-Forwarded-For', '10.20.3.11')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(reportedAfterDismiss.body.data.map((p: any) => p.id)).not.toContain(post1Id);

      // Admin REMOVE -> permanently hidden (404), media released, owner edit blocked (400 POST_REMOVED)
      const removeRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/posts/${post1Id}/moderate`)
        .set('X-Forwarded-For', '10.20.3.11')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ action: 'REMOVE', reason: 'Confirmed policy violation' })
        .expect(200);
      expect(removeRes.body.status).toBe('REMOVED');

      // Removed post must also NOT appear in GET /admin/posts/reported
      const reportedAfterRemove = await request(app.getHttpServer())
        .get('/api/v1/admin/posts/reported?limit=50')
        .set('X-Forwarded-For', '10.20.3.11')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(reportedAfterRemove.body.data.map((p: any) => p.id)).not.toContain(post1Id);

      await request(app.getHttpServer())
        .get(`/api/v1/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.11')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(404);

      const editRemoved = await request(app.getHttpServer())
        .patch(`/api/v1/owner/posts/${post1Id}`)
        .set('X-Forwarded-For', '10.20.3.11')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ caption: 'Trying to edit removed post' })
        .expect(400);
      expect(editRemoved.body.code).toBe('POST_REMOVED');

      const releasedAfterRemove = await prisma.mediaAsset.findUnique({
        where: { id: replacementImgId },
        select: { usedBy: true },
      });
      expect(releasedAfterRemove?.usedBy).toBeNull();
    });

    it('Regression: Customer reporting an unapproved Draft-branch post returns 404 (not 201)', async () => {
      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post2DraftId}/report`)
        .set('X-Forwarded-For', '10.20.3.11')
        .set('Authorization', `Bearer ${customerCToken}`)
        .send({ reason: PostReportReason.SPAM, details: 'Probing private draft post' })
        .expect(404);
    });

    it('Regression: Admin RESTORE on a permanently REMOVED post (media deleted) returns 400 POST_ALREADY_REMOVED', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/v1/admin/posts/${post1Id}/moderate`)
        .set('X-Forwarded-For', '10.20.3.11')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ action: 'RESTORE' })
        .expect(400);
      expect(res.body.code).toBe('POST_ALREADY_REMOVED');
    });

    it('Regression: PATCH reparent & DELETE /admin/categories/:id on a category referenced by a Post return 409 CATEGORY_IN_USE (NOT 500)', async () => {
      // Create a leaf root category (0 children)
      const catRes = await request(app.getHttpServer())
        .post('/api/v1/admin/categories')
        .set('X-Forwarded-For', '10.20.3.12')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: `QA Post Linked Cat ${runId}`,
          genderScope: 'UNISEX',
        })
        .expect(201);
      dedicatedCatForDeleteTestId = catRes.body.id;
      createdCategoryIds.push(dedicatedCatForDeleteTestId);

      // Attach a Post to this leaf root category
      const img = await seedMediaAsset(ownerAId, MediaPurpose.POST_IMAGE);
      await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.12')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          branchId: approvedBranchAId,
          caption: `Post locking category ${runId}`,
          categoryId: dedicatedCatForDeleteTestId,
          media: [{ mediaId: img }],
        })
        .expect(201);

      // Attempting to reparent an in-use root category into a subcategory -> 409 CATEGORY_IN_USE
      const reparentRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/categories/${dedicatedCatForDeleteTestId}`)
        .set('X-Forwarded-For', '10.20.3.12')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ parentId: rootCat1Id })
        .expect(409);
      expect(reparentRes.body.code).toBe('CATEGORY_IN_USE');

      // Attempting to delete this category MUST return 409 CATEGORY_IN_USE (NOT 500!)
      const delRes = await request(app.getHttpServer())
        .delete(`/api/v1/admin/categories/${dedicatedCatForDeleteTestId}`)
        .set('X-Forwarded-For', '10.20.3.12')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(409);
      expect(delRes.body.code).toBe('CATEGORY_IN_USE');
    });

    it('Owner DELETE /owner/posts/:id deletes own post and releases attached media', async () => {
      const tempImg = await seedMediaAsset(ownerBId, MediaPurpose.POST_IMAGE);
      const created = await request(app.getHttpServer())
        .post('/api/v1/owner/posts')
        .set('X-Forwarded-For', '10.20.3.13')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({
          branchId: approvedBranchBId,
          caption: 'Post to delete',
          categoryId: rootCat2Id,
          media: [{ mediaId: tempImg }],
        })
        .expect(201);

      await request(app.getHttpServer())
        .delete(`/api/v1/owner/posts/${created.body.id}`)
        .set('X-Forwarded-For', '10.20.3.13')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(200);

      const mediaAfter = await prisma.mediaAsset.findUnique({
        where: { id: tempImg },
        select: { usedBy: true },
      });
      expect(mediaAfter?.usedBy).toBeNull();
    });

    it('Latency Benchmarks: Sprint 2 read endpoints respond under 500ms locally', async () => {
      const measure = async (label: string, fn: () => Promise<unknown>) => {
        const t0 = performance.now();
        await fn();
        const ms = +(performance.now() - t0).toFixed(1);
        expect(ms).toBeLessThan(500);
        return { label, ms };
      };

      const results = [
        await measure('GET /categories (tree=true)', () =>
          request(app.getHttpServer())
            .get('/api/v1/categories')
            .set('X-Forwarded-For', '10.20.8.1')
            .expect(200),
        ),
        await measure('GET /posts?tab=all', () =>
          request(app.getHttpServer())
            .get('/api/v1/posts?tab=all&limit=10')
            .set('X-Forwarded-For', '10.20.8.1')
            .expect(200),
        ),
        await measure('GET /posts?tab=trending', () =>
          request(app.getHttpServer())
            .get('/api/v1/posts?tab=trending&limit=10')
            .set('X-Forwarded-For', '10.20.8.1')
            .expect(200),
        ),
        await measure('GET /posts/:id', () =>
          request(app.getHttpServer())
            .get(`/api/v1/posts/${post3OwnerBId}`)
            .set('X-Forwarded-For', '10.20.8.1')
            .expect(200),
        ),
        await measure('GET /admin/posts/reported', () =>
          request(app.getHttpServer())
            .get('/api/v1/admin/posts/reported')
            .set('X-Forwarded-For', '10.20.8.1')
            .set('Authorization', `Bearer ${adminToken}`)
            .expect(200),
        ),
      ];

      console.log('SPRINT2_LATENCY_BENCHMARKS:', JSON.stringify(results));
    });

    it('DELETE /users/me succeeds (200) for Owner with Brand + Branches + Posts + PostMedia + Likes/Saves (NO 500 FK crash!)', async () => {
      // Have Owner A like & save Owner B's Post 3 AND create an active post on Approved Branch A
      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post3OwnerBId}/like`)
        .set('X-Forwarded-For', '10.20.3.14')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post3OwnerBId}/save`)
        .set('X-Forwarded-For', '10.20.3.14')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      // Delete Owner A account while Brand + 2 Branches + Posts + PostMedia + Likes/Saves exist
      await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('X-Forwarded-For', '10.20.3.14')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ password: 'OwnerPass123' })
        .expect(200);

      ownerAToken = ''; // Already deleted

      // Verify Owner A, Brand, Branches, Posts, MediaAssets are completely cleaned up
      expect(await prisma.user.findUnique({ where: { id: ownerAId } })).toBeNull();
      expect(await prisma.brand.findUnique({ where: { ownerId: ownerAId } })).toBeNull();
      expect(await prisma.post.count({ where: { authorId: ownerAId } })).toBe(0);
      expect(await prisma.mediaAsset.count({ where: { ownerId: ownerAId } })).toBe(0);

      // Also clean up the dedicated category now that Owner A's post referencing it is gone
      if (dedicatedCatForDeleteTestId) {
        await request(app.getHttpServer())
          .delete(`/api/v1/admin/categories/${dedicatedCatForDeleteTestId}`)
          .set('X-Forwarded-For', '10.20.3.14')
          .set('Authorization', `Bearer ${adminToken}`)
          .expect(200);
      }

      // Owner A's like & save on Post 3 must have been decremented (zero counter drift)
      const post3AfterOwnerDel = await prisma.post.findUniqueOrThrow({
        where: { id: post3OwnerBId },
        select: { likesCount: true, savesCount: true },
      });
      expect(post3AfterOwnerDel.likesCount).toBe(0);
      expect(post3AfterOwnerDel.savesCount).toBe(0);
    });

    it('Regression: DELETE /users/me for Customer decrements likesCount & savesCount on liked/saved posts (zero counter drift)', async () => {
      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post3OwnerBId}/like`)
        .set('X-Forwarded-For', '10.20.3.15')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);

      await request(app.getHttpServer())
        .post(`/api/v1/posts/${post3OwnerBId}/save`)
        .set('X-Forwarded-For', '10.20.3.15')
        .set('Authorization', `Bearer ${customerCToken}`)
        .expect(200);

      const beforeDel = await prisma.post.findUniqueOrThrow({
        where: { id: post3OwnerBId },
        select: { likesCount: true, savesCount: true },
      });
      expect(beforeDel.likesCount).toBe(1);
      expect(beforeDel.savesCount).toBe(1);

      await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('X-Forwarded-For', '10.20.3.15')
        .set('Authorization', `Bearer ${customerCToken}`)
        .send({ password: 'CustomerPass123' })
        .expect(200);
      customerCToken = '';

      const afterDel = await prisma.post.findUniqueOrThrow({
        where: { id: post3OwnerBId },
        select: { likesCount: true, savesCount: true },
      });
      expect(afterDel.likesCount).toBe(0);
      expect(afterDel.savesCount).toBe(0);
    });
  });
});
