import { PrismaClient } from '@prisma/client';

process.env.APP_MODE = 'live';
process.env.API_ACCESS_KEY = 'e2e-key';
process.env.TWILIO_AUTH_TOKEN = 'e2e-token';
process.env.PUBLIC_URL = 'http://localhost:3000';

afterAll(async () => {
  // best-effort disconnect if any Prisma client leaked
  try {
    console.log('Disconnecting Prisma client...');
    const prisma = new PrismaClient();
    await prisma.$disconnect();
  } catch {
    console.error('Error disconnecting Prisma client');
  }
});
