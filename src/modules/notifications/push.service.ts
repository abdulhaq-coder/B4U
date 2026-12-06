import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createSign } from 'crypto';
import { Env } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';

export interface PushPayload {
  title: string;
  body: string;
  type: string;
  data?: unknown;
}

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_CACHE_TTL_MS = 50 * 60 * 1000; // 50 minutes

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private readonly nodeEnv: string;
  private readonly projectId?: string;
  private readonly clientEmail?: string;
  private readonly privateKey?: string;

  private cachedToken: { value: string; expiresAtMs: number } | null = null;
  private inflightTokenRequest: Promise<string | null> | null = null;

  constructor(
    config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
  ) {
    this.nodeEnv = config.get('NODE_ENV', { infer: true });
    this.projectId = config.get('FCM_PROJECT_ID', { infer: true })?.trim() || undefined;
    this.clientEmail = config.get('FCM_CLIENT_EMAIL', { infer: true })?.trim() || undefined;
    const rawKey = config.get('FCM_PRIVATE_KEY', { infer: true })?.trim();
    this.privateKey = rawKey ? rawKey.replace(/\\n/g, '\n') : undefined;
  }

  isEnabled(): boolean {
    return (
      this.nodeEnv !== 'test' &&
      Boolean(this.projectId && this.clientEmail && this.privateKey)
    );
  }

  async sendToUser(userId: string, payload: PushPayload): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }

    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { pushNotificationsEnabled: true },
      });

      if (!user || !user.pushNotificationsEnabled) {
        return;
      }

      const devices = await this.prisma.deviceToken.findMany({
        where: { userId },
        orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
        take: 10,
        select: { token: true },
      });

      if (devices.length === 0) {
        return;
      }

      const accessToken = await this.getAccessToken();
      if (!accessToken) {
        return;
      }

      const stringData = this.serializeDataPayload(payload.type, payload.data);
      const endpoint = `https://fcm.googleapis.com/v1/projects/${this.projectId}/messages:send`;
      const staleTokens: string[] = [];

      await Promise.all(
        devices.map(async ({ token }) => {
          try {
            const response = await fetch(endpoint, {
              method: 'POST',
              signal: AbortSignal.timeout(10_000),
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                message: {
                  token,
                  notification: {
                    title: payload.title,
                    body: payload.body,
                  },
                  data: stringData,
                },
              }),
            });

            if (!response.ok) {
              const errorText = await response.text().catch(() => '');
              if (this.isInvalidTokenError(errorText)) {
                staleTokens.push(token);
              } else {
                this.logger.warn(
                  `FCM dispatch failed (HTTP ${response.status}) for user ${userId}: ${errorText.slice(0, 300)}`,
                );
              }
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.logger.warn(`FCM network error for user ${userId}: ${message}`);
          }
        }),
      );

      if (staleTokens.length > 0) {
        await this.prisma.deviceToken.deleteMany({
          where: { token: { in: staleTokens } },
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Push dispatch error for user ${userId}: ${message}`);
    }
  }

  private async getAccessToken(): Promise<string | null> {
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAtMs > now) {
      return this.cachedToken.value;
    }

    if (!this.inflightTokenRequest) {
      this.inflightTokenRequest = this.fetchOAuthAccessToken().finally(() => {
        this.inflightTokenRequest = null;
      });
    }

    return this.inflightTokenRequest;
  }

  private async fetchOAuthAccessToken(): Promise<string | null> {
    if (!this.clientEmail || !this.privateKey) {
      return null;
    }

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const header = this.base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const claims = this.base64UrlEncode(
        JSON.stringify({
          iss: this.clientEmail,
          scope: FCM_SCOPE,
          aud: GOOGLE_OAUTH_TOKEN_URL,
          iat: nowSec,
          exp: nowSec + 3600,
        }),
      );

      const unsigned = `${header}.${claims}`;
      const signer = createSign('RSA-SHA256');
      signer.update(unsigned);
      signer.end();
      const signature = this.base64UrlEncode(signer.sign(this.privateKey));
      const assertion = `${unsigned}.${signature}`;

      const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      });

      const response = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        this.logger.warn(
          `FCM OAuth2 token exchange failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
        );
        return null;
      }

      const json = (await response.json()) as { access_token?: string };
      if (!json.access_token) {
        return null;
      }

      this.cachedToken = {
        value: json.access_token,
        expiresAtMs: Date.now() + TOKEN_CACHE_TTL_MS,
      };
      return json.access_token;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`FCM OAuth2 token generation error: ${message}`);
      return null;
    }
  }

  private base64UrlEncode(input: string | Buffer): string {
    const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
    return buf
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
  }

  private serializeDataPayload(type: string, data: unknown): Record<string, string> {
    const result: Record<string, string> = { type };
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
        if (value === undefined || value === null) continue;
        result[key] = typeof value === 'string' ? value : JSON.stringify(value);
      }
    }
    return result;
  }

  private isInvalidTokenError(errorBody: string): boolean {
    if (!errorBody) return false;
    try {
      const parsed = JSON.parse(errorBody) as {
        error?: {
          status?: string;
          message?: string;
          details?: Array<{ errorCode?: string }>;
        };
      };
      const status = parsed.error?.status;
      const detailsCodes = parsed.error?.details?.map((d) => d.errorCode) ?? [];
      if (detailsCodes.includes('UNREGISTERED') || detailsCodes.includes('INVALID_ARGUMENT')) {
        return true;
      }
      if (status === 'UNREGISTERED' || status === 'INVALID_ARGUMENT') {
        return true;
      }
      if (
        status === 'NOT_FOUND' &&
        typeof parsed.error?.message === 'string' &&
        parsed.error.message.toLowerCase().includes('requested entity was not found')
      ) {
        return true;
      }
    } catch {
      return errorBody.includes('UNREGISTERED') || errorBody.includes('INVALID_ARGUMENT');
    }
    return false;
  }
}
