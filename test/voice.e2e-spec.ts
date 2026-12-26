/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { HealthzResponse } from 'src/common/interfaces';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { signatureFor } from './twilio-sign';

describe('Voice Endpoints (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule.register('live')],
    }).compile();

    app = moduleFixture.createNestApplication();

    // Configure WebSocket adapter for tests
    const { WsAdapter } = await import('@nestjs/platform-ws');
    app.useWebSocketAdapter(new WsAdapter(app));

    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('POST /voice/answer', () => {
    it('should return TwiML in less than 200ms', async () => {
      const startTime = Date.now();

      const response = await request(app.getHttpServer())
        .post('/voice/answer')
        .set('x-twilio-signature', signatureFor('/voice/answer'))
        .expect(200)
        .expect('Content-Type', /text\/xml/);

      const responseTime = Date.now() - startTime;

      expect(responseTime).toBeLessThan(200);
      expect(response.text).toContain('<Response>');
      expect(response.text).toContain('<Connect>');
      expect(response.text).toContain('<Stream');
      expect(response.text).toContain('url="wss://');
    });

    it('should return valid TwiML structure', async () => {
      const response = await request(app.getHttpServer())
        .post('/voice/answer')
        .set('x-twilio-signature', signatureFor('/voice/answer'))
        .expect(200);

      expect(response.text).toMatch(
        /<Response>[\s\S]*<Connect>[\s\S]*<Stream[\s\S]*\/voice\/stream/,
      );
    });
  });

  describe('GET /healthz', () => {
    it('should return 200 with health status', async () => {
      const response: { body: HealthzResponse } = await request(
        app.getHttpServer(),
      )
        .get('/healthz')
        .expect(200)
        .expect('Content-Type', /application\/json/);

      expect(response.body).toEqual({
        ok: true,
        ts: expect.stringMatching(
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        ),
        mode: 'live',
      });
    });
  });
});
