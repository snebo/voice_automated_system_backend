import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  logger.log('Starting backend...');

  const app = await NestFactory.create(AppModule);
  app.useWebSocketAdapter(new WsAdapter(app));
  await app.listen(process.env.PORT ?? 3000);
  const url = await app.getUrl();

  logger.log(`app listening on ${url}`);
  logger.log(
    `websocket endpoint: ws://localhost:${process.env.PORT}/voice/stream`,
  );
}
bootstrap();
