import { Test, TestingModule } from '@nestjs/testing';
import { VoiceController } from './voice.controller';
import { VoiceService } from './voice.service';

describe('VoiceController', () => {
  let controller: VoiceController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [VoiceController],
      providers: [
        {
          provide: VoiceService,
          useValue: {
            generateAnswerTwiML: jest.fn(),
          },
        },
      ],
    }).compile();

    controller = module.get<VoiceController>(VoiceController);
  });

  describe('GET /healthz', () => {
    it('should return 200 with JSON response', () => {
      const result = controller.getHealth();

      expect(result).toHaveProperty('ok', true);
      expect(result).toHaveProperty('ts');
      expect(new Date(result.ts)).toBeInstanceOf(Date);
    });

    it('should return UTC ISO timestamp', () => {
      const result = controller.getHealth();
      const tsRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

      expect(result.ts).toMatch(tsRegex);
    });
  });
});
