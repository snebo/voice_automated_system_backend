import { Test, TestingModule } from '@nestjs/testing';
import { ColdStartService } from './cold-start.service';
import { RedisService } from './redis.service';
import { CallStatusService } from './services/call-status.service';
import { VoiceService } from './voice.service';

const mockTwiml = {
  say: jest.fn(),
  connect: jest.fn().mockReturnValue({
    stream: jest.fn().mockReturnValue({ parameter: jest.fn() }),
  }),
  toString: jest
    .fn()
    .mockReturnValue(
      '<Response><Say>Hi, one moment...</Say><Connect><Stream url="wss://localhost:3000/voice/stream"/></Connect></Response>',
    ),
};

const mockTwilioClient = {
  calls: {
    create: jest.fn().mockResolvedValue({
      sid: 'CA123456',
    }),
  },
};

jest.mock('twilio', () => {
  const ctor = jest.fn(() => mockTwilioClient);
  return Object.assign(ctor, {
    twiml: {
      VoiceResponse: jest.fn(() => mockTwiml),
    },
  });
});

describe('VoiceService', () => {
  let service: VoiceService;
  let mockPrismaClient: any;

  beforeEach(async () => {
    mockPrismaClient = {
      call: {
        create: jest.fn().mockResolvedValue({
          id: 'test-call-id',
          twilioCallSid: 'CA123456',
        }),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VoiceService,
        { provide: RedisService, useValue: { setex: jest.fn() } },
        {
          provide: CallStatusService,
          useValue: { initializeCallStatus: jest.fn() },
        },
        {
          provide: ColdStartService,
          useValue: {
            getPrismaClient: jest.fn().mockReturnValue(mockPrismaClient),
          },
        },
      ],
    }).compile();

    service = module.get<VoiceService>(VoiceService);
  });

  describe('initiateCall', () => {
    it('should create call without machine detection', async () => {
      process.env.TWILIO_PHONE_NUMBER = '+15551234567';
      process.env.PUBLIC_URL = 'https://example.com';

      await service.initiateCall('+15559876543', 'Test Hospital');

      expect(mockTwilioClient.calls.create).toHaveBeenCalledWith({
        to: '+15559876543',
        from: '+15551234567',
        url: 'https://example.com/voice/answer',
        statusCallback: 'https://example.com/voice/status',
        statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
        machineDetection: 'Disable',
      });
    });

    it('should store call record in database', async () => {
      process.env.TWILIO_PHONE_NUMBER = '+15551234567';

      const result = await service.initiateCall(
        '+15559876543',
        'Test Hospital',
      );

      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(mockPrismaClient.call.create).toHaveBeenCalledWith({
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        data: expect.objectContaining({
          twilioCallSid: 'CA123456',
          from: '+15551234567',
          to: '+15559876543',
          businessName: 'Test Hospital',
          status: 'QUEUED',
        }),
      });

      expect(result).toBe('test-call-id');
    });
  });

  describe('generateAnswerTwiML', () => {
    it('should include Say greeting in TwiML', () => {
      const twiml = service.generateAnswerTwiML();

      expect(twiml).toContain('<Say>Hi, one moment...</Say>');
      expect(twiml).toContain('<Connect>');
      expect(twiml).toContain('<Stream');
      expect(twiml).toContain('url="wss://');
    });
  });
});
