import { PrismaClient, CallStatus, SpeakerRole } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('Starting database seed...');

  const dummyCall = await prisma.call.create({
    data: {
      twilioCallSid: 'CA' + Math.random().toString(36).substring(2, 15),
      from: '+15551234567',
      to: '+15559876543',
      status: CallStatus.COMPLETED,
      answeredAt: new Date(Date.now() - 3600000),
      endedAt: new Date(),
      duration: 3600,
      transcriptTurns: {
        create: [
          {
            seq: 1,
            role: SpeakerRole.HUMAN,
            text: 'Hello, I need help with my order',
            startedAt: new Date(Date.now() - 3500000),
            endedAt: new Date(Date.now() - 3480000),
          },
          {
            seq: 2,
            role: SpeakerRole.ASSISTANT,
            text: 'I can help you with that. What seems to be the issue?',
            startedAt: new Date(Date.now() - 3470000),
            endedAt: new Date(Date.now() - 3450000),
          },
          {
            seq: 3,
            role: SpeakerRole.IVR,
            text: 'For billing inquiries, press 1. For technical support, press 2.',
            meta: { source: 'prompt_capture' },
          },
          {
            seq: 4,
            role: SpeakerRole.SYSTEM,
            text: 'Call transferred to billing department',
            meta: { transferType: 'billing', department: 'billing' },
          },
        ],
      },
    },
    include: {
      transcriptTurns: true,
    },
  });

  console.log('Created dummy call:', dummyCall.id);
  console.log('Database seed completed!');
}

main()
  .catch((e) => {
    console.error('Seed error:', e);
    process.exit(1);
  })
  .finally(() => {
    prisma.$disconnect().catch((e: any) => {
      console.error('Error disconnecting Prisma:', e);
    });
  });
