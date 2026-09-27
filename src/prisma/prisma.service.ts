import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      // Prisma 7 + @prisma/adapter-pg send Date values as naive UTC
      // timestamps. Without this, Postgres interprets them using the
      // server's TimeZone (America/Lima) and shifts every written
      // timestamp by +5h. Forcing the session to UTC makes the stored
      // instants correct (see order_status_history / orders.created_at).
      options: '-c timezone=UTC',
    });
    const adapter = new PrismaPg(pool);
    super({ adapter });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
