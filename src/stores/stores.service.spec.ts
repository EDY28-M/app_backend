import { PrismaService } from '../prisma/prisma.service';
import { StoresService } from './stores.service';

function makeCatalogRow(index: number) {
  return {
    id: `item-${index}`,
    name: `Product ${index}`,
    description: `Description ${index}`,
    image_url: `https://example.com/${index}.jpg`,
    store_id: `store-${index % 5}`,
    is_on_offer: index % 2 === 0,
    offer_price_amount: index % 2 === 0 ? 15 : null,
    brand: index % 3 === 0 ? 'FastBrand' : null,
    stores: {
      name: `Store ${index % 5}`,
      business_categories: { name: 'Comida' },
    },
    catalog_categories: { name: 'Platos' },
    branch_catalog_items: [
      {
        id: `bci-${index}`,
        branch_id: `branch-${index % 5}`,
        variant_id: null,
        price_amount: 20,
        catalog_item_variants: null,
      },
    ],
  };
}

describe('StoresService.getSearchIndex', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns complete=true, caches for 60s, and coalesces concurrent calls', async () => {
    const findMany = jest.fn().mockResolvedValue([makeCatalogRow(1)]);
    const prisma = { catalog_items: { findMany } } as unknown as PrismaService;
    const service = new StoresService(prisma);

    const [first, second] = await Promise.all([
      service.getSearchIndex(),
      service.getSearchIndex(),
    ]);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 2501 }),
    );
    expect(first.complete).toBe(true);
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({
      id: 'item-1',
      name: 'Product 1',
      store_name: 'Store 1',
      category_name: 'Comida',
      catalog_category_name: 'Platos',
      branch_catalog_item_id: 'bci-1',
      base_price_amount: 20,
      price: 20,
      effective_price: 20,
    });
    expect(second).toBe(first);

    // Subsequent call within TTL uses cache without querying Prisma again.
    const cached = await service.getSearchIndex();
    expect(cached).toBe(first);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('sets complete=false and slices to 2500 when more than 2500 rows exist', async () => {
    const rows = Array.from({ length: 2501 }, (_, i) => makeCatalogRow(i));
    const findMany = jest.fn().mockResolvedValue(rows);
    const prisma = { catalog_items: { findMany } } as unknown as PrismaService;
    const service = new StoresService(prisma);

    const result = await service.getSearchIndex();

    expect(result.complete).toBe(false);
    expect(result.items).toHaveLength(2500);
    expect(result.items[0].id).toBe('item-0');
    expect(result.items[2499].id).toBe('item-2499');
  });
});

describe('StoresService.findPopularProducts', () => {
  const item = (s: number, i: number, branchPrice?: number) => ({
    id: `s${s}-i${i}`,
    name: `P${i}`,
    image_url: null,
    description: null,
    base_price_amount: 10,
    offer_price_amount: null,
    is_on_offer: false,
    branch_catalog_items: [
      {
        id: `b${s}-${i}`,
        branch_id: `br${s}`,
        ...(branchPrice !== undefined ? { price_amount: branchPrice } : {}),
      },
    ],
  });
  const stores = Array.from({ length: 10 }, (_, s) => ({
    id: `store-${s}`,
    name: `Store ${s}`,
    catalog_items: Array.from({ length: 15 }, (_, i) => item(s, i, 12 + s)),
  }));

  function serviceWith(findMany: jest.Mock) {
    return new StoresService({
      stores: { findMany },
    } as unknown as PrismaService);
  }

  it('keeps the legacy interleaved list capped at limit in round-robin order', async () => {
    const findMany = jest.fn().mockResolvedValue(stores);
    const result = await serviceWith(findMany).findPopularProducts(20);
    expect(result).toHaveLength(20);
    // First 10 items are index 0 from store-0..store-9, next 10 are index 1.
    expect(result.slice(0, 10).map((p) => p.id)).toEqual(
      Array.from({ length: 10 }, (_, s) => `s${s}-i0`),
    );
    expect(result.slice(10, 20).map((p) => p.id)).toEqual(
      Array.from({ length: 10 }, (_, s) => `s${s}-i1`),
    );
  });

  it('returns every per-store product in round-robin order when per_store is given', async () => {
    const findMany = jest.fn().mockResolvedValue(stores);
    const result = await serviceWith(findMany).findPopularProducts(20, 15);
    const query = findMany.mock.calls[0][0];
    expect(query.take).toBe(20);
    expect(query.select.catalog_items.take).toBe(15);
    expect(query.select.catalog_items.select.branch_catalog_items.orderBy).toEqual([
      { price_amount: 'asc' },
      { id: 'asc' },
    ]);
    expect(result).toHaveLength(150);
    expect(result.filter((p) => p.store_id === 'store-3')).toHaveLength(15);
    expect(result.slice(0, 3).map((p) => p.id)).toEqual([
      's0-i0',
      's1-i0',
      's2-i0',
    ]);
    expect(result[10].id).toBe('s0-i1');
  });

  it('respects limit < 20 and caps storeTake at 25 when perStoreOverride is provided', async () => {
    const findMany = jest.fn().mockResolvedValue(stores.slice(0, 5));
    await serviceWith(findMany).findPopularProducts(5, 15);
    expect(findMany.mock.calls[0][0].take).toBe(5);

    findMany.mockClear();
    await serviceWith(findMany).findPopularProducts(40, 15);
    expect(findMany.mock.calls[0][0].take).toBe(25);
  });

  it('emits branch price_amount when present and falls back to base_price_amount', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'store-branch-price',
        name: 'Branch Price Store',
        catalog_items: [item(0, 0, 18.5), item(0, 1)],
      },
    ]);
    const result = await serviceWith(findMany).findPopularProducts(5, 15);
    expect(result[0]).toMatchObject({
      id: 's0-i0',
      base_price_amount: 18.5,
      price_amount: 18.5,
    });
    expect(result[1]).toMatchObject({
      id: 's0-i1',
      base_price_amount: 10,
      price_amount: 10,
    });
  });
});

describe('StoresService offers pricing', () => {
  const offerRow = {
    id: 'item-1',
    name: 'Cappuccino',
    image_url: null,
    description: null,
    base_price_amount: 85.9,
    offer_price_amount: 9.96,
    is_on_offer: true,
    store_id: 'store-1',
    stores: { name: 'Cafe', business_categories: { name: 'Cafetería' } },
    branch_catalog_items: [{ id: 'bci-1', branch_id: 'branch-1', price_amount: 12 }],
  };

  it('prices offers from the available branch like the catalog does', async () => {
    const findMany = jest.fn().mockResolvedValue([offerRow]);
    const service = new StoresService({
      catalog_items: { findMany },
    } as unknown as PrismaService);

    const [offer] = await service.getOffers(5);

    expect(offer).toMatchObject({ base_price_amount: 12, offer_price_amount: 9.96 });
    const query = findMany.mock.calls[0][0];
    expect(query.include.branch_catalog_items.orderBy).toEqual([
      { price_amount: 'asc' },
      { id: 'asc' },
    ]);
    expect(query.include.branch_catalog_items.where).toHaveProperty('AND');
  });

  it('falls back to the base price when no branch row is returned', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([{ ...offerRow, branch_catalog_items: [] }]);
    const service = new StoresService({
      catalog_items: { findMany },
    } as unknown as PrismaService);

    const [offer] = await service.getOffers(5);

    expect(offer.base_price_amount).toBe(85.9);
  });

  it('returns the per-store summary rows from the database', async () => {
    const rows = [
      { store_id: 's1', store_name: 'A', offer_count: 52, max_discount: 40 },
    ];
    const $queryRaw = jest.fn().mockResolvedValue(rows);
    const service = new StoresService({ $queryRaw } as unknown as PrismaService);

    await expect(service.getOffersSummary()).resolves.toEqual(rows);
  });
});
