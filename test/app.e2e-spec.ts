import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { MediaPurpose, Role, SalonType, Weekday } from '@prisma/client';
import { createHmac } from 'crypto';
import { generateTotpCode } from '../src/modules/auth/totp.util';

describe('Salon & Parlour API End-to-End Suite', () => {
  jest.setTimeout(30000);
  let app: INestApplication;
  let prisma: PrismaService;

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
  });

  afterAll(async () => {
    await app.close();
  });

  // ---------- 1. Health & Discovery ----------
  describe('1. Health & Discovery', () => {
    it('GET /api/v1/health should return 200 OK and database connected', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/health')
        .expect(200);

      expect(res.body.status).toBe('ok');
      expect(res.body.database).toBe('connected');
      expect(['connected', 'disconnected']).toContain(res.body.redis);
    });

    it('GET /api/v1/locations/cities should return list of active Pakistani cities', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/locations/cities?countryCode=PK')
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThanOrEqual(20);
      expect(res.body[0]).toHaveProperty('id');
      expect(res.body[0]).toHaveProperty('name');
      expect(res.body[0]).toHaveProperty('province');
    });
  });

  // Shared handles across test suites
  const suiteRunId = Date.now();
  const sharedCustomerEmail = `customer_${suiteRunId}@example.com`;
  const sharedOwnerEmail = `owner_${suiteRunId}@example.com`;
  let sharedOwnerToken = '';
  let sharedAdminToken = '';
  let sharedCustomerRefreshToken = '';

  // ---------- 2. Customer Lifecycle ----------
  describe('2. Customer Registration, Onboarding & Security', () => {
    const customerEmail = sharedCustomerEmail;
    let customerAccessToken: string;
    let customerRefreshToken: string;
    let cityId: string;

    it('POST /api/v1/auth/register should register a pending customer', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({
          fullName: 'Ayesha Khan',
          email: customerEmail,
          role: 'CUSTOMER',
          password: 'Password123',
          confirmPassword: 'Password123',
          acceptTerms: true,
        })
        .expect(201);

      expect(res.body.email).toBe(customerEmail);
    });

    it('POST /api/v1/auth/otp/verify should verify email and return tokens with COMPLETE_PROFILE', async () => {
      // Direct DB helper to simulate reading code from email
      const otpSecret = process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';
      
      // Update DB with a deterministic known code for testing
      const knownCode = '654321';
      const codeHash = createHmac('sha256', otpSecret)
        .update(`EMAIL_VERIFICATION:${customerEmail}:${knownCode}`)
        .digest('hex');

      await prisma.otpCode.updateMany({
        where: { email: customerEmail, purpose: 'EMAIL_VERIFICATION', consumedAt: null },
        data: { codeHash },
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/otp/verify')
        .send({ email: customerEmail, code: knownCode })
        .expect(200);

      expect(res.body).toHaveProperty('accessToken');
      expect(res.body).toHaveProperty('refreshToken');
      expect(res.body.nextStep).toBe('COMPLETE_PROFILE');
      expect(res.body.user.profileCompleted).toBe(false);

      customerAccessToken = res.body.accessToken;
      customerRefreshToken = res.body.refreshToken;
      sharedCustomerRefreshToken = res.body.refreshToken;
    });

    it('Guards should block incomplete profile customer from protected operations with ONBOARDING_INCOMPLETE', async () => {
      // Trying to access an endpoint that does NOT have @AllowIncompleteProfile()
      const res = await request(app.getHttpServer())
        .patch('/api/v1/users/profile')
        .set('Authorization', `Bearer ${customerAccessToken}`)
        .send({ fullName: 'Ayesha Khan Updated' })
        .expect(403);

      expect(res.body.code).toBe('ONBOARDING_INCOMPLETE');
    });

    it('PATCH /api/v1/auth/profile/complete should complete customer profile and set nextStep HOME', async () => {
      const cities = await prisma.city.findMany({ take: 1 });
      cityId = cities[0].id;

      const res = await request(app.getHttpServer())
        .patch('/api/v1/auth/profile/complete')
        .set('Authorization', `Bearer ${customerAccessToken}`)
        .send({
          dateOfBirth: '1998-05-20',
          phone: '0300 1234567',
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId,
        })
        .expect(200);

      expect(res.body).toHaveProperty('accessToken');
      expect(res.body.nextStep).toBe('HOME');
      expect(res.body.user.profileCompleted).toBe(true);

      customerAccessToken = res.body.accessToken;
    });

    it('PATCH /api/v1/users/profile should now allow editing profile for fully onboarded customer', async () => {
      const res = await request(app.getHttpServer())
        .patch('/api/v1/users/profile')
        .set('Authorization', `Bearer ${customerAccessToken}`)
        .send({
          fullName: 'Ayesha Tariq Khan',
          phone: '0300 7654321',
        })
        .expect(200);

      expect(res.body.user.fullName).toBe('Ayesha Tariq Khan');
      expect(res.body.user.phone).toBe('+923007654321');
    });

    it('POST /api/v1/auth/login should allow password login for customer', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({
          email: customerEmail,
          password: 'Password123',
          role: 'CUSTOMER',
        })
        .expect(200);

      expect(res.body.user.email).toBe(customerEmail);
      expect(res.body.nextStep).toBe('HOME');
    });

    it('Login with wrong password should fail with 401', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({
          email: customerEmail,
          password: 'WrongPassword!',
          role: 'CUSTOMER',
        })
        .expect(401);

      expect(res.body.code).toBe('UNAUTHORIZED');
    });

    it('Login with mismatched role should fail with 403 WRONG_APP', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({
          email: customerEmail,
          password: 'Password123',
          role: 'OWNER',
        })
        .expect(403);

      expect(res.body.code).toBe('WRONG_APP');
    });

    it('Regression: old accessToken (pc: false) works immediately after PATCH /auth/profile/complete even when Redis sess:<sid> cached onboarded=false', async () => {
      const regEmail = `customer_old_token_${suiteRunId}@example.com`;
      const regIp = '10.0.2.50';

      // 1. Register a new CUSTOMER
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', regIp)
        .send({
          fullName: 'Old Token Customer',
          email: regEmail,
          role: 'CUSTOMER',
          password: 'Password123',
          confirmPassword: 'Password123',
          acceptTerms: true,
        })
        .expect(201);

      // Verify Email OTP and capture oldAccessToken (pc: false)
      const otpSecret =
        process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';
      const knownCode = '456789';
      const codeHash = createHmac('sha256', otpSecret)
        .update(`EMAIL_VERIFICATION:${regEmail}:${knownCode}`)
        .digest('hex');

      await prisma.otpCode.updateMany({
        where: { email: regEmail, purpose: 'EMAIL_VERIFICATION', consumedAt: null },
        data: { codeHash },
      });

      const verifyRes = await request(app.getHttpServer())
        .post('/api/v1/auth/otp/verify')
        .set('X-Forwarded-For', regIp)
        .send({ email: regEmail, code: knownCode })
        .expect(200);

      const oldAccessToken: string = verifyRes.body.accessToken;
      expect(oldAccessToken).toBeDefined();
      const decodedPayload = JSON.parse(
        Buffer.from(oldAccessToken.split('.')[1], 'base64url').toString('utf8'),
      );
      expect(decodedPayload.pc).toBe(false);

      // 2. Call GET /api/v1/users/profile with oldAccessToken -> 403 ONBOARDING_INCOMPLETE
      //    (populates Redis sess:<sid> cache with onboarded: false)
      const blockedRes = await request(app.getHttpServer())
        .get('/api/v1/users/profile')
        .set('X-Forwarded-For', regIp)
        .set('Authorization', `Bearer ${oldAccessToken}`)
        .expect(403);

      expect(blockedRes.body.code).toBe('ONBOARDING_INCOMPLETE');

      // 3. Complete profile using oldAccessToken -> 200 (evicts stale Redis sess:<sid>)
      const cities = await prisma.city.findMany({ where: { isActive: true }, take: 1 });
      const activeCityId = cities[0].id;

      const completeRes = await request(app.getHttpServer())
        .patch('/api/v1/auth/profile/complete')
        .set('X-Forwarded-For', regIp)
        .set('Authorization', `Bearer ${oldAccessToken}`)
        .send({
          dateOfBirth: '1997-08-15',
          cityId: activeCityId,
          countryCode: 'PK',
          phone: '0300 2233445',
          gender: 'FEMALE',
        })
        .expect(200);

      expect(completeRes.body.user.profileCompleted).toBe(true);
      expect(completeRes.body.nextStep).toBe('HOME');

      // 4. IMMEDIATELY call GET & PATCH /api/v1/users/profile with the EXACT SAME oldAccessToken
      const getProfileRes = await request(app.getHttpServer())
        .get('/api/v1/users/profile')
        .set('X-Forwarded-For', regIp)
        .set('Authorization', `Bearer ${oldAccessToken}`)
        .expect(200);

      expect(getProfileRes.body.user.email).toBe(regEmail);
      expect(getProfileRes.body.user.profileCompleted).toBe(true);
      expect(getProfileRes.body.nextStep).toBe('HOME');

      const patchProfileRes = await request(app.getHttpServer())
        .patch('/api/v1/users/profile')
        .set('X-Forwarded-For', regIp)
        .set('Authorization', `Bearer ${oldAccessToken}`)
        .send({ fullName: 'Updated With Old Token' })
        .expect(200);

      expect(patchProfileRes.body.user.fullName).toBe('Updated With Old Token');
    });
  });

  // ---------- 3. Owner Onboarding & Admin Approvals ----------
  describe('3. Multi-Branch Owner Onboarding & Platform Admin Approvals', () => {
    const ownerEmail = sharedOwnerEmail;
    let ownerAccessToken: string;
    let ownerId: string;
    let branchId: string;
    let mockMediaId: string;
    let adminAccessToken: string;

    it('Register and verify Salon Owner', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({
          fullName: 'Sarah Tariq',
          email: ownerEmail,
          role: 'OWNER',
          password: 'OwnerPass123',
          confirmPassword: 'OwnerPass123',
          acceptTerms: true,
        })
        .expect(201);

      const otpSecret = process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';
      const knownCode = '112233';
      const codeHash = createHmac('sha256', otpSecret)
        .update(`EMAIL_VERIFICATION:${ownerEmail}:${knownCode}`)
        .digest('hex');

      await prisma.otpCode.updateMany({
        where: { email: ownerEmail, purpose: 'EMAIL_VERIFICATION', consumedAt: null },
        data: { codeHash },
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/otp/verify')
        .send({ email: ownerEmail, code: knownCode })
        .expect(200);

      expect(res.body.nextStep).toBe('OWNER_SETUP');
      ownerAccessToken = res.body.accessToken;
      sharedOwnerToken = res.body.accessToken;
      ownerId = res.body.user.id;
    });

    it('Owner can check initial onboarding state', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/owner/onboarding')
        .set('Authorization', `Bearer ${ownerAccessToken}`)
        .expect(200);

      expect(res.body.hasBrand).toBe(false);
      expect(res.body.currentStep).toBe(1);
    });

    it('Step 1: Save Brand details and first Branch location with image', async () => {
      const cities = await prisma.city.findMany({ take: 1 });
      const cityId = cities[0].id;

      // Seed a test media asset for owner
      const media = await prisma.mediaAsset.create({
        data: {
          ownerId,
          purpose: MediaPurpose.BRANCH_IMAGE,
          key: `branch_image/${ownerId}/mock-branch.webp`,
          width: 1600,
          height: 1200,
          sizeBytes: 150000,
        },
      });
      mockMediaId = media.id;

      const res = await request(app.getHttpServer())
        .post('/api/v1/owner/onboarding/step1')
        .set('Authorization', `Bearer ${ownerAccessToken}`)
        .send({
          brandName: 'Glow Studio',
          brandBio: 'High end hair styling and organic skin care',
          branchName: 'Main Branch',
          phone: '0300 4455667',
          addressLine: 'Plot 45, Commercial Avenue, DHA Phase 6',
          cityId,
          type: 'LADIES',
          imageIds: [mockMediaId],
        })
        .expect(201);

      expect(res.body).toHaveProperty('branchId');
      expect(res.body.timezone).toBe('Asia/Karachi');
      expect(res.body.nextStep).toBe('STEP_3_HOURS');
      branchId = res.body.branchId;
    });

    it('Step 3: Save branch operating hours (including 14:00-24:00 midnight closing and IANA timezone)', async () => {
      const res = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchId}/hours`)
        .set('Authorization', `Bearer ${ownerAccessToken}`)
        .send({
          timezone: 'Asia/Karachi',
          hours: [
            { day: 'MONDAY', opensAt: '14:00', closesAt: '24:00' },
            { day: 'TUESDAY', opensAt: '10:00', closesAt: '21:00' },
            { day: 'WEDNESDAY', opensAt: '10:00', closesAt: '21:00' },
            { day: 'THURSDAY', opensAt: '10:00', closesAt: '21:00' },
            { day: 'FRIDAY', opensAt: '15:00', closesAt: '22:00' },
            { day: 'SATURDAY', opensAt: '10:00', closesAt: '22:00' },
          ],
        })
        .expect(201);

      expect(res.body.canSubmit).toBe(true);
      expect(res.body.timezone).toBe('Asia/Karachi');
      expect(res.body.hours).toEqual(
        expect.arrayContaining([
          { day: 'MONDAY', opensAt: '14:00', closesAt: '24:00' },
          { day: 'FRIDAY', opensAt: '15:00', closesAt: '22:00' },
        ]),
      );
    });

    it('Submit Branch for Admin approval', async () => {
      const res = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchId}/submit`)
        .set('Authorization', `Bearer ${ownerAccessToken}`)
        .expect(201);

      expect(res.body.status).toBe('PENDING_APPROVAL');
    });

    it('Platform Admin can login and list pending branches', async () => {
      const adminLogin = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({
          email: process.env.ADMIN_EMAIL || 'admin@salon.local',
          password: process.env.ADMIN_PASSWORD || 'ChangeMe-Strong-Pass-123',
          role: 'ADMIN',
        })
        .expect(200);

      adminAccessToken = adminLogin.body.accessToken;
      sharedAdminToken = adminLogin.body.accessToken;

      const pendingRes = await request(app.getHttpServer())
        .get('/api/v1/admin/branches/pending')
        .set('Authorization', `Bearer ${adminAccessToken}`)
        .expect(200);

      expect(pendingRes.body.total).toBeGreaterThanOrEqual(1);
      const found = pendingRes.body.data.find((b: any) => b.id === branchId);
      expect(found).toBeDefined();
      expect(found.brandName).toBe('Glow Studio');
      expect(found.timezone).toBe('Asia/Karachi');
      expect(found.hours).toEqual(
        expect.arrayContaining([{ day: 'MONDAY', opensAt: '14:00', closesAt: '24:00' }]),
      );
    });

    it('Platform Admin approves branch', async () => {
      const res = await request(app.getHttpServer())
        .post(`/api/v1/admin/branches/${branchId}/approve`)
        .set('Authorization', `Bearer ${adminAccessToken}`)
        .expect(200);

      expect(res.body.branchId).toBe(branchId);
    });

    it('Owner gets branch details and verifies status is now APPROVED', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchId}`)
        .set('Authorization', `Bearer ${ownerAccessToken}`)
        .expect(200);

      expect(res.body.status).toBe('APPROVED');
      expect(res.body.displayName).toBe('Glow Studio – Main Branch');
      expect(res.body.timezone).toBe('Asia/Karachi');
      expect(res.body.hours).toEqual(
        expect.arrayContaining([{ day: 'MONDAY', opensAt: '14:00', closesAt: '24:00' }]),
      );
    });
  });

  // ---------- 4. RBAC & Access Control ----------
  describe('4. RBAC & Security Isolation', () => {
    let customerToken: string;

    beforeAll(async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.0.10')
        .send({
          email: sharedCustomerEmail,
          password: 'Password123',
          role: 'CUSTOMER',
        })
        .expect(200);
      customerToken = res.body.accessToken;
    });

    it('Customer cannot access Admin endpoints (403 Forbidden)', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/admin/branches/pending')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(403);
    });

    it('Customer cannot access Owner endpoints (403 Forbidden)', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/owner/onboarding')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(403);
    });

    it('Customer cannot access Admin 2FA setup endpoint (403 Forbidden)', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/auth/2fa/setup')
        .set('Authorization', `Bearer ${customerToken}`)
        .expect(403);
    });
  });

  // ---------- 5. Auth Security Hardening ----------
  describe('5. Auth Security Hardening (Rotation, Reuse, Revocation, Passwords, 2FA, Delete)', () => {
    let rotatedAccessToken: string;

    it('POST /api/v1/auth/refresh rotates refresh token cleanly', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('X-Forwarded-For', '10.0.0.20')
        .send({ refreshToken: sharedCustomerRefreshToken })
        .expect(200);

      expect(res.body).toHaveProperty('accessToken');
      expect(res.body).toHaveProperty('refreshToken');
      expect(res.body.refreshToken).not.toBe(sharedCustomerRefreshToken);
      rotatedAccessToken = res.body.accessToken;
    });

    it('Reusing an old refresh token fails with 401 and immediately revokes all sessions', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('X-Forwarded-For', '10.0.0.20')
        .send({ refreshToken: sharedCustomerRefreshToken })
        .expect(401);

      // Even the newly rotated access token must immediately fail with 401
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${rotatedAccessToken}`)
        .expect(401);
    });

    it('Web refresh without trusted Origin fails CSRF check with 403', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('X-Forwarded-For', '10.0.0.21')
        .set('x-client-type', 'web')
        .set('Origin', 'https://evil.example.com')
        .expect(403);
    });

    it('POST /api/v1/auth/logout immediately invalidates the access token', async () => {
      const loginRes = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.0.22')
        .send({ email: sharedCustomerEmail, password: 'Password123', role: 'CUSTOMER' })
        .expect(200);

      const token = loginRes.body.accessToken;
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      await request(app.getHttpServer())
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(401);
    });

    it('POST /api/v1/auth/password/change validates current password and revokes other devices', async () => {
      const s1 = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.0.23')
        .send({ email: sharedCustomerEmail, password: 'Password123', role: 'CUSTOMER' })
        .expect(200);

      const s2 = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.0.24')
        .send({ email: sharedCustomerEmail, password: 'Password123', role: 'CUSTOMER' })
        .expect(200);

      // Wrong current password rejected
      const badRes = await request(app.getHttpServer())
        .post('/api/v1/auth/password/change')
        .set('X-Forwarded-For', '10.0.0.23')
        .set('Authorization', `Bearer ${s1.body.accessToken}`)
        .send({
          currentPassword: 'WrongPassword1',
          newPassword: 'NewPassword456',
          confirmPassword: 'NewPassword456',
        })
        .expect(400);
      expect(badRes.body.code).toBe('WRONG_PASSWORD');

      // Valid password change
      await request(app.getHttpServer())
        .post('/api/v1/auth/password/change')
        .set('X-Forwarded-For', '10.0.0.23')
        .set('Authorization', `Bearer ${s1.body.accessToken}`)
        .send({
          currentPassword: 'Password123',
          newPassword: 'NewPassword456',
          confirmPassword: 'NewPassword456',
        })
        .expect(200);

      // Current session stays active; other device is revoked immediately
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${s1.body.accessToken}`)
        .expect(200);

      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${s2.body.accessToken}`)
        .expect(401);
    });

    it('POST /api/v1/auth/password/forgot & reset updates password and revokes all sessions', async () => {
      const preResetLogin = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.0.25')
        .send({ email: sharedCustomerEmail, password: 'NewPassword456', role: 'CUSTOMER' })
        .expect(200);

      await request(app.getHttpServer())
        .post('/api/v1/auth/password/forgot')
        .set('X-Forwarded-For', '10.0.0.25')
        .send({ email: sharedCustomerEmail })
        .expect(200);

      const otpSecret = process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';
      const resetCode = '987654';
      const codeHash = createHmac('sha256', otpSecret)
        .update(`PASSWORD_RESET:${sharedCustomerEmail}:${resetCode}`)
        .digest('hex');

      await prisma.otpCode.updateMany({
        where: { email: sharedCustomerEmail, purpose: 'PASSWORD_RESET', consumedAt: null },
        data: { codeHash },
      });

      await request(app.getHttpServer())
        .post('/api/v1/auth/password/reset')
        .set('X-Forwarded-For', '10.0.0.25')
        .send({
          email: sharedCustomerEmail,
          code: resetCode,
          password: 'ResetPassword789',
          confirmPassword: 'ResetPassword789',
        })
        .expect(200);

      // Existing session revoked
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${preResetLogin.body.accessToken}`)
        .expect(401);

      // New password works
      await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.0.26')
        .send({ email: sharedCustomerEmail, password: 'ResetPassword789', role: 'CUSTOMER' })
        .expect(200);
    });

    it('Account lockout triggers 429 after 5 consecutive failed logins', async () => {
      for (let i = 0; i < 5; i++) {
        await request(app.getHttpServer())
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', `10.0.1.${i + 1}`)
          .send({ email: sharedCustomerEmail, password: 'BadPassword999', role: 'CUSTOMER' })
          .expect(401);
      }

      // 6th attempt even with right password must be locked (429)
      await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.1.99')
        .send({ email: sharedCustomerEmail, password: 'ResetPassword789', role: 'CUSTOMER' })
        .expect(429);
    });

    it('Admin 2FA full lifecycle: setup -> enable -> challenge login -> verify -> disable', async () => {
      const adminEmail = process.env.ADMIN_EMAIL || 'admin@salon.local';
      const adminPassword = process.env.ADMIN_PASSWORD || 'ChangeMe-Strong-Pass-123';

      // Ensure clean starting state for Admin 2FA
      const setupRes = await request(app.getHttpServer())
        .post('/api/v1/auth/2fa/setup')
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .expect(200);

      expect(setupRes.body).toHaveProperty('secret');
      expect(setupRes.body.otpauthUrl).toContain('otpauth://totp/');
      const secret: string = setupRes.body.secret;

      // Enable 2FA with valid TOTP code
      await request(app.getHttpServer())
        .post('/api/v1/auth/2fa/enable')
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .send({ code: generateTotpCode(secret) })
        .expect(200);

      // Next Admin login returns 2FA challenge instead of tokens
      const challengeRes = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.2.1')
        .send({ email: adminEmail, password: adminPassword, role: 'ADMIN' })
        .expect(200);

      expect(challengeRes.body.requiresTwoFactor).toBe(true);
      expect(challengeRes.body).toHaveProperty('challengeToken');
      expect(challengeRes.body.accessToken).toBeUndefined();

      // Wrong TOTP code rejected
      const badVerify = await request(app.getHttpServer())
        .post('/api/v1/auth/2fa/verify')
        .set('X-Forwarded-For', '10.0.2.1')
        .send({ challengeToken: challengeRes.body.challengeToken, code: '000000' })
        .expect(401);
      expect(badVerify.body.code).toBe('INVALID_2FA_CODE');

      // Valid TOTP code completes login and issues full session
      const okVerify = await request(app.getHttpServer())
        .post('/api/v1/auth/2fa/verify')
        .set('X-Forwarded-For', '10.0.2.2')
        .send({ challengeToken: challengeRes.body.challengeToken, code: generateTotpCode(secret) })
        .expect(200);

      expect(okVerify.body).toHaveProperty('accessToken');
      expect(okVerify.body).toHaveProperty('refreshToken');
      expect(okVerify.body.user.twoFactorEnabled).toBe(true);

      // Replaying an already-consumed challengeToken must fail with 401
      await request(app.getHttpServer())
        .post('/api/v1/auth/2fa/verify')
        .set('X-Forwarded-For', '10.0.2.3')
        .send({ challengeToken: challengeRes.body.challengeToken, code: generateTotpCode(secret) })
        .expect(401);

      // Disable 2FA so seeded admin remains usable for repeat test runs
      await request(app.getHttpServer())
        .post('/api/v1/auth/2fa/disable')
        .set('Authorization', `Bearer ${okVerify.body.accessToken}`)
        .send({ password: adminPassword, code: generateTotpCode(secret) })
        .expect(200);
    });

    it('DELETE /api/v1/users/me blocks Admin, enforces password, and cleanly deletes Owner + Brand', async () => {
      // Admin cannot self-delete
      const adminDel = await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .send({ password: process.env.ADMIN_PASSWORD || 'ChangeMe-Strong-Pass-123' })
        .expect(403);
      expect(adminDel.body.code).toBe('ADMIN_DELETE_FORBIDDEN');

      // Owner without password rejected
      const missingPass = await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', `Bearer ${sharedOwnerToken}`)
        .send({})
        .expect(400);
      expect(missingPass.body.code).toBe('PASSWORD_REQUIRED');

      // Owner with wrong password rejected
      const wrongPass = await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', `Bearer ${sharedOwnerToken}`)
        .send({ password: 'WrongOwnerPass1' })
        .expect(400);
      expect(wrongPass.body.code).toBe('WRONG_PASSWORD');

      // Owner with valid password cleanly deletes account + Brand + Branch + Media without FK crash
      await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', `Bearer ${sharedOwnerToken}`)
        .send({ password: 'OwnerPass123' })
        .expect(200);

      // Deleted owner's access token is immediately rejected
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${sharedOwnerToken}`)
        .expect(401);
    });
  });

  // ---------- 6. Validation & Security Hardening ----------
  describe('6. Validation, Injection Protection & Security Hardening', () => {
    const otpSecret =
      process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

    const setDeterministicOtp = async (
      email: string,
      purpose: 'EMAIL_VERIFICATION' | 'PASSWORD_RESET',
      code: string,
    ) => {
      const codeHash = createHmac('sha256', otpSecret)
        .update(`${purpose}:${email}:${code}`)
        .digest('hex');
      await prisma.otpCode.updateMany({
        where: { email, purpose, consumedAt: null },
        data: { codeHash },
      });
    };

    const secCustomerEmail = `sec_customer_${suiteRunId}@example.com`;
    let secCustomerToken = '';
    let validCityId = '';

    beforeAll(async () => {
      const cities = await prisma.city.findMany({ where: { isActive: true }, take: 1 });
      validCityId = cities[0].id;
    });

    it('Security headers (helmet) are present and error envelope leaks no stack trace', async () => {
      const okRes = await request(app.getHttpServer())
        .get('/api/v1/health')
        .set('X-Forwarded-For', '10.0.6.1')
        .expect(200);

      expect(okRes.headers['x-content-type-options']).toBe('nosniff');
      expect(okRes.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(okRes.headers['x-powered-by']).toBeUndefined();

      const errRes = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('X-Forwarded-For', '10.0.6.1')
        .expect(401);

      expect(errRes.body).toMatchObject({
        statusCode: 401,
        code: 'UNAUTHORIZED',
        path: '/api/v1/auth/me',
      });
      expect(errRes.body).toHaveProperty('timestamp');
      expect(errRes.body.stack).toBeUndefined();
    });

    it('Unknown / non-whitelisted extra fields are rejected with 400 VALIDATION_ERROR', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '10.0.6.2')
        .send({
          fullName: 'Hacker Test',
          email: `mass_${suiteRunId}@example.com`,
          role: 'CUSTOMER',
          password: 'Password123',
          confirmPassword: 'Password123',
          acceptTerms: true,
          isAdmin: true,
          twoFactorEnabled: false,
        })
        .expect(400);

      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.body.errors)).toContain('should not exist');
    });

    it('Registration rejects weak password, mismatched confirmPassword, acceptTerms=false, and ADMIN role (400)', async () => {
      // Weak password (no digit)
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '10.0.6.3')
        .send({
          fullName: 'Weak Pass',
          email: `weak_${suiteRunId}@example.com`,
          role: 'CUSTOMER',
          password: 'OnlyLetters',
          confirmPassword: 'OnlyLetters',
          acceptTerms: true,
        })
        .expect(400);

      // Mismatched confirmPassword
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '10.0.6.3')
        .send({
          fullName: 'Mismatch Pass',
          email: `mismatch_${suiteRunId}@example.com`,
          role: 'CUSTOMER',
          password: 'Password123',
          confirmPassword: 'Password456',
          acceptTerms: true,
        })
        .expect(400);

      // acceptTerms: false
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '10.0.6.3')
        .send({
          fullName: 'No Terms',
          email: `noterms_${suiteRunId}@example.com`,
          role: 'CUSTOMER',
          password: 'Password123',
          confirmPassword: 'Password123',
          acceptTerms: false,
        })
        .expect(400);

      // Self-registering as ADMIN blocked
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '10.0.6.3')
        .send({
          fullName: 'Fake Admin',
          email: `fakeadmin_${suiteRunId}@example.com`,
          role: 'ADMIN',
          password: 'Password123',
          confirmPassword: 'Password123',
          acceptTerms: true,
        })
        .expect(400);
    });

    it('Duplicate email registration is rejected with 409 Conflict', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '10.0.6.4')
        .send({
          fullName: 'Duplicate Customer',
          email: sharedCustomerEmail,
          role: 'CUSTOMER',
          password: 'Password123',
          confirmPassword: 'Password123',
          acceptTerms: true,
        })
        .expect(409);

      expect(res.body.code).toBe('CONFLICT');
    });

    it('OTP brute-force protection blocks after 5 wrong attempts (401) and resend hides cooldown (uniform 200)', async () => {
      const otpEmail = `otp_brute_${suiteRunId}@example.com`;
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '10.0.6.5')
        .send({
          fullName: 'Otp Test User',
          email: otpEmail,
          role: 'CUSTOMER',
          password: 'Password123',
          confirmPassword: 'Password123',
          acceptTerms: true,
        })
        .expect(201);

      // Immediate resend within 60s cooldown returns uniform 200 (anti-enumeration)
      const resendPending = await request(app.getHttpServer())
        .post('/api/v1/auth/otp/resend')
        .set('X-Forwarded-For', '10.0.6.6')
        .send({ email: otpEmail })
        .expect(200);

      const resendUnknown = await request(app.getHttpServer())
        .post('/api/v1/auth/otp/resend')
        .set('X-Forwarded-For', '10.0.6.7')
        .send({ email: `nonexistent_${suiteRunId}@example.com` })
        .expect(200);

      expect(resendPending.body.message).toBe(resendUnknown.body.message);

      await setDeterministicOtp(otpEmail, 'EMAIL_VERIFICATION', '246810');

      // 5 wrong OTP attempts
      for (let i = 0; i < 5; i++) {
        await request(app.getHttpServer())
          .post('/api/v1/auth/otp/verify')
          .set('X-Forwarded-For', `10.0.6.${10 + i}`)
          .send({ email: otpEmail, code: '000000' })
          .expect(401);
      }

      // 6th attempt even with the CORRECT code must now fail (401)
      await request(app.getHttpServer())
        .post('/api/v1/auth/otp/verify')
        .set('X-Forwarded-For', '10.0.6.20')
        .send({ email: otpEmail, code: '246810' })
        .expect(401);
    });

    it('Profile completion rejects underage (<13), invalid calendar DOB, invalid phone, and invalid city (400)', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', '10.0.6.30')
        .send({
          fullName: 'Validation User',
          email: secCustomerEmail,
          role: 'CUSTOMER',
          password: 'Password123',
          confirmPassword: 'Password123',
          acceptTerms: true,
        })
        .expect(201);

      await setDeterministicOtp(secCustomerEmail, 'EMAIL_VERIFICATION', '334455');
      const verifyRes = await request(app.getHttpServer())
        .post('/api/v1/auth/otp/verify')
        .set('X-Forwarded-For', '10.0.6.30')
        .send({ email: secCustomerEmail, code: '334455' })
        .expect(200);

      secCustomerToken = verifyRes.body.accessToken;

      // Underage customer (e.g. born 5 years ago)
      const underageYear = new Date().getUTCFullYear() - 5;
      await request(app.getHttpServer())
        .patch('/api/v1/auth/profile/complete')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({
          dateOfBirth: `${underageYear}-06-15`,
          phone: '0300 1234567',
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId: validCityId,
        })
        .expect(400);

      // Invalid calendar date (Feb 31)
      await request(app.getHttpServer())
        .patch('/api/v1/auth/profile/complete')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({
          dateOfBirth: '1999-02-31',
          phone: '0300 1234567',
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId: validCityId,
        })
        .expect(400);

      // Invalid Pakistani phone number
      await request(app.getHttpServer())
        .patch('/api/v1/auth/profile/complete')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({
          dateOfBirth: '1999-05-20',
          phone: '12345',
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId: validCityId,
        })
        .expect(400);

      // Malformed city UUID
      await request(app.getHttpServer())
        .patch('/api/v1/auth/profile/complete')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({
          dateOfBirth: '1999-05-20',
          phone: '0300 1234567',
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId: 'not-a-uuid',
        })
        .expect(400);

      // Non-existent valid city UUID returns 400 CITY_NOT_FOUND
      const missingCityRes = await request(app.getHttpServer())
        .patch('/api/v1/auth/profile/complete')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({
          dateOfBirth: '1999-05-20',
          phone: '0300 1234567',
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId: '00000000-0000-4000-8000-000000000000',
        })
        .expect(400);
      expect(missingCityRes.body.code).toBe('CITY_NOT_FOUND');

      // Valid completion succeeds
      const completeRes = await request(app.getHttpServer())
        .patch('/api/v1/auth/profile/complete')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({
          dateOfBirth: '1999-05-20',
          phone: '0300 1234567',
          gender: 'FEMALE',
          countryCode: 'PK',
          cityId: validCityId,
        })
        .expect(200);

      secCustomerToken = completeRes.body.accessToken;

      // GET /api/v1/users/profile now works
      const profileRes = await request(app.getHttpServer())
        .get('/api/v1/users/profile')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .expect(200);
      expect(profileRes.body.user.email).toBe(secCustomerEmail);
      expect(profileRes.body.nextStep).toBe('HOME');
    });

    it('PATCH /api/v1/users/profile rejects invalid avatarId (number / malformed UUID) with 400 VALIDATION_ERROR (not 500)', async () => {
      const numRes = await request(app.getHttpServer())
        .patch('/api/v1/users/profile')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({ avatarId: 12345 })
        .expect(400);
      expect(numRes.body.code).toBe('VALIDATION_ERROR');

      const strRes = await request(app.getHttpServer())
        .patch('/api/v1/users/profile')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({ avatarId: 'not-a-uuid' })
        .expect(400);
      expect(strRes.body.code).toBe('VALIDATION_ERROR');

      // Explicit null remains valid to clear avatar
      await request(app.getHttpServer())
        .patch('/api/v1/users/profile')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({ avatarId: null })
        .expect(200);
    });

    it('Malformed / tampered JWTs are rejected with 401', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', 'Bearer not.a.valid.jwt')
        .expect(401);

      const parts = secCustomerToken.split('.');
      const tampered = `${parts[0]}.${parts[1]}.tamperedSignature123456`;
      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${tampered}`)
        .expect(401);
    });

    it('POST /api/v1/auth/password/set returns 409 PASSWORD_ALREADY_SET when password exists', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/password/set')
        .set('X-Forwarded-For', '10.0.6.35')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .send({ password: 'NewPassword123', confirmPassword: 'NewPassword123' })
        .expect(409);

      expect(res.body.code).toBe('PASSWORD_ALREADY_SET');
    });

    it('POST /api/v1/media/images rejects missing file (400) and blocks Customer from BRANCH_IMAGE (403)', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/media/images')
        .set('X-Forwarded-For', '10.0.6.36')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .field('purpose', 'AVATAR')
        .expect(400);

      // 1x1 PNG buffer for role check
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      );
      await request(app.getHttpServer())
        .post('/api/v1/media/images')
        .set('X-Forwarded-For', '10.0.6.37')
        .set('Authorization', `Bearer ${secCustomerToken}`)
        .field('purpose', 'BRANCH_IMAGE')
        .attach('file', tinyPng, 'salon.png')
        .expect(403);
    });

    it('POST /api/v1/auth/logout-all invalidates ALL active sessions simultaneously', async () => {
      const s1 = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.6.40')
        .send({ email: secCustomerEmail, password: 'Password123', role: 'CUSTOMER' })
        .expect(200);

      const s2 = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', '10.0.6.41')
        .send({ email: secCustomerEmail, password: 'Password123', role: 'CUSTOMER' })
        .expect(200);

      await request(app.getHttpServer())
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${s1.body.accessToken}`)
        .expect(200);

      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${s1.body.accessToken}`)
        .expect(401);

      await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${s2.body.accessToken}`)
        .expect(401);
    });

    it('POST /api/v1/auth/social/google & apple return 400 on missing idToken, 401 when configured with fake token, or 503 when unconfigured', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', '10.0.6.50')
        .send({ role: 'CUSTOMER' })
        .expect(400);

      await request(app.getHttpServer())
        .post('/api/v1/auth/social/apple')
        .set('X-Forwarded-For', '10.0.6.50')
        .send({ role: 'CUSTOMER' })
        .expect(400);

      const googleConfigured = Boolean(
        process.env.GOOGLE_CLIENT_IDS &&
          process.env.GOOGLE_CLIENT_IDS.split(',').some((s) => s.trim().length > 0),
      );
      const gRes = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', '10.0.6.51')
        .send({ idToken: 'fake-google-token', role: 'CUSTOMER', acceptTerms: true })
        .expect(googleConfigured ? 401 : 503);
      expect(gRes.body.code).toBe(googleConfigured ? 'UNAUTHORIZED' : 'SERVICE_UNAVAILABLE');

      const appleConfigured = Boolean(
        process.env.APPLE_CLIENT_IDS &&
          process.env.APPLE_CLIENT_IDS.split(',').some((s) => s.trim().length > 0),
      );
      const aRes = await request(app.getHttpServer())
        .post('/api/v1/auth/social/apple')
        .set('X-Forwarded-For', '10.0.6.52')
        .send({ idToken: 'fake-apple-token', role: 'CUSTOMER', acceptTerms: true })
        .expect(appleConfigured ? 401 : 503);
      expect(aRes.body.code).toBe(appleConfigured ? 'UNAUTHORIZED' : 'SERVICE_UNAVAILABLE');
    });

    it('Invalid UUID path params return 400 Bad Request (NOT 500) on Admin routes', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/admin/branches/not-a-uuid/approve')
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .expect(400);

      await request(app.getHttpServer())
        .post('/api/v1/admin/branches/not-a-uuid/reject')
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .send({ reason: 'Photos are blurry and address missing' })
        .expect(400);

      await request(app.getHttpServer())
        .patch('/api/v1/admin/brands/not-a-uuid/trust')
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .send({ isTrusted: true })
        .expect(400);
    });
  });

  // ---------- 7. Owner Multi-Branch, Cross-Owner IDOR Isolation & Admin Trust ----------
  describe('7. Owner Multi-Branch, Cross-Owner IDOR Isolation, Rejection & Trusted Brand', () => {
    const otpSecret =
      process.env.OTP_SECRET || 'salon_super_secure_otp_secret_key_2026_hash_minimum_32';

    const ownerAEmail = `ownera_${suiteRunId}@example.com`;
    const ownerBEmail = `ownerb_${suiteRunId}@example.com`;
    let ownerAToken = '';
    let ownerAId = '';
    let ownerBToken = '';
    let ownerBId = '';
    let brandAId = '';
    let branchA1Id = '';
    let branchA2Id = '';
    let branchA3Id = '';
    let cityId = '';

    const registerAndVerifyOwner = async (email: string, name: string, ip: string) => {
      await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', ip)
        .send({
          fullName: name,
          email,
          role: 'OWNER',
          password: 'OwnerPass123',
          confirmPassword: 'OwnerPass123',
          acceptTerms: true,
        })
        .expect(201);

      const code = '778899';
      const codeHash = createHmac('sha256', otpSecret)
        .update(`EMAIL_VERIFICATION:${email}:${code}`)
        .digest('hex');

      await prisma.otpCode.updateMany({
        where: { email, purpose: 'EMAIL_VERIFICATION', consumedAt: null },
        data: { codeHash },
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/otp/verify')
        .set('X-Forwarded-For', ip)
        .send({ email, code })
        .expect(200);

      return { token: res.body.accessToken as string, userId: res.body.user.id as string };
    };

    const seedBranchMedia = async (ownerId: string, suffix: string) => {
      const m = await prisma.mediaAsset.create({
        data: {
          ownerId,
          purpose: MediaPurpose.BRANCH_IMAGE,
          key: `branch_image/${ownerId}/qa-${suffix}-${suiteRunId}.webp`,
          width: 1600,
          height: 1200,
          sizeBytes: 120000,
        },
      });
      return m.id;
    };

    beforeAll(async () => {
      const cities = await prisma.city.findMany({ where: { isActive: true }, take: 1 });
      cityId = cities[0].id;

      const a = await registerAndVerifyOwner(ownerAEmail, 'Owner Alpha', '10.0.7.1');
      ownerAToken = a.token;
      ownerAId = a.userId;

      const b = await registerAndVerifyOwner(ownerBEmail, 'Owner Beta', '10.0.7.2');
      ownerBToken = b.token;
      ownerBId = b.userId;

      const mediaA1 = await seedBranchMedia(ownerAId, 'a1');
      const step1Res = await request(app.getHttpServer())
        .post('/api/v1/owner/onboarding/step1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          brandName: 'Alpha Beauty Lounge',
          brandBio: 'Luxury hair and bridal salon',
          branchName: 'Clifton Branch',
          phone: '0300 1122334',
          addressLine: 'Plot 10, Block 4, Clifton, Karachi',
          cityId,
          type: 'LADIES',
          imageIds: [mediaA1],
        })
        .expect(201);

      brandAId = step1Res.body.brandId;
      branchA1Id = step1Res.body.branchId;
    }, 30000);

    it('Invalid UUID path params return 400 Bad Request (NOT 500) on Owner routes', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/owner/branches/not-a-uuid')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(400);

      await request(app.getHttpServer())
        .post('/api/v1/owner/branches/not-a-uuid/hours')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ hours: [{ day: 'MONDAY', opensAt: '10:00', closesAt: '20:00' }] })
        .expect(400);

      await request(app.getHttpServer())
        .post('/api/v1/owner/branches/not-a-uuid/submit')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(400);
    });

    it('Cross-Owner IDOR Isolation: Owner B cannot view, edit hours, or submit Owner A branch (403)', async () => {
      await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA1Id}`)
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/hours`)
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ hours: [{ day: 'MONDAY', opensAt: '10:00', closesAt: '20:00' }] })
        .expect(403);

      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/submit`)
        .set('Authorization', `Bearer ${ownerBToken}`)
        .expect(403);
    });

    it('Invalid operating hours & timezone (closesAt <= opensAt, bad HH:mm, invalid IANA tz, duplicates) rejected with 400', async () => {
      // closesAt < opensAt
      const reversedRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/hours`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ hours: [{ day: 'MONDAY', opensAt: '20:00', closesAt: '10:00' }] })
        .expect(400);
      expect(reversedRes.body.code).toBe('INVALID_OPERATING_HOURS');

      // closesAt === opensAt
      const equalRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/hours`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ hours: [{ day: 'MONDAY', opensAt: '10:00', closesAt: '10:00' }] })
        .expect(400);
      expect(equalRes.body.code).toBe('INVALID_OPERATING_HOURS');

      // Empty hours array
      const emptyRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/hours`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ hours: [] })
        .expect(400);
      expect(emptyRes.body.code).toBe('VALIDATION_ERROR');

      // Invalid time formats ("25:00", "14", "24:30", and "24:00" as opensAt) -> 400 VALIDATION_ERROR
      for (const badPayload of [
        { day: 'MONDAY', opensAt: '10:00', closesAt: '25:00' },
        { day: 'MONDAY', opensAt: '14', closesAt: '22:00' },
        { day: 'MONDAY', opensAt: '14:00', closesAt: '24:30' },
        { day: 'MONDAY', opensAt: '24:00', closesAt: '24:00' },
      ]) {
        const badTimeRes = await request(app.getHttpServer())
          .post(`/api/v1/owner/branches/${branchA1Id}/hours`)
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({ hours: [badPayload] })
          .expect(400);
        expect(badTimeRes.body.code).toBe('VALIDATION_ERROR');
      }

      // Invalid IANA timezone ("Mars/Phobos") -> 400 INVALID_TIMEZONE
      const badTzRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/hours`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          timezone: 'Mars/Phobos',
          hours: [{ day: 'MONDAY', opensAt: '14:00', closesAt: '24:00' }],
        })
        .expect(400);
      expect(badTzRes.body.code).toBe('INVALID_TIMEZONE');

      // Duplicate weekday rejected with 400 DUPLICATE_WEEKDAY
      const dupDayRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/hours`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          hours: [
            { day: 'MONDAY', opensAt: '10:00', closesAt: '16:00' },
            { day: 'MONDAY', opensAt: '17:00', closesAt: '22:00' },
          ],
        })
        .expect(400);
      expect(dupDayRes.body.code).toBe('DUPLICATE_WEEKDAY');

      // > 7 entries rejected with 400 VALIDATION_ERROR
      const tooManyDaysRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/hours`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          hours: [
            { day: 'MONDAY', opensAt: '10:00', closesAt: '20:00' },
            { day: 'TUESDAY', opensAt: '10:00', closesAt: '20:00' },
            { day: 'WEDNESDAY', opensAt: '10:00', closesAt: '20:00' },
            { day: 'THURSDAY', opensAt: '10:00', closesAt: '20:00' },
            { day: 'FRIDAY', opensAt: '10:00', closesAt: '20:00' },
            { day: 'SATURDAY', opensAt: '10:00', closesAt: '20:00' },
            { day: 'SUNDAY', opensAt: '10:00', closesAt: '20:00' },
            { day: 'MONDAY', opensAt: '10:00', closesAt: '20:00' },
          ],
        })
        .expect(400);
      expect(tooManyDaysRes.body.code).toBe('VALIDATION_ERROR');
    });

    it('Duplicate imageIds, invalid timezone, and unknown cityId on POST /owner/branches return clean 400 codes', async () => {
      const dupMedia = await seedBranchMedia(ownerAId, 'dup-img');
      const dupImgRes = await request(app.getHttpServer())
        .post('/api/v1/owner/branches')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Duplicate Img Branch',
          phone: '0300 1239876',
          addressLine: 'Plot 99, Test Street, Karachi',
          cityId,
          type: 'UNISEX',
          imageIds: [dupMedia, dupMedia],
        })
        .expect(400);
      expect(dupImgRes.body.code).toBe('VALIDATION_ERROR');

      const badTzBranchRes = await request(app.getHttpServer())
        .post('/api/v1/owner/branches')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Invalid Tz Branch',
          phone: '0300 1239876',
          addressLine: 'Plot 99, Test Street, Karachi',
          cityId,
          type: 'UNISEX',
          timezone: 'Mars/Phobos',
          imageIds: [dupMedia],
        })
        .expect(400);
      expect(badTzBranchRes.body.code).toBe('INVALID_TIMEZONE');

      const missingCityBranchRes = await request(app.getHttpServer())
        .post('/api/v1/owner/branches')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Ghost City Branch',
          phone: '0300 1239876',
          addressLine: 'Plot 99, Test Street, Karachi',
          cityId: '00000000-0000-4000-8000-000000000000',
          type: 'UNISEX',
          imageIds: [dupMedia],
        })
        .expect(400);
      expect(missingCityBranchRes.body.code).toBe('CITY_NOT_FOUND');
    });

    it('Admin cannot approve or reject a DRAFT branch (400)', async () => {
      await request(app.getHttpServer())
        .post(`/api/v1/admin/branches/${branchA1Id}/approve`)
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .expect(400);

      await request(app.getHttpServer())
        .post(`/api/v1/admin/branches/${branchA1Id}/reject`)
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .send({ reason: 'Cannot reject a draft branch before submission' })
        .expect(400);
    });

    it('Owner A creates an additional branch with global IANA timezone (Europe/London) and lists all branches', async () => {
      const mediaA2 = await seedBranchMedia(ownerAId, 'a2');
      const createRes = await request(app.getHttpServer())
        .post('/api/v1/owner/branches')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'Gulshan Branch',
          phone: '0300 5566778',
          addressLine: 'Shop 8, Block 13-D, Gulshan-e-Iqbal',
          cityId,
          type: 'UNISEX',
          timezone: 'Europe/London',
          imageIds: [mediaA2],
        })
        .expect(201);

      expect(createRes.body).toHaveProperty('branchId');
      expect(createRes.body.timezone).toBe('Europe/London');
      branchA2Id = createRes.body.branchId;

      const listRes = await request(app.getHttpServer())
        .get('/api/v1/owner/branches')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(Array.isArray(listRes.body)).toBe(true);
      expect(listRes.body.length).toBe(2);
      const ids = listRes.body.map((b: any) => b.id);
      expect(ids).toContain(branchA1Id);
      expect(ids).toContain(branchA2Id);
    });

    it('Admin sees global timezone + 14:00-24:00 hours on pending Branch A2 and rejects with reason', async () => {
      const hoursRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA2Id}/hours`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          timezone: 'Europe/London',
          hours: [{ day: 'MONDAY', opensAt: '14:00', closesAt: '24:00' }],
        })
        .expect(201);

      expect(hoursRes.body.timezone).toBe('Europe/London');
      expect(hoursRes.body.hours).toEqual([{ day: 'MONDAY', opensAt: '14:00', closesAt: '24:00' }]);

      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA2Id}/submit`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(201);

      // Verify Admin pending queue returns global timezone + formatted HH:mm hours
      const pendingRes = await request(app.getHttpServer())
        .get('/api/v1/admin/branches/pending')
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .expect(200);
      const pendingA2 = pendingRes.body.data.find((b: any) => b.id === branchA2Id);
      expect(pendingA2).toBeDefined();
      expect(pendingA2.timezone).toBe('Europe/London');
      expect(pendingA2.hours).toEqual([{ day: 'MONDAY', opensAt: '14:00', closesAt: '24:00' }]);

      const reason = 'Exterior storefront photo is blurry; please re-upload.';
      await request(app.getHttpServer())
        .post(`/api/v1/admin/branches/${branchA2Id}/reject`)
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .send({ reason })
        .expect(200);

      const branchRes = await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${branchA2Id}`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(200);

      expect(branchRes.body.status).toBe('REJECTED');
      expect(branchRes.body.rejectionReason).toBe(reason);
      expect(branchRes.body.timezone).toBe('Europe/London');
      expect(branchRes.body.hours).toEqual([{ day: 'MONDAY', opensAt: '14:00', closesAt: '24:00' }]);
      expect(branchRes.body.history.length).toBeGreaterThanOrEqual(2);
    });

    it('Admin marks Brand A trusted (branchLimit=30) -> newly submitted Branch A3 auto-approves', async () => {
      const trustRes = await request(app.getHttpServer())
        .patch(`/api/v1/admin/brands/${brandAId}/trust`)
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .send({ isTrusted: true, branchLimit: 30 })
        .expect(200);

      expect(trustRes.body.isTrusted).toBe(true);
      expect(trustRes.body.branchLimit).toBe(30);

      const mediaA3 = await seedBranchMedia(ownerAId, 'a3');
      const createRes = await request(app.getHttpServer())
        .post('/api/v1/owner/branches')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          name: 'DHA Phase 8 Branch',
          phone: '0300 9988776',
          addressLine: 'Plot 22, Lane 5, DHA Phase 8',
          cityId,
          type: 'LADIES',
          imageIds: [mediaA3],
        })
        .expect(201);

      branchA3Id = createRes.body.branchId;

      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA3Id}/hours`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ hours: [{ day: 'TUESDAY', opensAt: '10:00', closesAt: '21:00' }] })
        .expect(201);

      const submitRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA3Id}/submit`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(201);

      expect(submitRes.body.status).toBe('APPROVED');
    });

    it('POST /owner/branches/:id/submit blocks APPROVED and SUSPENDED branches (even for trusted brand) with 409 INVALID_BRANCH_STATUS', async () => {
      // Already APPROVED branch cannot be re-submitted
      const approvedRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA3Id}/submit`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(409);
      expect(approvedRes.body.code).toBe('INVALID_BRANCH_STATUS');

      // SUSPENDED branch on a trusted brand CANNOT self-re-approve via /submit
      await prisma.branch.update({
        where: { id: branchA3Id },
        data: { status: 'SUSPENDED' },
      });

      const suspendedRes = await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA3Id}/submit`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(409);
      expect(suspendedRes.body.code).toBe('INVALID_BRANCH_STATUS');
    });

    it('POST /owner/onboarding/step1 returns 409 BRANCH_LOCKED when first branch is APPROVED or PENDING_APPROVAL', async () => {
      // Move first branch (branchA1Id) to APPROVED via hours + submit (Brand A is trusted)
      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/hours`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ hours: [{ day: 'WEDNESDAY', opensAt: '10:00', closesAt: '21:00' }] })
        .expect(201);

      await request(app.getHttpServer())
        .post(`/api/v1/owner/branches/${branchA1Id}/submit`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(201);

      const extraMedia = await seedBranchMedia(ownerAId, 'locked-step1');
      const lockedRes = await request(app.getHttpServer())
        .post('/api/v1/owner/onboarding/step1')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          brandName: 'Overwrite Attempt',
          branchName: 'Tampered Branch',
          phone: '0300 1122334',
          addressLine: 'Plot 10, Block 4, Clifton, Karachi',
          cityId,
          type: 'LADIES',
          imageIds: [extraMedia],
        })
        .expect(409);
      expect(lockedRes.body.code).toBe('BRANCH_LOCKED');
    });

    it('Non-existent valid UUIDs return 404 Not Found on Owner & Admin endpoints', async () => {
      const ghostUuid = '00000000-0000-4000-8000-000000000000';

      await request(app.getHttpServer())
        .get(`/api/v1/owner/branches/${ghostUuid}`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .post(`/api/v1/admin/branches/${ghostUuid}/approve`)
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .patch(`/api/v1/admin/brands/${ghostUuid}/trust`)
        .set('Authorization', `Bearer ${sharedAdminToken}`)
        .send({ isTrusted: false })
        .expect(404);
    });

    // ---------- 8. Local Latency Benchmarks ----------
    it('Latency Benchmarks: Core read endpoints respond well under 500ms locally', async () => {
      const measure = async (label: string, fn: () => Promise<unknown>) => {
        const t0 = performance.now();
        await fn();
        const ms = +(performance.now() - t0).toFixed(1);
        expect(ms).toBeLessThan(500);
        return { label, ms };
      };

      const results = [
        await measure('GET /health', () =>
          request(app.getHttpServer()).get('/api/v1/health').set('X-Forwarded-For', '10.0.8.1').expect(200),
        ),
        await measure('GET /locations/cities', () =>
          request(app.getHttpServer())
            .get('/api/v1/locations/cities?countryCode=PK')
            .set('X-Forwarded-For', '10.0.8.1')
            .expect(200),
        ),
        await measure('GET /auth/me', () =>
          request(app.getHttpServer())
            .get('/api/v1/auth/me')
            .set('X-Forwarded-For', '10.0.8.1')
            .set('Authorization', `Bearer ${ownerAToken}`)
            .expect(200),
        ),
        await measure('GET /users/profile', () =>
          request(app.getHttpServer())
            .get('/api/v1/users/profile')
            .set('X-Forwarded-For', '10.0.8.1')
            .set('Authorization', `Bearer ${ownerAToken}`)
            .expect(200),
        ),
        await measure('GET /owner/branches', () =>
          request(app.getHttpServer())
            .get('/api/v1/owner/branches')
            .set('X-Forwarded-For', '10.0.8.1')
            .set('Authorization', `Bearer ${ownerAToken}`)
            .expect(200),
        ),
        await measure('GET /admin/branches/pending', () =>
          request(app.getHttpServer())
            .get('/api/v1/admin/branches/pending')
            .set('X-Forwarded-For', '10.0.8.1')
            .set('Authorization', `Bearer ${sharedAdminToken}`)
            .expect(200),
        ),
      ];

      console.log('LOCAL_LATENCY_BENCHMARKS:', JSON.stringify(results));
    });

    afterAll(async () => {
      // Clean up test owners created in Suite 7
      if (ownerAToken) {
        await request(app.getHttpServer())
          .delete('/api/v1/users/me')
          .set('Authorization', `Bearer ${ownerAToken}`)
          .send({ password: 'OwnerPass123' });
      }
      if (ownerBToken) {
        await request(app.getHttpServer())
          .delete('/api/v1/users/me')
          .set('Authorization', `Bearer ${ownerBToken}`)
          .send({ password: 'OwnerPass123' });
      }
    });
  });
});

