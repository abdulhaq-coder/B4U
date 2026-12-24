import { ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import { Role, SocialProvider, UserStatus } from '@prisma/client';
import cookieParser from 'cookie-parser';
import {
  createHmac,
  createSign,
  generateKeyPairSync,
  KeyObject,
  randomBytes,
  X509Certificate,
} from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import helmet from 'helmet';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import { parseCsv } from '../src/common/utils/csv.util';
import { Env } from '../src/config/env.validation';
import { GoogleVerifier } from '../src/modules/auth/social/google.verifier';
import { MailService } from '../src/modules/mail/mail.service';
import { PushService } from '../src/modules/notifications/push.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

// ---------- Minimal Zero-Dependency ASN.1 DER Self-Signed X.509 v3 Cert Builder ----------

function derLength(length: number): Buffer {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(value: number | Buffer): Buffer {
  let bytes: Buffer;
  if (typeof value === 'number') {
    if (value === 0) {
      bytes = Buffer.from([0x00]);
    } else {
      const arr: number[] = [];
      let v = value;
      while (v > 0) {
        arr.unshift(v & 0xff);
        v >>= 8;
      }
      bytes = Buffer.from(arr);
    }
  } else {
    let start = 0;
    while (start < value.length - 1 && value[start] === 0x00) {
      start += 1;
    }
    bytes = value.subarray(start);
  }
  if (bytes[0] & 0x80) {
    bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
  }
  return derTag(0x02, bytes);
}

function derBitString(content: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), content]));
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00]);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number(p));
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i];
    const encoded: number[] = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      encoded.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derContextExplicit(tagNumber: number, content: Buffer): Buffer {
  return derTag(0xa0 | tagNumber, content);
}

interface EphemeralRsaCert {
  privateKey: KeyObject;
  publicKey: KeyObject;
  pemCert: string;
}

function generateSelfSignedRsaCert(commonName: string): EphemeralRsaCert {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });

  // sha256WithRSAEncryption (1.2.840.113549.1.1.11)
  const sha256WithRsaAlgId = derSequence(derOid('1.2.840.113549.1.1.11'), derNull());
  // CN=<commonName> (2.5.4.3)
  const dnName = derSequence(derSet(derSequence(derOid('2.5.4.3'), derUtf8String(commonName))));

  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const validity = derSequence(derUtcTime(notBefore), derUtcTime(notAfter));

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const serial = randomBytes(16);
  serial[0] &= 0x7f; // ensure positive serial number
  if (serial[0] === 0) serial[0] = 0x01;

  const tbsCertificate = derSequence(
    derContextExplicit(0, derInteger(2)), // X.509 v3
    derInteger(serial),
    sha256WithRsaAlgId,
    dnName,
    validity,
    dnName,
    spkiDer,
  );

  const signature = createSign('RSA-SHA256').update(tbsCertificate).sign(privateKey);
  const certDer = derSequence(tbsCertificate, sha256WithRsaAlgId, derBitString(signature));
  const base64Body = certDer.toString('base64').match(/.{1,64}/g)!.join('\n');
  const pemCert = `-----BEGIN CERTIFICATE-----\n${base64Body}\n-----END CERTIFICATE-----\n`;

  // Sanity-check generated cert with Node's native X509Certificate parser
  const parsed = new X509Certificate(pemCert);
  if (!parsed.subject.includes(commonName)) {
    throw new Error('Generated self-signed X.509 certificate failed sanity check');
  }

  return { privateKey, publicKey, pemCert };
}

function signRs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
): string {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = createSign('RSA-SHA256')
    .update(signingInput)
    .sign(privateKey)
    .toString('base64url');
  return `${signingInput}.${signature}`;
}

function signHs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  secret: string,
): string {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

function signNoneJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encodedHeader}.${encodedPayload}.fake-sig`;
}

// ---------- Test Suite ----------

describe('Firebase Google ID Token, Raw Google ID Token & FCM PushService — E2E Suite', () => {
  jest.setTimeout(60000);

  let app: NestExpressApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  let config: ConfigService<Env, true>;
  let googleVerifier: GoogleVerifier;

  let firebaseProjectId = '';
  let firebaseIssuer = '';
  let googleClientId = '';

  let cert1: EphemeralRsaCert;
  let cert2: EphemeralRsaCert;
  let rogueCert: EphemeralRsaCert;

  let fetchFirebaseCertsSpy: jest.SpyInstance;
  let federatedCertsSpy: jest.SpyInstance;

  const runId = Date.now();
  const createdEmails = new Set<string>();
  const createdUserIds = new Set<string>();

  const customerEmail = `fb_cust_${runId}@example.com`;
  const customerGoogleSub = `google-sub-cust-${runId}`;
  const customerFirebaseUid = `fb-uid-cust-${runId}`;

  const rawFirstEmail = `raw_cust_${runId}@example.com`;
  const rawFirstGoogleSub = `google-sub-rawfirst-${runId}`;
  const rawFirstFirebaseUid = `fb-uid-rawfirst-${runId}`;

  const ownerEmail = `fb_owner_${runId}@example.com`;
  const ownerGoogleSub = `google-sub-owner-${runId}`;
  const ownerFirebaseUid = `fb-uid-owner-${runId}`;

  const unverifiedEmail = `fb_unverified_${runId}@example.com`;
  const unverifiedGoogleSub = `google-sub-unverified-${runId}`;

  let customerUserId = '';
  let rawFirstUserId = '';
  let ownerUserId = '';

  let ipCounter = 1;
  const nextIp = () => {
    ipCounter += 1;
    const third = Math.floor(ipCounter / 250) % 250;
    const fourth = (ipCounter % 250) + 1;
    return `10.99.${third}.${fourth}`;
  };

  const buildFirebasePayload = (overrides: Record<string, unknown> = {}) => {
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      iss: firebaseIssuer,
      aud: firebaseProjectId,
      sub: customerFirebaseUid,
      user_id: customerFirebaseUid,
      iat: nowSec - 10,
      exp: nowSec + 3600,
      auth_time: nowSec - 15,
      email: customerEmail,
      email_verified: true,
      name: 'Sana Firebase',
      firebase: {
        sign_in_provider: 'google.com',
        identities: {
          'google.com': [customerGoogleSub],
          email: [customerEmail],
        },
      },
      ...overrides,
    };
  };

  const makeFirebaseToken = (
    payloadOverrides: Record<string, unknown> = {},
    options: { kid?: string; key?: KeyObject; alg?: string } = {},
  ) => {
    const header = {
      alg: options.alg ?? 'RS256',
      typ: 'JWT',
      kid: options.kid ?? 'kid-1',
    };
    return signRs256Jwt(header, buildFirebasePayload(payloadOverrides), options.key ?? cert1.privateKey);
  };

  const makeRawGoogleToken = (
    payloadOverrides: Record<string, unknown> = {},
    options: { kid?: string; key?: KeyObject } = {},
  ) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = {
      alg: 'RS256',
      typ: 'JWT',
      kid: options.kid ?? 'kid-1',
    };
    const payload = {
      iss: 'https://accounts.google.com',
      aud: googleClientId,
      sub: customerGoogleSub,
      iat: nowSec - 10,
      exp: nowSec + 3600,
      email: customerEmail,
      email_verified: true,
      name: 'Sana Raw Google',
      ...payloadOverrides,
    };
    return signRs256Jwt(header, payload, options.key ?? cert1.privateKey);
  };

  beforeAll(async () => {
    cert1 = generateSelfSignedRsaCert('firebase-test-cert-1');
    cert2 = generateSelfSignedRsaCert('firebase-test-cert-2');
    rogueCert = generateSelfSignedRsaCert('rogue-attacker-cert');

    // Spy BEFORE compiling / handling requests so real RS256 cryptographic verification
    // runs inside OAuth2Client.verifySignedJwtWithCertsAsync with zero network calls.
    fetchFirebaseCertsSpy = jest
      .spyOn(
        GoogleVerifier.prototype as unknown as {
          fetchFirebaseCerts: () => Promise<{ certs: Record<string, string>; maxAgeSec: number }>;
        },
        'fetchFirebaseCerts',
      )
      .mockResolvedValue({
        certs: { 'kid-1': cert1.pemCert },
        maxAgeSec: 3600,
      });

    federatedCertsSpy = jest
      .spyOn(OAuth2Client.prototype, 'getFederatedSignonCertsAsync')
      .mockResolvedValue({
        certs: { 'kid-1': cert1.pemCert },
        format: 'PEM' as never,
      });

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(MailService)
      .useValue({ sendOtp: jest.fn().mockResolvedValue(undefined) })
      .compile();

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

    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    config = app.get<ConfigService<Env, true>>(ConfigService);
    googleVerifier = app.get(GoogleVerifier);

    firebaseProjectId =
      config.get('FIREBASE_PROJECT_ID', { infer: true }) ||
      config.get('FCM_PROJECT_ID', { infer: true })?.trim() ||
      '';
    firebaseIssuer = `https://securetoken.google.com/${firebaseProjectId}`;
    googleClientId = parseCsv(config.get('GOOGLE_CLIENT_IDS', { infer: true }))[0] || '';

    expect(firebaseProjectId.length).toBeGreaterThan(0);
    expect(googleClientId.length).toBeGreaterThan(0);

    createdEmails.add(customerEmail);
    createdEmails.add(rawFirstEmail);
    createdEmails.add(ownerEmail);
    createdEmails.add(unverifiedEmail);
  });

  afterAll(async () => {
    try {
      jest.restoreAllMocks();

      const emailList = [...createdEmails];
      const dbUsers = await prisma.user.findMany({
        where: {
          OR: [
            { email: { in: emailList } },
            ...(createdUserIds.size > 0 ? [{ id: { in: [...createdUserIds] } }] : []),
          ],
        },
        select: { id: true },
      });

      const allUserIds = [...new Set([...createdUserIds, ...dbUsers.map((u) => u.id)])];

      if (allUserIds.length > 0) {
        const sessions = await prisma.session.findMany({
          where: { userId: { in: allUserIds } },
          select: { id: true },
        });
        if (sessions.length > 0 && redis.isReady()) {
          await redis
            .getClient()
            .del(...sessions.map((s) => `sess:${s.id}`))
            .catch(() => undefined);
        }

        await prisma.deviceToken.deleteMany({ where: { userId: { in: allUserIds } } });
        await prisma.session.deleteMany({ where: { userId: { in: allUserIds } } });
        await prisma.socialAccount.deleteMany({ where: { userId: { in: allUserIds } } });
        await prisma.user.deleteMany({ where: { id: { in: allUserIds } } });
      }
    } finally {
      if (app) {
        await app.close();
      }
    }
  });

  // ---------- 1. Valid Firebase Google ID Token Signup ----------

  describe('1. Valid Firebase Google ID Token — New Customer Signup', () => {
    it('rejects new Firebase Google signup without acceptTerms (400 TERMS_REQUIRED)', async () => {
      const idToken = makeFirebaseToken();

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER })
        .expect(400);

      expect(res.body.code).toBe('TERMS_REQUIRED');

      const existing = await prisma.user.findUnique({ where: { email: customerEmail } });
      expect(existing).toBeNull();
    });

    it('rejects new Firebase Google signup with acceptTerms: false (400 TERMS_REQUIRED)', async () => {
      const idToken = makeFirebaseToken();

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER, acceptTerms: false })
        .expect(400);

      expect(res.body.code).toBe('TERMS_REQUIRED');
    });

    it('creates CUSTOMER + SocialAccount(GOOGLE, googleSub) with acceptTerms: true (200)', async () => {
      const idToken = makeFirebaseToken();

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(200);

      expect(res.body.accessToken).toEqual(expect.any(String));
      expect(res.body.refreshToken).toEqual(expect.any(String));
      expect(res.body.user).toBeDefined();
      expect(res.body.user.email).toBe(customerEmail);
      expect(res.body.user.role).toBe(Role.CUSTOMER);
      expect(res.body.user.hasPassword).toBe(false);
      expect(res.body.nextStep).toBe('SET_PASSWORD');

      customerUserId = res.body.user.id;
      createdUserIds.add(customerUserId);

      // Verify DB rows: canonical Google sub (NOT Firebase UID) stored in SocialAccount
      const dbUser = await prisma.user.findUnique({
        where: { id: customerUserId },
        include: { socialAccounts: true },
      });
      expect(dbUser).not.toBeNull();
      expect(dbUser!.role).toBe(Role.CUSTOMER);
      expect(dbUser!.status).toBe(UserStatus.ACTIVE);
      expect(dbUser!.emailVerifiedAt).not.toBeNull();
      expect(dbUser!.termsAcceptedAt).not.toBeNull();
      expect(dbUser!.socialAccounts).toHaveLength(1);
      expect(dbUser!.socialAccounts[0].provider).toBe(SocialProvider.GOOGLE);
      expect(dbUser!.socialAccounts[0].providerUserId).toBe(customerGoogleSub);
      expect(dbUser!.socialAccounts[0].providerUserId).not.toBe(customerFirebaseUid);

      // Verify session JWT works on /auth/me
      const meRes = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${res.body.accessToken}`)
        .expect(200);
      expect(meRes.body.user.id).toBe(customerUserId);
    });
  });

  // ---------- 2. Returning User Login ----------

  describe('2. Returning User Login with Firebase Google Token', () => {
    it('logs in returning user when acceptTerms is omitted and returns exact same user.id & valid JWT', async () => {
      const idToken = makeFirebaseToken();

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER })
        .expect(200);

      expect(res.body.user.id).toBe(customerUserId);
      expect(res.body.accessToken).toEqual(expect.any(String));
      expect(res.body.refreshToken).toEqual(expect.any(String));

      const meRes = await request(app.getHttpServer())
        .get('/api/v1/auth/me')
        .set('X-Forwarded-For', nextIp())
        .set('Authorization', `Bearer ${res.body.accessToken}`)
        .expect(200);
      expect(meRes.body.user.id).toBe(customerUserId);
      expect(meRes.body.user.email).toBe(customerEmail);
    });
  });

  // ---------- 3. Account Continuity Across Raw Google & Firebase Google Tokens ----------

  describe('3. Account Continuity Across Raw Google & Firebase Google Tokens', () => {
    it('Firebase signup -> Raw Google token (sub = googleSub) returns exact same user.id with no duplicate or P2002', async () => {
      const rawGoogleToken = makeRawGoogleToken({
        sub: customerGoogleSub,
        email: customerEmail,
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: rawGoogleToken, role: Role.CUSTOMER })
        .expect(200);

      expect(res.body.user.id).toBe(customerUserId);
      expect(res.body.accessToken).toEqual(expect.any(String));

      const socialAccounts = await prisma.socialAccount.findMany({
        where: { userId: customerUserId },
      });
      expect(socialAccounts).toHaveLength(1);
      expect(socialAccounts[0].providerUserId).toBe(customerGoogleSub);
      expect(federatedCertsSpy).toHaveBeenCalled();
    });

    it('Raw Google signup -> Firebase Google token (identities["google.com"] = [googleSub]) returns exact same user.id', async () => {
      const rawSignupToken = makeRawGoogleToken({
        sub: rawFirstGoogleSub,
        email: rawFirstEmail,
        name: 'Hira RawFirst',
      });

      const signupRes = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: rawSignupToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(200);

      rawFirstUserId = signupRes.body.user.id;
      createdUserIds.add(rawFirstUserId);

      // Now login via Firebase token carrying the same google.com identity
      const firebaseFollowupToken = makeFirebaseToken({
        sub: rawFirstFirebaseUid,
        user_id: rawFirstFirebaseUid,
        email: rawFirstEmail,
        name: 'Hira Firebase',
        firebase: {
          sign_in_provider: 'google.com',
          identities: {
            'google.com': [rawFirstGoogleSub],
            email: [rawFirstEmail],
          },
        },
      });

      const loginRes = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: firebaseFollowupToken, role: Role.CUSTOMER })
        .expect(200);

      expect(loginRes.body.user.id).toBe(rawFirstUserId);

      const socialAccounts = await prisma.socialAccount.findMany({
        where: { userId: rawFirstUserId },
      });
      expect(socialAccounts).toHaveLength(1);
      expect(socialAccounts[0].providerUserId).toBe(rawFirstGoogleSub);
    });
  });

  // ---------- 4. Role Enforcement (WRONG_APP) ----------

  describe('4. Role Enforcement (WRONG_APP)', () => {
    it('rejects CUSTOMER created via Firebase Google attempting OWNER login with 403 WRONG_APP', async () => {
      const idToken = makeFirebaseToken();

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.OWNER })
        .expect(403);

      expect(res.body.code).toBe('WRONG_APP');
    });
  });

  // ---------- 5. Unsupported Firebase sign_in_provider ----------

  describe('5. Unsupported Firebase sign_in_provider', () => {
    it.each(['password', 'facebook.com', 'anonymous'])(
      'rejects valid RS256 Firebase token with sign_in_provider="%s" with 401 UNSUPPORTED_SIGN_IN_PROVIDER',
      async (provider) => {
        const idToken = makeFirebaseToken({
          firebase: {
            sign_in_provider: provider,
            identities: {
              email: [customerEmail],
            },
          },
        });

        const res = await request(app.getHttpServer())
          .post('/api/v1/auth/social/google')
          .set('X-Forwarded-For', nextIp())
          .send({ idToken, role: Role.CUSTOMER, acceptTerms: true })
          .expect(401);

        expect(res.body.code).toBe('UNSUPPORTED_SIGN_IN_PROVIDER');
      },
    );

    it('rejects valid RS256 Firebase token missing firebase claim with 401 UNSUPPORTED_SIGN_IN_PROVIDER', async () => {
      const idToken = makeFirebaseToken({ firebase: undefined });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.code).toBe('UNSUPPORTED_SIGN_IN_PROVIDER');
    });
  });

  // ---------- 6. Security Rejections ----------

  describe('6. Security Rejections (401 Invalid Google token & 400 SOCIAL_EMAIL_UNAVAILABLE)', () => {
    it('rejects wrong aud (different Firebase project ID) with 401', async () => {
      const idToken = makeFirebaseToken({ aud: 'some-other-firebase-project' });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.message).toBe('Invalid Google token');
    });

    it('rejects wrong iss (https://securetoken.google.com/other-project) with 401', async () => {
      const idToken = makeFirebaseToken({
        iss: 'https://securetoken.google.com/other-project',
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.message).toBe('Invalid Google token');
    });

    it('rejects untrusted iss (https://evil.example.com) with 401', async () => {
      const idToken = makeFirebaseToken({
        iss: 'https://evil.example.com',
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.message).toBe('Invalid Google token');
    });

    it('rejects expired exp (> clock skew) with 401', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = makeFirebaseToken({
        iat: nowSec - 7200,
        exp: nowSec - 600, // beyond 300s clock skew
        auth_time: nowSec - 7200,
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.message).toBe('Invalid Google token');
    });

    it('rejects future auth_time (> now + 300s) with 401', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = makeFirebaseToken({
        auth_time: nowSec + 600, // > now + 300s skew
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.message).toBe('Invalid Google token');
    });

    it('rejects tampered payload (valid header + signature, altered payload) with 401', async () => {
      const validToken = makeFirebaseToken();
      const [encodedHeader, , signature] = validToken.split('.');
      const tamperedPayload = Buffer.from(
        JSON.stringify(
          buildFirebasePayload({
            email: `attacker_${runId}@example.com`,
          }),
        ),
      ).toString('base64url');
      const tamperedToken = `${encodedHeader}.${tamperedPayload}.${signature}`;

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: tamperedToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.message).toBe('Invalid Google token');
    });

    it('rejects token signed with wrong RSA private key claiming kid-1 with 401', async () => {
      const rogueToken = makeFirebaseToken({}, { kid: 'kid-1', key: rogueCert.privateKey });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: rogueToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.message).toBe('Invalid Google token');
    });

    it('rejects non-RS256 alg: "none" with 401', async () => {
      const noneToken = signNoneJwt(
        { alg: 'none', typ: 'JWT', kid: 'kid-1' },
        buildFirebasePayload(),
      );

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: noneToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.message).toBe('Invalid Google token');
    });

    it('rejects non-RS256 alg: "HS256" (algorithm confusion attack with PEM cert as HMAC key) with 401', async () => {
      const hs256Token = signHs256Jwt(
        { alg: 'HS256', typ: 'JWT', kid: 'kid-1' },
        buildFirebasePayload(),
        cert1.pemCert,
      );

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: hs256Token, role: Role.CUSTOMER, acceptTerms: true })
        .expect(401);

      expect(res.body.message).toBe('Invalid Google token');
    });

    it('rejects missing email_verified: true with 400 SOCIAL_EMAIL_UNAVAILABLE', async () => {
      const unverifiedToken = makeFirebaseToken({
        sub: `fb-uid-unverified-${runId}`,
        user_id: `fb-uid-unverified-${runId}`,
        email: unverifiedEmail,
        email_verified: false,
        firebase: {
          sign_in_provider: 'google.com',
          identities: {
            'google.com': [unverifiedGoogleSub],
            email: [unverifiedEmail],
          },
        },
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: unverifiedToken, role: Role.CUSTOMER, acceptTerms: true })
        .expect(400);

      expect(res.body.code).toBe('SOCIAL_EMAIL_UNAVAILABLE');

      const shouldNotExist = await prisma.user.findUnique({ where: { email: unverifiedEmail } });
      expect(shouldNotExist).toBeNull();
    });
  });

  // ---------- 7. Automatic Key Rotation ----------

  describe('7. Automatic Firebase Cert Key Rotation', () => {
    it('refreshes cert cache once when encountering unknown kid-2 and succeeds with 200', async () => {
      // Reset verifier cache and spy counter for deterministic rotation assertions
      (googleVerifier as unknown as { certCache: unknown }).certCache = null;
      fetchFirebaseCertsSpy.mockClear();

      fetchFirebaseCertsSpy
        .mockResolvedValueOnce({
          certs: { 'kid-1': cert1.pemCert },
          maxAgeSec: 3600,
        })
        .mockResolvedValueOnce({
          certs: { 'kid-1': cert1.pemCert, 'kid-2': cert2.pemCert },
          maxAgeSec: 3600,
        });

      // Step 1: Warm the cert cache with kid-1
      const kid1Token = makeFirebaseToken({}, { kid: 'kid-1', key: cert1.privateKey });
      await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: kid1Token, role: Role.CUSTOMER })
        .expect(200);
      expect(fetchFirebaseCertsSpy).toHaveBeenCalledTimes(1);

      // Step 2: Second kid-1 call uses cache (no extra fetch)
      await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: kid1Token, role: Role.CUSTOMER })
        .expect(200);
      expect(fetchFirebaseCertsSpy).toHaveBeenCalledTimes(1);

      // Step 3: Token signed with rotated kid-2 triggers 1-time cache refresh and succeeds
      const kid2Token = makeFirebaseToken({}, { kid: 'kid-2', key: cert2.privateKey });
      const rotatedRes = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: kid2Token, role: Role.CUSTOMER })
        .expect(200);

      expect(rotatedRes.body.user.id).toBe(customerUserId);
      expect(fetchFirebaseCertsSpy).toHaveBeenCalledTimes(2);

      // Step 4: Subsequent kid-2 call uses the refreshed cache (still 2 calls total)
      await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: kid2Token, role: Role.CUSTOMER })
        .expect(200);
      expect(fetchFirebaseCertsSpy).toHaveBeenCalledTimes(2);
    });
  });

  // ---------- 8. Owner Signup via Firebase Google Token ----------

  describe('8. Owner Signup via Firebase Google Token', () => {
    it('creates OWNER account with acceptTerms: true (200) and enforces WRONG_APP for CUSTOMER', async () => {
      const ownerToken = makeFirebaseToken({
        sub: ownerFirebaseUid,
        user_id: ownerFirebaseUid,
        email: ownerEmail,
        name: 'Zara Salon Owner',
        firebase: {
          sign_in_provider: 'google.com',
          identities: {
            'google.com': [ownerGoogleSub],
            email: [ownerEmail],
          },
        },
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: ownerToken, role: Role.OWNER, acceptTerms: true })
        .expect(200);

      expect(res.body.accessToken).toEqual(expect.any(String));
      expect(res.body.refreshToken).toEqual(expect.any(String));
      expect(res.body.user.role).toBe(Role.OWNER);
      expect(res.body.user.email).toBe(ownerEmail);
      expect(res.body.nextStep).toBe('SET_PASSWORD');

      ownerUserId = res.body.user.id;
      createdUserIds.add(ownerUserId);

      const dbOwner = await prisma.user.findUnique({
        where: { id: ownerUserId },
        include: { socialAccounts: true },
      });
      expect(dbOwner).not.toBeNull();
      expect(dbOwner!.role).toBe(Role.OWNER);
      expect(dbOwner!.socialAccounts).toHaveLength(1);
      expect(dbOwner!.socialAccounts[0].provider).toBe(SocialProvider.GOOGLE);
      expect(dbOwner!.socialAccounts[0].providerUserId).toBe(ownerGoogleSub);

      // Owner cannot log into CUSTOMER app
      const wrongAppRes = await request(app.getHttpServer())
        .post('/api/v1/auth/social/google')
        .set('X-Forwarded-For', nextIp())
        .send({ idToken: ownerToken, role: Role.CUSTOMER })
        .expect(403);
      expect(wrongAppRes.body.code).toBe('WRONG_APP');
    });
  });

  // ---------- 9. FCM PushService Config Check ----------

  describe('9. FCM PushService Config & Safety Checks', () => {
    it('PushService.isEnabled() is strictly false in NODE_ENV=test and sendToUser makes zero network calls', async () => {
      const pushService = app.get(PushService);
      expect(config.get('NODE_ENV', { infer: true })).toBe('test');
      expect(pushService.isEnabled()).toBe(false);

      const fetchSpy = jest.spyOn(global, 'fetch');
      await pushService.sendToUser(customerUserId, {
        title: 'Test Push',
        body: 'Should never be sent in test env',
        type: 'TEST',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it('PushService instantiated with NODE_ENV=development and real .env FCM credentials returns isEnabled() === true', () => {
      const fcmProjectId = config.get('FCM_PROJECT_ID', { infer: true });
      const fcmClientEmail = config.get('FCM_CLIENT_EMAIL', { infer: true });
      const fcmPrivateKey = config.get('FCM_PRIVATE_KEY', { infer: true });

      expect(Boolean(fcmProjectId?.trim())).toBe(true);
      expect(Boolean(fcmClientEmail?.trim())).toBe(true);
      expect(Boolean(fcmPrivateKey?.trim())).toBe(true);

      const prevNodeEnv = process.env.NODE_ENV;
      let devPushService: PushService;
      try {
        process.env.NODE_ENV = 'development';
        const devConfig = new ConfigService<Env, true>({
          NODE_ENV: 'development',
          FCM_PROJECT_ID: fcmProjectId,
          FCM_CLIENT_EMAIL: fcmClientEmail,
          FCM_PRIVATE_KEY: fcmPrivateKey,
        } as Partial<Env>);
        devPushService = new PushService(devConfig, prisma);
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }
      expect(devPushService.isEnabled()).toBe(true);

      // Negative config check: missing private key disables PushService even in development
      const incompleteValues: Record<string, string | undefined> = {
        NODE_ENV: 'development',
        FCM_PROJECT_ID: fcmProjectId,
        FCM_CLIENT_EMAIL: fcmClientEmail,
        FCM_PRIVATE_KEY: '',
      };
      const incompleteConfig = {
        get: (key: string) => incompleteValues[key],
      } as unknown as ConfigService<Env, true>;
      const incompletePushService = new PushService(incompleteConfig, prisma);
      expect(incompletePushService.isEnabled()).toBe(false);
    });
  });
});
