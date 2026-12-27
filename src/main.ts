import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { cleanupOpenApiDoc, ZodValidationPipe } from 'nestjs-zod';
import { AppModule } from './app.module';
import { parseTrustProxy } from './config/env.schema';

async function bootstrap() {

  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const configService = app.get(ConfigService);

  const port = configService.get<number>('PORT', 3000);
  const apiPrefix = configService.get<string>('API_PREFIX', 'api/v1');
  const trustProxy = parseTrustProxy(
    configService.get<string>('TRUST_PROXY', 'false'),
  );

  app.set('trust proxy', trustProxy);

  // app.setGlobalPrefix(apiPrefix, {exclude: [':code']});
  // Global prefix is managed explicitly on API controllers to avoid route collisions with root redirects (/:code)
  app.useGlobalPipes(new ZodValidationPipe());

  const allowedOrigins = configService
    .get<string>('CORS_ORIGIN', 'http://localhost:4321')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
  });

  const swaggerConfig = new DocumentBuilder()
    .setTitle('URL Shortener and Analytics API')
    .setDescription('Production like URL Shortener, Analytics and Redirect Service')
    .setVersion('1.0.0')
    .addBearerAuth()
    .addApiKey({type: 'apiKey', name: 'x-api-key', in: 'header'}, 'api-key')
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, cleanupOpenApiDoc(document));

  await app.listen(port);
  // console.log(`🚀 Application running on: http://localhost:${port}/${apiPrefix}`);
  // console.log(`🚀 Application running on: http://localhost:${port}/`);

  // console.log(`📚 Swagger documentation: http://localhost:${port}/docs`);

  console.log(`🚀 Application API running on: http://localhost:${port}/${apiPrefix}`);
  console.log(`🔗 Short link redirects on: http://localhost:${port}/:code`);
  console.log(`📚 Swagger documentation: http://localhost:${port}/docs`);

}
bootstrap();
