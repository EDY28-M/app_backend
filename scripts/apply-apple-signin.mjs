import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';

const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const sql = await readFile(
    new URL(
      '../prisma/migrations/20261214010000_apple_signin/migration.sql',
      import.meta.url,
    ),
    'utf8',
  );
  // ALTER TYPE ... ADD VALUE cannot run inside a multi-statement transaction
  // in older PostgreSQL modes when paired with dependent statements; execute
  // each statement cleanly in order.
  for (const stmt of sql
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)) {
    await client.query(stmt);
  }
  console.log('Apple Sign-In schema migration applied.');
} finally {
  await client.end();
}
