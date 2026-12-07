import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

const SAFE_REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export interface RequestWithContext extends Request {
  requestId?: string;
  user?: {
    id?: string;
  };
}

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(req: RequestWithContext, res: Response, next: NextFunction): void {
    const incomingHeader = req.header('x-request-id')?.trim();
    const requestId =
      incomingHeader && SAFE_REQUEST_ID_PATTERN.test(incomingHeader)
        ? incomingHeader
        : randomUUID();

    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const startNs = process.hrtime.bigint();

    res.on('finish', () => {
      if (process.env.NODE_ENV === 'test') {
        return;
      }

      const durationMs =
        Math.round((Number(process.hrtime.bigint() - startNs) / 1_000_000) * 100) / 100;
      const rawUrl = req.originalUrl || req.url || req.path;
      const path = rawUrl.split('?')[0];

      this.logger.log(
        JSON.stringify({
          requestId,
          method: req.method,
          path,
          statusCode: res.statusCode,
          durationMs,
          ip: req.ip ?? null,
          userId: req.user?.id ?? null,
        }),
      );
    });

    next();
  }
}
