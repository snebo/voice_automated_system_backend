import { PrismaClient } from '@prisma/client';
export const prisma = new PrismaClient();

export async function resetDb() {
  // Postgres: wipe data and reset autoincrement/ids
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "Call" RESTART IDENTITY CASCADE;',
  );
}

afterAll(async () => {
  console.log('Disconnecting Prisma client...');
  await prisma.$disconnect();
});
