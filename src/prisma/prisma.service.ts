import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);
  private readonly pool: Pool;

  constructor() {
    const parsedMax = Number(process.env.DB_POOL_MAX);
    const max =
      Number.isSafeInteger(parsedMax) && parsedMax > 0 ? parsedMax : 20;

    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      // Prisma 7 + @prisma/adapter-pg send Date values as naive UTC
      // timestamps. Without this, Postgres interprets them using the
      // server's TimeZone (America/Lima) and shifts every written
      // timestamp by +5h. Forcing the session to UTC makes the stored
      // instants correct (see order_status_history / orders.created_at).
      // statement_timeout prevents runaway queries from pinning pool slots.
      options: '-c timezone=UTC -c statement_timeout=15000',
    });
    const adapter = new PrismaPg(pool, { disposeExternalPool: true });
    super({ adapter });
    this.pool = pool;
    this.pool.on('error', (err) => {
      this.logger.error('Unexpected PostgreSQL pool error', err);
    });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
