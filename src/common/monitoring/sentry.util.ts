import { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/node';

const logger = new Logger('SentryMonitoring');
let sentryEnabled = false;

export interface ServerExceptionContext {
  requestId?: string;
  method?: string;
  path?: string;
  userId?: string;
}

export function initSentry(dsn?: string, environment?: string): void {
  const trimmedDsn = dsn?.trim();
  if (!trimmedDsn || process.env.NODE_ENV === 'test') {
    sentryEnabled = false;
    return;
  }

  Sentry.init({
    dsn: trimmedDsn,
    environment: environment?.trim() || process.env.NODE_ENV || 'development',
    tracesSampleRate: 0,
  });

  sentryEnabled = true;
  logger.log('Sentry 5xx error monitoring initialized');
}

export function captureServerException(
  err: unknown,
  context: ServerExceptionContext,
): void {
  if (!sentryEnabled) {
    return;
  }

  Sentry.withScope((scope) => {
    if (context.requestId) scope.setTag('requestId', context.requestId);
    if (context.method) scope.setTag('http.method', context.method);
    if (context.path) scope.setTag('http.path', context.path);
    if (context.userId) scope.setUser({ id: context.userId });
    Sentry.captureException(err);
  });
}

export async function flushSentry(timeoutMs = 2_000): Promise<void> {
  if (!sentryEnabled) {
    return;
  }

  try {
    await Sentry.flush(timeoutMs);
  } catch {
    // Ignore flush failures during shutdown
  }
}
