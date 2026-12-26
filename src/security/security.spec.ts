import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import * as twilio from 'twilio';
import { ColdStartService } from '../voice/cold-start.service';
import { CallStatusService } from '../voice/services/call-status.service';
import { TranscriptService } from '../voice/services/transcript.service';
import { VoiceController } from '../voice/voice.controller';
import { VoiceService } from '../voice/voice.service';
import { isValidStreamToken, signStream } from './stream-token';

describe('live mode access control', () => {
  let app: INestApplication;
  const initiateCall = jest.fn().mockResolvedValue('call-1');

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [VoiceController],
      providers: [
        {
          provide: VoiceService,
          useValue: {
            initiateCall,
            getHospitalFromCall: jest.fn(),
            generateAnswerTwiML: jest.fn().mockReturnValue('<Response/>'),
          },
        },
        { provide: ColdStartService, useValue: {} },
        { provide: CallStatusService, useValue: {} },
        { provide: TranscriptService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    initiateCall.mockClear();
    process.env.API_ACCESS_KEY = 'test-key';
    process.env.TWILIO_AUTH_TOKEN = 'test-token';
    process.env.PUBLIC_URL = 'https://voice.example';
  });

  const start = (key?: string, to = '+15551234567') => {
    const req = request(app.getHttpServer()).post('/calls/start');
    if (key) req.set('x-api-key', key);
    return req.send({ to });
  };

  it('refuses to start a call without the access key', async () => {
    await start().expect(401);
    await start('wrong').expect(401);
    expect(initiateCall).not.toHaveBeenCalled();
  });

  it('stays closed when no access key is configured', async () => {
    delete process.env.API_ACCESS_KEY;
    await start('anything').expect(503);
  });

  it('starts a call with the key and a valid number', async () => {
    await start('test-key', 'not-a-number').expect(400);
    await start('test-key').expect(201);
    expect(initiateCall).toHaveBeenCalledTimes(1);
  });

  it('protects call data', async () => {
    await request(app.getHttpServer()).get('/calls').expect(401);
    await request(app.getHttpServer()).get('/calls/x/transcript').expect(401);
    await request(app.getHttpServer()).get('/calls/x/contacts').expect(401);
  });

  it('accepts only webhooks signed by Twilio', async () => {
    const body = { CallSid: 'CA123' };
    const signature = twilio.getExpectedTwilioSignature(
      'test-token',
      'https://voice.example/voice/answer',
      body,
    );
    const answer = () => request(app.getHttpServer()).post('/voice/answer').type('form');

    await answer().send(body).expect(403);
    await answer().set('x-twilio-signature', 'forged').send(body).expect(403);
    await answer().set('x-twilio-signature', signature).send(body).expect(200);
  });

  it('accepts only stream tokens made for that call', () => {
    expect(isValidStreamToken('CA123', signStream('CA123'))).toBe(true);
    expect(isValidStreamToken('CA999', signStream('CA123'))).toBe(false);
    expect(isValidStreamToken('CA123', undefined)).toBe(false);
  });
});
