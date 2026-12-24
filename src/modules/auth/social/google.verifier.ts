import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SocialProvider } from '@prisma/client';
import { OAuth2Client, TokenPayload } from 'google-auth-library';
import { parseCsv } from '../../../common/utils/csv.util';
import { Env } from '../../../config/env.validation';
import { assertNonce } from './nonce.util';
import { SocialProfile } from './social-profile.interface';

const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const DEFAULT_CERT_MAX_AGE_SEC = 3600;
const AUTH_TIME_CLOCK_SKEW_SEC = 300;

interface DecodedJwtParts {
  header: { alg?: unknown; kid?: unknown };
  payload: { iss?: unknown };
}

interface FirebaseTokenPayload extends TokenPayload {
  auth_time?: unknown;
  firebase?: {
    sign_in_provider?: unknown;
    identities?: Record<string, unknown>;
  };
}

function decodeUnverifiedJwt(token: string): DecodedJwtParts | null {
  const segments = token.split('.');
  if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
    return null;
  }

  try {
    const header = JSON.parse(Buffer.from(segments[0], 'base64url').toString('utf8')) as unknown;
    const payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8')) as unknown;
    if (
      !header ||
      typeof header !== 'object' ||
      Array.isArray(header) ||
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload)
    ) {
      return null;
    }
    return {
      header: header as DecodedJwtParts['header'],
      payload: payload as DecodedJwtParts['payload'],
    };
  } catch {
    return null;
  }
}

function parseMaxAgeSec(cacheControl: string | null): number {
  if (!cacheControl) return DEFAULT_CERT_MAX_AGE_SEC;
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match) return DEFAULT_CERT_MAX_AGE_SEC;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CERT_MAX_AGE_SEC;
}

@Injectable()
export class GoogleVerifier {
  private readonly client = new OAuth2Client();
  private readonly audiences: string[];
  private readonly firebaseProjectId?: string;
  private certCache: { certs: Record<string, string>; expiresAtMs: number } | null = null;
  private inflightCertFetch: Promise<Record<string, string>> | null = null;

  constructor(config: ConfigService<Env, true>) {
    this.audiences = parseCsv(config.get('GOOGLE_CLIENT_IDS', { infer: true }));
    this.firebaseProjectId =
      config.get('FIREBASE_PROJECT_ID', { infer: true }) ||
      config.get('FCM_PROJECT_ID', { infer: true })?.trim() ||
      undefined;
  }

  async verify(idToken: string, nonce?: string): Promise<SocialProfile> {
    if (!this.audiences.length && !this.firebaseProjectId) {
      throw new ServiceUnavailableException('Google sign-in is not configured');
    }

    const decoded = decodeUnverifiedJwt(idToken);
    const iss = typeof decoded?.payload.iss === 'string' ? decoded.payload.iss : null;
    if (!decoded || !iss) {
      throw new UnauthorizedException('Invalid Google token');
    }

    const expectedFirebaseIss = this.firebaseProjectId
      ? `https://securetoken.google.com/${this.firebaseProjectId}`
      : null;

    if (expectedFirebaseIss && iss === expectedFirebaseIss) {
      return this.verifyFirebaseToken(idToken, decoded.header, expectedFirebaseIss);
    }

    if (GOOGLE_ISSUERS.has(iss)) {
      return this.verifyGoogleToken(idToken, nonce);
    }

    throw new UnauthorizedException('Invalid Google token');
  }

  private async verifyGoogleToken(idToken: string, nonce?: string): Promise<SocialProfile> {
    if (!this.audiences.length) {
      throw new UnauthorizedException('Invalid Google token');
    }

    try {
      const ticket = await this.client.verifyIdToken({ idToken, audience: this.audiences });
      const p = ticket.getPayload();
      if (!p?.sub) throw new Error('missing sub');
      assertNonce((p as { nonce?: unknown }).nonce, nonce);

      return {
        provider: SocialProvider.GOOGLE,
        providerUserId: p.sub,
        email: p.email ? p.email.toLowerCase() : null,
        emailVerified: p.email_verified === true,
        name: p.name ?? null,
      };
    } catch {
      throw new UnauthorizedException('Invalid Google token');
    }
  }

  private async verifyFirebaseToken(
    idToken: string,
    header: DecodedJwtParts['header'],
    expectedIssuer: string,
  ): Promise<SocialProfile> {
    if (
      !this.firebaseProjectId ||
      header.alg !== 'RS256' ||
      typeof header.kid !== 'string' ||
      header.kid.length === 0
    ) {
      throw new UnauthorizedException('Invalid Google token');
    }

    const kid = header.kid;
    let payload: FirebaseTokenPayload | undefined;

    try {
      const wasCached = Boolean(this.certCache && this.certCache.expiresAtMs > Date.now());
      let certs = await this.getFirebaseCerts(false);
      if (!Object.prototype.hasOwnProperty.call(certs, kid) && wasCached) {
        certs = await this.getFirebaseCerts(true);
      }

      const ticket = await this.client.verifySignedJwtWithCertsAsync(
        idToken,
        certs,
        this.firebaseProjectId,
        [expectedIssuer],
      );
      payload = ticket.getPayload() as FirebaseTokenPayload | undefined;
    } catch {
      throw new UnauthorizedException('Invalid Google token');
    }

    if (
      !payload ||
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      payload.sub.length > 128
    ) {
      throw new UnauthorizedException('Invalid Google token');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      typeof payload.auth_time !== 'number' ||
      !Number.isFinite(payload.auth_time) ||
      payload.auth_time > nowSec + AUTH_TIME_CLOCK_SKEW_SEC
    ) {
      throw new UnauthorizedException('Invalid Google token');
    }

    if (payload.firebase?.sign_in_provider !== 'google.com') {
      throw new UnauthorizedException({
        code: 'UNSUPPORTED_SIGN_IN_PROVIDER',
        message: 'Please sign in with Google',
      });
    }

    const googleIdentities = payload.firebase?.identities?.['google.com'];
    const canonicalGoogleId =
      Array.isArray(googleIdentities) &&
      typeof googleIdentities[0] === 'string' &&
      googleIdentities[0].trim().length > 0
        ? googleIdentities[0].trim()
        : payload.sub;

    return {
      provider: SocialProvider.GOOGLE,
      providerUserId: canonicalGoogleId,
      email: typeof payload.email === 'string' ? payload.email.toLowerCase() : null,
      emailVerified: payload.email_verified === true,
      name: typeof payload.name === 'string' ? payload.name : null,
    };
  }

  protected async getFirebaseCerts(forceRefresh = false): Promise<Record<string, string>> {
    const now = Date.now();
    if (!forceRefresh && this.certCache && this.certCache.expiresAtMs > now) {
      return this.certCache.certs;
    }

    if (forceRefresh || !this.inflightCertFetch) {
      const fetchPromise = this.fetchFirebaseCerts()
        .then(({ certs, maxAgeSec }) => {
          this.certCache = {
            certs,
            expiresAtMs: Date.now() + maxAgeSec * 1000,
          };
          return certs;
        })
        .finally(() => {
          if (this.inflightCertFetch === fetchPromise) {
            this.inflightCertFetch = null;
          }
        });
      this.inflightCertFetch = fetchPromise;
    }

    return this.inflightCertFetch;
  }

  protected async fetchFirebaseCerts(): Promise<{
    certs: Record<string, string>;
    maxAgeSec: number;
  }> {
    const response = await fetch(FIREBASE_CERTS_URL, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch Firebase certs (HTTP ${response.status})`);
    }

    const data = (await response.json()) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Invalid Firebase certs payload');
    }

    const certs: Record<string, string> = {};
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (typeof v === 'string' && v.length > 0) {
        certs[k] = v;
      }
    }

    if (Object.keys(certs).length === 0) {
      throw new Error('Empty Firebase certs payload');
    }

    return {
      certs,
      maxAgeSec: parseMaxAgeSec(response.headers.get('cache-control')),
    };
  }
}

