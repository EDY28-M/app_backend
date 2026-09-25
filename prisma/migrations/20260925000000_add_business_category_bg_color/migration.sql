-- bg_color already existed on the live database (added outside Prisma at some
-- point) but was missing from schema.prisma, so Prisma silently dropped it on
-- every write — frontedweb_admin's Categories.tsx color picker never persisted
-- anything. This migration documents the real column so `prisma migrate deploy`
-- stays accurate; it is a no-op against this database.
ALTER TABLE "business_categories" ADD COLUMN IF NOT EXISTS "bg_color" VARCHAR(20);
