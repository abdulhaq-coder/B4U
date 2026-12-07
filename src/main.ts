import { ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { initSentry } from './common/monitoring/sentry.util';
import { parseCsv } from './common/utils/csv.util';
import { Env } from './config/env.validation';
import { RedisIoAdapter } from './modules/chat/redis-io.adapter';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });

  const configService = app.get(ConfigService<Env, true>);
  initSentry(
    configService.get('SENTRY_DSN', { infer: true }),
    configService.get('SENTRY_ENVIRONMENT', { infer: true }),
  );

  // Explicit body-size caps (multipart file uploads remain handled by Multer)
  app.useBodyParser('json', { limit: '256kb' });
  app.useBodyParser('urlencoded', { extended: true, limit: '100kb' });

  // Behind reverse proxy (Nginx / Cloudflare / AWS ALB)
  app.set('trust proxy', 1);

  app.use(helmet());
  app.use(cookieParser());
  app.useGlobalFilters(new HttpExceptionFilter());
  const origins = parseCsv(process.env.CORS_ORIGINS ?? '');
  app.enableCors({
    origin: origins.length ? origins : false,
    credentials: true,
  });

  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const redisUrl = configService.get('REDIS_URL', { infer: true });
  if (process.env.NODE_ENV !== 'test' && redisUrl) {
    const redisIoAdapter = new RedisIoAdapter(app);
    await redisIoAdapter.connectToRedis(redisUrl);
    app.useWebSocketAdapter(redisIoAdapter);
  }

  app.enableShutdownHooks();

  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('Salon & Parlour Booking API')
      .setDescription('Enterprise multi-role salon and parlour appointment booking platform API')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('docs', app, document);
  }

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  console.log(`🚀 Salon API server is running on http://localhost:${port}/api/v1`);
  if (process.env.NODE_ENV !== 'production') {
    console.log(`📚 Swagger documentation available at http://localhost:${port}/docs`);
  }
}
bootstrap();

