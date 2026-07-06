import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import { json, urlencoded, type Application } from 'express';
import helmet from 'helmet';
import { Logger as PinoLogger } from 'nestjs-pino';
import { AppModule } from './app.module';

const BODY_LIMIT = '2mb';

async function bootstrap(): Promise<void> {
  // Disable Nest's default body parsers so we can set an explicit, bounded limit (photo
  // evidence arrives as a data-URL and exceeds Express's 100kb default).
  const app = await NestFactory.create(AppModule, {
    bodyParser: false,
    bufferLogs: true,
  });
  app.useLogger(app.get(PinoLogger));
  const config = app.get(ConfigService);

  // Behind the nginx/edge reverse proxy: trust the first hop so per-IP rate limiting and
  // request logging see the real client IP (X-Forwarded-For), not the proxy's address.
  const expressApp = app.getHttpAdapter().getInstance() as Application;
  expressApp.set('trust proxy', 1);

  // Flush in-flight work and disconnect Prisma cleanly on SIGTERM/SIGINT (container stop).
  app.enableShutdownHooks();

  app.setGlobalPrefix('api');

  // Security headers. crossOriginResourcePolicy relaxed so the Vite dev client can reach the API.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cookieParser());
  app.use(json({ limit: BODY_LIMIT }));
  app.use(urlencoded({ extended: true, limit: BODY_LIMIT }));

  // CORS allowlist — credentials enabled for the httpOnly refresh cookie.
  app.enableCors({
    origin: config.get<string>('WEB_ORIGIN') ?? 'http://localhost:5173',
    credentials: true,
  });

  // Reject unknown / invalid input at the boundary; never trust the client.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  const port = Number(config.get('PORT') ?? 3001);
  await app.listen(port);
  Logger.log(`Vaka API listening on http://localhost:${port}/api`, 'Bootstrap');
}

void bootstrap();
