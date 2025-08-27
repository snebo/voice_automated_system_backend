import { PrismaClient } from '@prisma/client';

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
