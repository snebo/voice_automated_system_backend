import { config as dotenvConfig } from 'dotenv';
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

// eslint-disable-next-line @typescript-eslint/require-await
export default async () => {
  // Load .env.test before prisma commands
  const envTestPath = path.resolve(process.cwd(), '.env.test');
  if (fs.existsSync(envTestPath)) {
    dotenvConfig({ path: envTestPath });
  }

  // Ensure directory exists
  const dbDir = path.resolve(process.cwd(), 'prisma');
  if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir);

  // Push schema to the test DB (fast, no migrations needed)
  execSync('npx prisma db push', { stdio: 'inherit' });
};
