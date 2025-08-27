import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('Starting database seed...');

  const dummyCall = await prisma.call.create({
    data: {
      twilioCallSid: 'CA' + Math.random().toString(36).substring(2, 15),
      from: '+15551234567',
      to: '+15559876543',
      status: 'completed',
      answeredAt: new Date(Date.now() - 3600000),
      endedAt: new Date(),
      duration: 3600,
      transcripts: {
        create: [
          {
            role: 'user',
            content: 'Hello, how can I help you?',
            timestamp: new Date(Date.now() - 3500000),
          },
          {
            role: 'assistant',
            content: 'I need help with my order',
            timestamp: new Date(Date.now() - 3400000),
          },
        ],
      },
    },
    include: {
      transcripts: true,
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
