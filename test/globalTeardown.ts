import * as fs from 'node:fs';
import * as path from 'node:path';

// eslint-disable-next-line @typescript-eslint/require-await
export default async () => {
  const sqlitePath = path.resolve(process.cwd(), 'prisma/dev-test.db');
  if (fs.existsSync(sqlitePath)) {
    try {
      fs.unlinkSync(sqlitePath);
    } catch {
      console.error('Error deleting SQLite file');
    }
  }
};
