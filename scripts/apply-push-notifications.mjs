import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';

const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const {
    rows: [target],
  } = await client.query(
    'SELECT current_database() AS db, inet_server_addr()::text AS host',
  );
  const local = ['127.0.0.1', '127.0.0.1/32', '::1', '::1/128', null].includes(
    target.host,
  );
  if (
    (!local || target.db !== 'applicationfood') &&
    process.env.CONFIRM_PUSH_NOTIFICATIONS !== target.db
  ) {
    throw new Error(
      'Target database not confirmed; set CONFIRM_PUSH_NOTIFICATIONS to its exact database name after backup and review',
    );
  }
  const sql = await readFile(
    new URL(
      '../prisma/migrations/20261209010000_push_notifications/migration.sql',
      import.meta.url,
    ),
    'utf8',
  );
  await client.query('BEGIN');
  await client.query(sql);
  await client.query('COMMIT');
  console.log(`Push notifications migration applied: ${target.db}`);
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
