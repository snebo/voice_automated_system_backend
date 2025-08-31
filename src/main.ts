import { Logger, LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';

async function bootstrap() {
  // Configure log level based on environment variable
  const logLevel = (process.env.LOG_LEVEL || 'info').toLowerCase();
  let logLevels: LogLevel[];
  
  switch (logLevel) {
    case 'debug':
      logLevels = ['error', 'warn', 'log', 'debug', 'verbose'];
      break;
    case 'verbose':
      logLevels = ['error', 'warn', 'log', 'verbose'];
      break;
    case 'warn':
      logLevels = ['error', 'warn'];
      break;
    case 'error':
      logLevels = ['error'];
      break;
    default: // 'info'
      logLevels = ['error', 'warn', 'log'];
  }

  const logger = new Logger('Bootstrap');
  logger.log('Starting backend...');
  logger.log(`Log level set to: ${logLevel} (${logLevels.join(', ')})`);

  const app = await NestFactory.create(AppModule, {
    logger: logLevels,
  });
  
  // Enable CORS for frontend development and production
  const corsOrigins = ['http://localhost:3001', 'http://localhost:3000'];
  
  // Add production frontend URL if specified
  const frontendUrl = process.env.FRONTEND_URL;
  if (frontendUrl) {
    corsOrigins.push(frontendUrl);
  }
  
  // Add any additional allowed origins from environment
  const allowedOrigins = process.env.ALLOWED_ORIGINS;
  if (allowedOrigins) {
    corsOrigins.push(...allowedOrigins.split(',').map(origin => origin.trim()));
  }
  
  app.enableCors({
    origin: process.env.CORS_ORIGIN === '*' ? true : corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });
  
  app.useWebSocketAdapter(new WsAdapter(app));
  await app.listen(process.env.PORT ?? 3000);
  const url = await app.getUrl();

  logger.log(`app listening on ${url}`);
  logger.log(
    `websocket endpoint: ws://localhost:${process.env.PORT}/voice/stream`,
  );
}
bootstrap();
