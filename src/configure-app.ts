import { INestApplication, ValidationPipe } from '@nestjs/common';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import helmet from 'helmet';

export function configureApp(app: INestApplication): void {
  const rawHops = process.env.TRUST_PROXY_HOPS;
  const parsedHops = rawHops !== undefined ? Number(rawHops) : 1;
  const trustProxyHops =
    Number.isInteger(parsedHops) && parsedHops >= 0 ? parsedHops : 1;
  const instance = app.getHttpAdapter()?.getInstance?.() as
    | { set?: (key: string, value: unknown) => void }
    | undefined;
  instance?.set?.('trust proxy', trustProxyHops);

  if (process.env.NODE_ENV === 'production') {
    app.use(helmet());
    const origins = (process.env.CORS_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
    app.enableCors({ origin: origins });
  } else {
    app.use(
      helmet({ contentSecurityPolicy: false, strictTransportSecurity: false }),
    );
    app.enableCors();
  }
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new TransformInterceptor());
}
