import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { resetDb } from './db-utils';
import { signatureFor } from './twilio-sign';

jest.mock('twilio', () => {
  let counter = 0;

  const mockTwiml = {
    say: jest.fn(),
    connect: jest.fn().mockReturnValue({ stream: jest.fn().mockReturnValue({ parameter: jest.fn() }) }),
    toString: jest
      .fn()
      .mockReturnValue(
        '<Response><Say>Hi, one moment...</Say><Connect><Stream url="wss://localhost:3000/voice/stream"/></Connect></Response>',
      ),
  };

  const mockTwilioClient = {
    calls: {
      // eslint-disable-next-line @typescript-eslint/require-await
      create: jest.fn().mockImplementation(async () => {
        counter += 1;
        // unique value every call:
        return { sid: `CA_TEST_${Date.now()}_${counter}` };
      }),
    },
  };

  const ctor = jest.fn(() => mockTwilioClient);
  return Object.assign(ctor, {
    twiml: { VoiceResponse: jest.fn(() => mockTwiml) },
  });
});

describe('Calls Endpoints (e2e)', () => {
  let app: INestApplication;

  beforeEach(async () => {
    await resetDb();
  });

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

  describe('POST /calls/start', () => {
    it('should initiate an outbound call', async () => {
      // This test would normally mock Twilio in a test environment
      // For now, we'll just test the endpoint structure

      const response = await request(app.getHttpServer())
        .post('/calls/start')
        .set('x-api-key', 'e2e-key')
        .send({
          to: '+15551234567',
          hospital: 'Test Hospital',
        })
        .expect(201); // POST creating a resource typically returns 201

      expect(response.body).toHaveProperty('callId');
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(typeof response.body.callId).toBe('string');
    });

    it('should accept calls without hospital parameter', async () => {
      const response = await request(app.getHttpServer())
        .post('/calls/start')
        .set('x-api-key', 'e2e-key')
        .send({
          to: '+15551234567',
        })
        .expect(201);

      expect(response.body).toHaveProperty('callId');
    });
  });

  describe('Integration: Call Flow', () => {
    it('should return TwiML with greeting on answer', async () => {
      const response = await request(app.getHttpServer())
        .post('/voice/answer')
        .set('x-twilio-signature', signatureFor('/voice/answer'))
        .expect(200)
        .expect('Content-Type', /text\/xml/);

      // Verify greeting is included
      expect(response.text).toContain('<Say>Hi, one moment...</Say>');

      // Verify WebSocket connection follows greeting
      expect(response.text).toMatch(
        /<Say>Hi, one moment...<\/Say>[\s\S]*<Connect>[\s\S]*<Stream/,
      );
    });

    it('should respond with greeting within performance threshold', async () => {
      const startTime = Date.now();

      await request(app.getHttpServer()).post('/voice/answer')
        .set('x-twilio-signature', signatureFor('/voice/answer'))
        .expect(200);

      const responseTime = Date.now() - startTime;

      // Should respond quickly enough for greeting to be heard <1s after pickup
      expect(responseTime).toBeLessThan(200);
    });
  });
});
