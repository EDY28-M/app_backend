import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { buildSourcePools } from './data-sources';
import { ImageValidator } from './image-validator';
import { BusinessCode, ProfileKey, ReportPayload, SourceProduct, StoreSummary } from './types';
import {
  deterministicPrice,
  inferKind,
  inferProfile,
  isGenericName,
  isGenericSlug,
  isPlaceholderImage,
  isWeakDescription,
  pickOffer,
  pickRotated,
  profileDescription,
  profilePriceRange,
  uniqueSlug,
} from './utils';

loadEnv();

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL no está definido en el entorno.');
}

const dbPool = new Pool({
  connectionString: databaseUrl,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

const prisma = new PrismaClient({
  adapter: new PrismaPg(dbPool),
});

interface AuditSnapshot {
  activeStores: number;
  catalogItems: number;
  genericNames: number;
  placeholderImages: number;
  invalidCatalogCore: number;
  invalidBranchCore: number;
}

interface ParsedArgs {
  dryRun: boolean;
  outputDir: string;
  storeNameLike: string | null;
  forceRefresh: boolean;
}

interface PlannedCatalogUpdate {
  id: string;
  data: Prisma.catalog_itemsUpdateInput;
  storeName: string;
  oldImageUrl: string | null;
  newImageUrl: string;
  imageChanged: boolean;
  correctedCore: boolean;
}

interface PlannedBranchUpdate {
  id: string;
  data: Prisma.branch_catalog_itemsUpdateInput;
  correctedBranch: boolean;
}

function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const forceRefresh = args.includes('--force-refresh');

  const outputDirArg = args.find((arg) => arg.startsWith('--output-dir='));
  const storeNameArg = args.find((arg) => arg.startsWith('--store-like='));

  return {
    dryRun,
    outputDir: outputDirArg
      ? resolve(outputDirArg.split('=').slice(1).join('='))
      : resolve(process.cwd(), 'reports', 'catalog-refresh'),
    storeNameLike: storeNameArg ? storeNameArg.split('=').slice(1).join('=').trim() : null,
    forceRefresh,
  };
}

function numberValue(decimalLike: Prisma.Decimal | number | null | undefined): number {
  if (decimalLike === null || decimalLike === undefined) return 0;
  if (typeof decimalLike === 'number') return decimalLike;
  return Number(decimalLike.toString());
}

async function readAuditSnapshot(client: PrismaClient): Promise<AuditSnapshot> {
  const result = await client.$queryRaw<
    Array<{
      active_stores: bigint;
      catalog_items: bigint;
      generic_names: bigint;
      placeholder_images: bigint;
      invalid_catalog_core: bigint;
      invalid_branch_core: bigint;
    }>
  >`
    WITH active_store_ids AS (
      SELECT id FROM stores WHERE status = 'active'
    ),
    active_catalog AS (
      SELECT ci.*
      FROM catalog_items ci
      WHERE ci.store_id IN (SELECT id FROM active_store_ids)
    ),
    active_branch AS (
      SELECT bci.*
      FROM branch_catalog_items bci
      JOIN active_catalog ci ON ci.id = bci.catalog_item_id
    )
    SELECT
      (SELECT COUNT(*)::bigint FROM active_store_ids) AS active_stores,
      (SELECT COUNT(*)::bigint FROM active_catalog) AS catalog_items,
      (SELECT COUNT(*)::bigint FROM active_catalog WHERE name ~* '(producto\\s*\\d+|item\\s*\\d+)') AS generic_names,
      (SELECT COUNT(*)::bigint FROM active_catalog WHERE image_url ~* '(placehold|picsum|dummyimage|placeholder|lorempixel|loremflickr|via\\.placeholder)') AS placeholder_images,
      (SELECT COUNT(*)::bigint FROM active_catalog WHERE base_price_amount <= 0 OR is_active = false) AS invalid_catalog_core,
      (SELECT COUNT(*)::bigint FROM active_branch WHERE price_amount <= 0 OR is_available = false) AS invalid_branch_core;
  `;

  const row = result[0];
  return {
    activeStores: Number(row.active_stores),
    catalogItems: Number(row.catalog_items),
    genericNames: Number(row.generic_names),
    placeholderImages: Number(row.placeholder_images),
    invalidCatalogCore: Number(row.invalid_catalog_core),
    invalidBranchCore: Number(row.invalid_branch_core),
  };
}

async function fetchActiveStores(client: PrismaClient, storeNameLike: string | null) {
  return client.stores.findMany({
    where: {
      status: 'active',
      ...(storeNameLike
        ? {
            name: {
              contains: storeNameLike,
              mode: 'insensitive',
            },
          }
        : {}),
    },
    include: {
      business_categories: {
        select: {
          code: true,
          name: true,
        },
      },
      catalog_categories: {
        select: {
          id: true,
          name: true,
          slug: true,
          sort_order: true,
          is_active: true,
        },
      },
      catalog_items: {
        include: {
          catalog_categories: {
            select: {
              id: true,
              name: true,
              slug: true,
            },
          },
          branch_catalog_items: {
            select: {
              id: true,
              price_amount: true,
              is_available: true,
            },
          },
        },
        orderBy: [{ category_id: 'asc' }, { id: 'asc' }],
      },
    },
  });
}

function shouldModernizeEntireStore(
  items: Array<{ name: string; image_url: string | null }>,
): boolean {
  if (items.length === 0) return false;

  const genericCount = items.filter((item) => isGenericName(item.name)).length;
  const placeholderCount = items.filter((item) => isPlaceholderImage(item.image_url)).length;

  const genericRatio = genericCount / items.length;
  const placeholderRatio = placeholderCount / items.length;

  return genericRatio >= 0.5 || placeholderRatio >= 0.5;
}

function productNeedsFix(item: {
  name: string;
  slug: string;
  description: string | null;
  image_url: string | null;
  base_price_amount: Prisma.Decimal;
  is_active: boolean;
}): boolean {
  return (
    isGenericName(item.name) ||
    isGenericSlug(item.slug) ||
    isWeakDescription(item.description) ||
    isPlaceholderImage(item.image_url) ||
    numberValue(item.base_price_amount) <= 0 ||
    item.is_active === false
  );
}

function makeMarkdownSummary(report: ReportPayload): string {
  const lines: string[] = [];

  lines.push(`# Reporte de profesionalización de catálogo`);
  lines.push('');
  lines.push(`- Inicio: ${report.startedAt}`);
  lines.push(`- Fin: ${report.finishedAt}`);
  lines.push(`- Dry run: ${report.dryRun ? 'sí' : 'no'}`);
  lines.push('');

  lines.push('## Métricas globales');
  lines.push('');
  lines.push('| Métrica | Valor |');
  lines.push('|---|---:|');
  lines.push(`| Tiendas activas | ${report.totals.activeStores} |`);
  lines.push(`| Productos escaneados | ${report.totals.catalogItemsScanned} |`);
  lines.push(`| Productos actualizados | ${report.totals.catalogItemsUpdated} |`);
  lines.push(`| Imágenes verificadas | ${report.totals.imageUrlsVerified} |`);
  lines.push(`| Imágenes inválidas (fuente) | ${report.totals.imageUrlsInvalid} |`);
  lines.push(`| Imágenes reemplazadas | ${report.totals.imagesReplaced} |`);
  lines.push(`| Correcciones de catálogo (precio/activo) | ${report.totals.correctedCatalogCore} |`);
  lines.push(`| Correcciones de sucursal (precio/disponible) | ${report.totals.correctedBranchCore} |`);
  lines.push(`| Nombres genéricos (antes) | ${report.totals.genericNamesBefore} |`);
  lines.push(`| Nombres genéricos (después) | ${report.totals.genericNamesAfter} |`);
  lines.push(`| Placeholders (antes) | ${report.totals.placeholderImagesBefore} |`);
  lines.push(`| Placeholders (después) | ${report.totals.placeholderImagesAfter} |`);
  lines.push(`| URLs válidas en muestra de 100 | ${report.totals.sampleImageValidation.valid} / ${report.totals.sampleImageValidation.sampleSize} (${(report.totals.sampleImageValidation.validRatio * 100).toFixed(2)}%) |`);
  lines.push('');

  lines.push('## Resumen por tienda');
  lines.push('');
  lines.push('| Tienda | Rubro | Items | Actualizados | Imágenes reemplazadas | Core corregido | Branch corregido |');
  lines.push('|---|---|---:|---:|---:|---:|---:|');
  for (const store of report.stores) {
    lines.push(
      `| ${store.storeName} | ${store.businessCode} | ${store.totalItems} | ${store.updatedItems} | ${store.imageReplacements} | ${store.correctedCoreFields} | ${store.correctedBranchFields} |`,
    );
  }
  lines.push('');

  lines.push('## Top 20 de muestra por rubro');
  lines.push('');
  lines.push('| Rubro | Tienda | Producto | Marca | Categoría | Precio |');
  lines.push('|---|---|---|---|---|---:|');
  for (const row of report.topSamplesByBusiness) {
    lines.push(
      `| ${row.businessCode} | ${row.storeName} | ${row.itemName} | ${row.brand ?? '-'} | ${row.categoryName ?? '-'} | ${row.price.toFixed(2)} |`,
    );
  }

  return lines.join('\n');
}

async function sampleImageValidation(
  client: PrismaClient,
  validator: ImageValidator,
): Promise<{ sampleSize: number; valid: number; invalid: number; validRatio: number }> {
  const rows = await client.$queryRaw<Array<{ image_url: string }>>`
    SELECT ranked.image_url
    FROM (
      SELECT DISTINCT
        ci.image_url,
        md5(ci.image_url) AS hash_key
      FROM catalog_items ci
      JOIN stores s ON s.id = ci.store_id
      WHERE s.status = 'active'
        AND ci.image_url IS NOT NULL
        AND btrim(ci.image_url) <> ''
    ) ranked
    ORDER BY ranked.hash_key
    LIMIT 100;
  `;

  const urls = rows.map((r) => r.image_url);
  const validations = await validator.validateMany(urls);
  const valid = validations.filter((v) => v.ok).length;
  const invalid = validations.length - valid;
  const ratio = validations.length > 0 ? valid / validations.length : 0;

  return {
    sampleSize: validations.length,
    valid,
    invalid,
    validRatio: Number(ratio.toFixed(4)),
  };
}

async function collectTopSamples(client: PrismaClient) {
  const rows = await client.$queryRaw<
    Array<{
      business_code: string;
      store_name: string;
      item_name: string;
      brand: string | null;
      category_name: string | null;
      image_url: string | null;
      price: Prisma.Decimal;
      rn: number;
    }>
  >`
    WITH ranked AS (
      SELECT
        bc.code AS business_code,
        s.name AS store_name,
        ci.name AS item_name,
        ci.brand,
        cc.name AS category_name,
        ci.image_url,
        ci.base_price_amount AS price,
        ROW_NUMBER() OVER (PARTITION BY bc.code ORDER BY ci.updated_at DESC, ci.name ASC) AS rn
      FROM catalog_items ci
      JOIN stores s ON s.id = ci.store_id
      JOIN business_categories bc ON bc.id = s.business_category_id
      LEFT JOIN catalog_categories cc ON cc.id = ci.category_id
      WHERE s.status = 'active'
        AND ci.is_active = true
    )
    SELECT *
    FROM ranked
    WHERE rn <= 20
    ORDER BY business_code, rn;
  `;

  return rows.map((row) => ({
    businessCode: row.business_code,
    storeName: row.store_name,
    itemName: row.item_name,
    brand: row.brand,
    categoryName: row.category_name,
    imageUrl: row.image_url,
    price: numberValue(row.price),
  }));
}

function getCandidateForProfile(
  profile: ProfileKey,
  profilePools: Record<ProfileKey, SourceProduct[]>,
  fallbackPools: SourceProduct[],
  index: number,
  seed: string,
): SourceProduct {
  const pool = profilePools[profile] ?? [];
  if (pool.length > 0) {
    return pickRotated(pool, index, seed);
  }

  if (fallbackPools.length > 0) {
    return pickRotated(fallbackPools, index, `${seed}:fallback`);
  }

  throw new Error(`No hay candidatos para el perfil ${profile}`);
}

async function applyUpdates(
  client: PrismaClient,
  catalogUpdates: PlannedCatalogUpdate[],
  branchUpdates: PlannedBranchUpdate[],
): Promise<void> {
  const chunkSize = 100;

  for (let i = 0; i < catalogUpdates.length; i += chunkSize) {
    const chunk = catalogUpdates.slice(i, i + chunkSize);
    await client.$transaction(
      chunk.map((entry) =>
        client.catalog_items.update({
          where: { id: entry.id },
          data: entry.data,
        }),
      ),
    );
  }

  for (let i = 0; i < branchUpdates.length; i += chunkSize) {
    const chunk = branchUpdates.slice(i, i + chunkSize);
    await client.$transaction(
      chunk.map((entry) =>
        client.branch_catalog_items.update({
          where: { id: entry.id },
          data: entry.data,
        }),
      ),
    );
  }
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const args = parseArgs();

  mkdirSync(args.outputDir, { recursive: true });

  const beforeAudit = await readAuditSnapshot(prisma);
  const stores = await fetchActiveStores(prisma, args.storeNameLike);

  if (stores.length === 0) {
    throw new Error('No se encontraron tiendas activas para procesar.');
  }

  console.log(`Tiendas activas encontradas: ${stores.length}`);
  console.log('Cargando fuentes públicas de productos...');

  const sourcePools = await buildSourcePools();
  const allSourceProducts = Object.values(sourcePools.byProfile).flat();
  const uniqueSourceImageUrls = Array.from(new Set(allSourceProducts.map((p) => p.imageUrl)));

  const validator = new ImageValidator({ timeoutMs: 7_000, retries: 2, concurrency: 24 });

  console.log(`Validando ${uniqueSourceImageUrls.length} URLs de imágenes de fuentes...`);
  const validations = await validator.validateMany(uniqueSourceImageUrls);
  const validSourceUrls = new Set(validations.filter((v) => v.ok).map((v) => v.url));

  const filteredPools: Record<ProfileKey, SourceProduct[]> = Object.fromEntries(
    (Object.entries(sourcePools.byProfile) as Array<[ProfileKey, SourceProduct[]]>).map(
      ([profile, products]) => [
        profile,
        products.filter((product) => validSourceUrls.has(product.imageUrl)),
      ],
    ),
  ) as Record<ProfileKey, SourceProduct[]>;

  const fallbackProducts = allSourceProducts.filter((product) => validSourceUrls.has(product.imageUrl));

  const catalogUpdates: PlannedCatalogUpdate[] = [];
  const branchUpdates: PlannedBranchUpdate[] = [];
  const storeSummaries: StoreSummary[] = [];

  const invalidImageEvents: ReportPayload['invalidImageEvents'] = [];

  let totalCatalogScanned = 0;
  let totalCoreCorrections = 0;
  let totalBranchCorrections = 0;

  for (const store of stores) {
    const businessCode = store.business_categories.code as BusinessCode;
    const updateEntireStore =
      args.forceRefresh || shouldModernizeEntireStore(store.catalog_items);

    const categoryById = new Map(
      store.catalog_categories.map((category) => [
        category.id,
        {
          id: category.id,
          name: category.name,
          slug: category.slug,
        },
      ]),
    );

    const items = [...store.catalog_items].sort((a, b) => {
      const aKey = `${a.category_id ?? ''}:${a.id}`;
      const bKey = `${b.category_id ?? ''}:${b.id}`;
      return aKey.localeCompare(bKey);
    });

    const usedSlugs = new Set(store.catalog_items.map((item) => item.slug));
    const profileIndexCounter = new Map<string, number>();

    let storeUpdatedItems = 0;
    let storeImageReplacements = 0;
    let storeCoreCorrections = 0;
    let storeBranchCorrections = 0;

    totalCatalogScanned += items.length;

    for (const item of items) {
      const mustFix = productNeedsFix(item);
      if (!updateEntireStore && !mustFix) {
        for (const branchRow of item.branch_catalog_items) {
          const currentPrice = numberValue(branchRow.price_amount);
          const needsBranchFix = currentPrice <= 0 || !branchRow.is_available;
          if (needsBranchFix) {
            const safePrice = currentPrice > 0 ? currentPrice : Math.max(1, numberValue(item.base_price_amount));
            branchUpdates.push({
              id: branchRow.id,
              data: {
                price_amount: new Prisma.Decimal(safePrice),
                is_available: true,
                updated_at: new Date(),
              },
              correctedBranch: true,
            });
            storeBranchCorrections += 1;
            totalBranchCorrections += 1;
          }
        }
        continue;
      }

      const category = item.category_id ? categoryById.get(item.category_id) : null;
      const profile = inferProfile(businessCode, category?.name ?? null, category?.slug ?? null);

      const profileKey = `${store.id}:${profile}`;
      const indexWithinProfile = profileIndexCounter.get(profileKey) ?? 0;
      profileIndexCounter.set(profileKey, indexWithinProfile + 1);

      const candidate = getCandidateForProfile(
        profile,
        filteredPools,
        fallbackProducts,
        indexWithinProfile,
        `${store.id}:${category?.slug ?? 'general'}`,
      );

      const generatedName = candidate.name.slice(0, 176);
      const newSlug = uniqueSlug(generatedName, usedSlugs);
      const description = profileDescription(profile, generatedName, candidate.brand, candidate.description);
      const kind = inferKind(profile);
      const range = profilePriceRange(profile);

      const candidatePrice =
        candidate.suggestedPrice > 0 ? candidate.suggestedPrice : deterministicPrice(item.id, range);
      const basePrice = Number(
        Math.min(range.max, Math.max(range.min, Number(candidatePrice.toFixed(2)))).toFixed(2),
      );

      const offer = pickOffer(`${item.id}:${newSlug}`, basePrice);

      const oldImageUrl = item.image_url;
      const newImageUrl = candidate.imageUrl;
      const imageChanged = oldImageUrl !== newImageUrl;
      const correctedCore = numberValue(item.base_price_amount) <= 0 || item.is_active === false;

      const data: Prisma.catalog_itemsUpdateInput = {
        name: generatedName,
        slug: newSlug,
        description,
        image_url: newImageUrl,
        brand: candidate.brand,
        item_type: kind,
        base_price_amount: new Prisma.Decimal(basePrice),
        is_active: true,
        is_on_offer: offer.isOnOffer,
        offer_price_amount: offer.offerPrice ? new Prisma.Decimal(offer.offerPrice) : null,
        updated_at: new Date(),
      };

      const hasMeaningfulChange =
        item.name !== generatedName ||
        item.slug !== newSlug ||
        (item.description ?? '') !== description ||
        (item.image_url ?? '') !== newImageUrl ||
        (item.brand ?? '') !== (candidate.brand ?? '') ||
        item.item_type !== kind ||
        numberValue(item.base_price_amount) !== basePrice ||
        item.is_active !== true ||
        item.is_on_offer !== offer.isOnOffer ||
        numberValue(item.offer_price_amount) !== (offer.offerPrice ?? 0);

      if (hasMeaningfulChange) {
        catalogUpdates.push({
          id: item.id,
          data,
          storeName: store.name,
          oldImageUrl,
          newImageUrl,
          imageChanged,
          correctedCore,
        });

        storeUpdatedItems += 1;
        if (correctedCore) {
          storeCoreCorrections += 1;
          totalCoreCorrections += 1;
        }

        if (imageChanged && isPlaceholderImage(oldImageUrl)) {
          storeImageReplacements += 1;
          invalidImageEvents.push({
            storeName: store.name,
            catalogItemId: item.id,
            oldImageUrl,
            newImageUrl,
            reason: 'placeholder_or_invalid_source_replaced',
          });
        }
      }

      for (const branchRow of item.branch_catalog_items) {
        const currentPrice = numberValue(branchRow.price_amount);
        // A refreshed base price must reach the branch, or the stale branch price fakes huge discounts.
        const baseChanged = numberValue(item.base_price_amount) !== basePrice;
        const safePrice = currentPrice > 0 && !baseChanged ? currentPrice : basePrice;
        const needsBranchFix = currentPrice !== safePrice || !branchRow.is_available;

        if (needsBranchFix) {
          branchUpdates.push({
            id: branchRow.id,
            data: {
              price_amount: new Prisma.Decimal(safePrice),
              is_available: true,
              updated_at: new Date(),
            },
            correctedBranch: true,
          });
          storeBranchCorrections += 1;
          totalBranchCorrections += 1;
        }
      }
    }

    storeSummaries.push({
      storeId: store.id,
      storeName: store.name,
      businessCode,
      totalItems: items.length,
      updatedItems: storeUpdatedItems,
      imageReplacements: storeImageReplacements,
      correctedCoreFields: storeCoreCorrections,
      correctedBranchFields: storeBranchCorrections,
    });
  }

  if (!args.dryRun) {
    console.log(
      `Aplicando ${catalogUpdates.length} updates en catalog_items y ${branchUpdates.length} en branch_catalog_items...`,
    );
    await applyUpdates(prisma, catalogUpdates, branchUpdates);
  } else {
    console.log(
      `[Dry Run] Se planificaron ${catalogUpdates.length} updates en catalog_items y ${branchUpdates.length} en branch_catalog_items.`,
    );
  }

  const afterAudit = args.dryRun ? beforeAudit : await readAuditSnapshot(prisma);
  const sampleValidation = await sampleImageValidation(prisma, validator);
  const topSamples = await collectTopSamples(prisma);

  const finishedAt = new Date().toISOString();

  const validatorStats = validator.getStats();

  const report: ReportPayload = {
    startedAt,
    finishedAt,
    dryRun: args.dryRun,
    totals: {
      activeStores: stores.length,
      catalogItemsScanned: totalCatalogScanned,
      catalogItemsUpdated: catalogUpdates.length,
      imageUrlsVerified: validatorStats.validated,
      imageUrlsInvalid: validatorStats.invalid,
      imagesReplaced: invalidImageEvents.length,
      correctedCatalogCore: totalCoreCorrections,
      correctedBranchCore: totalBranchCorrections,
      genericNamesBefore: beforeAudit.genericNames,
      genericNamesAfter: afterAudit.genericNames,
      placeholderImagesBefore: beforeAudit.placeholderImages,
      placeholderImagesAfter: afterAudit.placeholderImages,
      invalidVisibleBefore: beforeAudit.invalidCatalogCore + beforeAudit.invalidBranchCore,
      invalidVisibleAfter: afterAudit.invalidCatalogCore + afterAudit.invalidBranchCore,
      sampleImageValidation: sampleValidation,
    },
    stores: storeSummaries,
    invalidImageEvents,
    topSamplesByBusiness: topSamples,
  };

  const stamp = finishedAt.replace(/[:.]/g, '-');
  const jsonPath = resolve(args.outputDir, `catalog-refresh-report-${stamp}.json`);
  const mdPath = resolve(args.outputDir, `catalog-refresh-summary-${stamp}.md`);

  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(mdPath, `${makeMarkdownSummary(report)}\n`, 'utf8');

  console.log('\n=== Resumen global ===');
  console.table([
    {
      activeStores: report.totals.activeStores,
      scanned: report.totals.catalogItemsScanned,
      updated: report.totals.catalogItemsUpdated,
      imagesVerified: report.totals.imageUrlsVerified,
      imagesInvalid: report.totals.imageUrlsInvalid,
      imagesReplaced: report.totals.imagesReplaced,
      genericBefore: report.totals.genericNamesBefore,
      genericAfter: report.totals.genericNamesAfter,
      placeholderBefore: report.totals.placeholderImagesBefore,
      placeholderAfter: report.totals.placeholderImagesAfter,
      sampleValidRatioPct: Number((report.totals.sampleImageValidation.validRatio * 100).toFixed(2)),
    },
  ]);

  console.log('\n=== Resumen por tienda ===');
  console.table(
    report.stores.map((store) => ({
      store: store.storeName,
      business: store.businessCode,
      items: store.totalItems,
      updated: store.updatedItems,
      imagesReplaced: store.imageReplacements,
      correctedCore: store.correctedCoreFields,
      correctedBranch: store.correctedBranchFields,
    })),
  );

  console.log(`\nReporte JSON: ${jsonPath}`);
  console.log(`Reporte tabla: ${mdPath}`);
}

main()
  .catch((error) => {
    console.error('Error en actualización de catálogo:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await dbPool.end();
  });
