import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import type { RequestWithContext } from '../middleware/request-id.middleware';
import { captureServerException } from '../monitoring/sentry.util';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<RequestWithContext>();
    const requestId = request.requestId;
    const sanitizedPath = (request.originalUrl || request.url || '').split('?')[0];

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_SERVER_ERROR';
    let message = 'An unexpected error occurred';
    let errors: unknown = undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();

      if (typeof res === 'string') {
        message = res;
        code = this.statusCodeToCode(status);
      } else if (typeof res === 'object' && res !== null) {
        const obj = res as Record<string, unknown>;
        code = (obj.code as string) || this.statusCodeToCode(status);

        if (Array.isArray(obj.message)) {
          errors = obj.message;
          message = obj.message[0] || 'Validation error';
          code = 'VALIDATION_ERROR';
        } else if (typeof obj.message === 'string') {
          message = obj.message;
        } else if (typeof obj.error === 'string') {
          message = obj.error;
        }
      }
    } else if (typeof exception === 'object' && exception !== null) {
      const err = exception as {
        status?: unknown;
        statusCode?: unknown;
        type?: unknown;
      };
      const errStatus =
        typeof err.status === 'number'
          ? err.status
          : typeof err.statusCode === 'number'
            ? err.statusCode
            : null;

      if (errStatus === HttpStatus.PAYLOAD_TOO_LARGE || err.type === 'entity.too.large') {
        status = HttpStatus.PAYLOAD_TOO_LARGE;
        code = 'PAYLOAD_TOO_LARGE';
        message = 'Request payload is too large';
      } else if (errStatus === HttpStatus.BAD_REQUEST || err.type === 'entity.parse.failed') {
        status = HttpStatus.BAD_REQUEST;
        code = 'BAD_REQUEST';
        message = 'Malformed request payload';
      } else {
        this.logger.error(`Unhandled Exception at ${request.method} ${sanitizedPath}`, exception);
      }
    } else {
      this.logger.error(`Unhandled Exception at ${request.method} ${sanitizedPath}`, exception);
    }

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      captureServerException(exception, {
        requestId,
        method: request.method,
        path: sanitizedPath,
        userId: request.user?.id,
      });
    }

    response.status(status).json({
      statusCode: status,
      code,
      message,
      ...(errors ? { errors } : {}),
      ...(requestId ? { requestId } : {}),
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }

  private statusCodeToCode(status: number): string {
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return 'BAD_REQUEST';
      case HttpStatus.UNAUTHORIZED:
        return 'UNAUTHORIZED';
      case HttpStatus.FORBIDDEN:
        return 'FORBIDDEN';
      case HttpStatus.NOT_FOUND:
        return 'NOT_FOUND';
      case HttpStatus.CONFLICT:
        return 'CONFLICT';
      case HttpStatus.PAYLOAD_TOO_LARGE:
        return 'PAYLOAD_TOO_LARGE';
      case HttpStatus.TOO_MANY_REQUESTS:
        return 'TOO_MANY_REQUESTS';
      case HttpStatus.SERVICE_UNAVAILABLE:
        return 'SERVICE_UNAVAILABLE';
      default:
        return 'ERROR';
    }
  }
}

