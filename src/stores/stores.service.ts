import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { effectivePrice } from '../common/pricing/effective-price';
import { NearbyStoresDto, ProductSearchDto } from './dto/discovery.dto';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class StoresService {
  private static readonly SEARCH_INDEX_LIMIT = 2500;
  private static readonly SEARCH_INDEX_TTL_MS = 60_000;

  // shortcut: In-memory search index cache assumes a single backend instance;
  // move to Redis or CDN/edge caching when scaling horizontally across multiple instances.
  private _searchIndexCache: {
    expiresAt: number;
    payload: {
      complete: boolean;
      items: ReturnType<StoresService['formatSearchItem']>[];
    };
  } | null = null;
  private _searchIndexInFlight: Promise<{
    complete: boolean;
    items: ReturnType<StoresService['formatSearchItem']>[];
  }> | null = null;

  constructor(private prisma: PrismaService) {}

  private readonly availableBranch: Prisma.branch_catalog_itemsWhereInput = {
    is_available: true,
    store_branches: { status: 'active', accepts_orders: true },
    AND: [
      {
        OR: [{ availability_mode: { not: 'stock' } }, { stock_qty: { gt: 0 } }],
      },
      {
        OR: [
          { variant_id: null },
          { catalog_item_variants: { is_active: true } },
        ],
      },
    ],
  };

  private formatSearchItem(
    item: {
      id: string;
      name: string;
      description: string | null;
      image_url: string | null;
      store_id: string;
      is_on_offer: boolean;
      offer_price_amount: Prisma.Decimal | number | null;
      brand?: string | null;
      stores: {
        name: string;
        business_categories: { name: string };
      };
      catalog_categories: { name: string } | null;
    },
    branch: {
      id: string;
      branch_id: string;
      variant_id: string | null;
      price_amount: Prisma.Decimal | number;
      catalog_item_variants: { id: string; name: string } | null;
    },
  ) {
    return {
      id: item.id,
      name: item.name,
      description: item.description,
      image_url: item.image_url,
      store_id: item.store_id,
      store_name: item.stores.name,
      category_name: item.stores.business_categories.name,
      catalog_category_name: item.catalog_categories?.name ?? null,
      ...(item.brand !== undefined ? { brand: item.brand } : {}),
      branch_id: branch.branch_id,
      branch_catalog_item_id: branch.id,
      variant_id: branch.variant_id,
      variant: branch.catalog_item_variants,
      base_price_amount: Number(branch.price_amount),
      offer_price_amount:
        item.offer_price_amount === null
          ? null
          : Number(item.offer_price_amount),
      is_on_offer: item.is_on_offer,
      price: Number(branch.price_amount),
      effective_price: effectivePrice({
        basePrice: branch.price_amount,
        isOnOffer: item.is_on_offer,
        offerPrice: item.offer_price_amount,
      }),
    };
  }

  async getSearchIndex() {
    const now = Date.now();
    if (this._searchIndexCache && this._searchIndexCache.expiresAt > now) {
      return this._searchIndexCache.payload;
    }
    if (this._searchIndexInFlight) {
      return this._searchIndexInFlight;
    }

    const limit = StoresService.SEARCH_INDEX_LIMIT;
    const loadPromise = this.prisma.catalog_items
      .findMany({
        where: {
          is_active: true,
          stores: { status: 'active' },
          branch_catalog_items: { some: this.availableBranch },
        },
        select: {
          id: true,
          name: true,
          description: true,
          image_url: true,
          store_id: true,
          is_on_offer: true,
          offer_price_amount: true,
          brand: true,
          stores: {
            select: {
              name: true,
              business_categories: { select: { name: true } },
            },
          },
          catalog_categories: { select: { name: true } },
          branch_catalog_items: {
            where: this.availableBranch,
            orderBy: [{ price_amount: 'asc' }, { id: 'asc' }],
            take: 1,
            select: {
              id: true,
              branch_id: true,
              variant_id: true,
              price_amount: true,
              catalog_item_variants: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: limit + 1,
      })
      .then((rows) => {
        const complete = rows.length <= limit;
        const items = rows.slice(0, limit).flatMap((item) => {
          const branch = item.branch_catalog_items[0];
          if (!branch) return [];
          return [this.formatSearchItem(item, branch)];
        });
        const payload = { complete, items };
        this._searchIndexCache = {
          expiresAt: Date.now() + StoresService.SEARCH_INDEX_TTL_MS,
          payload,
        };
        return payload;
      })
      .finally(() => {
        if (this._searchIndexInFlight === loadPromise) {
          this._searchIndexInFlight = null;
        }
      });

    this._searchIndexInFlight = loadPromise;
    return loadPromise;
  }

  async searchProducts(query: ProductSearchDto) {
    const term = query.q.trim();
    if (!term) throw new BadRequestException('q no puede estar vacío');
    const match = { contains: term, mode: 'insensitive' as const };
    const items = await this.prisma.catalog_items.findMany({
      where: {
        is_active: true,
        stores: { status: 'active' },
        branch_catalog_items: { some: this.availableBranch },
        OR: [
          { name: match },
          { description: match },
          { brand: match },
          { stores: { name: match } },
          { catalog_categories: { name: match } },
        ],
      },
      select: {
        id: true,
        name: true,
        description: true,
        image_url: true,
        store_id: true,
        is_on_offer: true,
        offer_price_amount: true,
        stores: {
          select: {
            name: true,
            business_categories: { select: { name: true } },
          },
        },
        catalog_categories: { select: { name: true } },
        branch_catalog_items: {
          where: this.availableBranch,
          orderBy: [{ price_amount: 'asc' }, { id: 'asc' }],
          take: 1,
          select: {
            id: true,
            branch_id: true,
            variant_id: true,
            price_amount: true,
            catalog_item_variants: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });
    return items.flatMap((item) => {
      const branch = item.branch_catalog_items[0];
      if (!branch) return [];
      return [this.formatSearchItem(item, branch)];
    });
  }

  async getProductDetail(id: string) {
    const product = await this.prisma.catalog_items.findFirst({
      where: {
        id,
        is_active: true,
        stores: { status: 'active' },
        branch_catalog_items: { some: this.availableBranch },
      },
      select: {
        id: true,
        name: true,
        description: true,
        image_url: true,
        store_id: true,
        item_type: true,
        brand: true,
        unit_label: true,
        allows_notes: true,
        requires_age_verification: true,
        is_on_offer: true,
        offer_price_amount: true,
        branch_catalog_items: {
          where: this.availableBranch,
          orderBy: [{ price_amount: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            branch_id: true,
            variant_id: true,
            price_amount: true,
            catalog_item_variants: { select: { name: true } },
          },
        },
      },
    });
    if (!product) throw new NotFoundException('Producto no disponible');
    const { branch_catalog_items, ...details } = product;
    return {
      ...details,
      branches: branch_catalog_items.map((branch) => ({
        ...branch,
        price_amount: Number(branch.price_amount),
        price: effectivePrice({
          basePrice: branch.price_amount,
          isOnOffer: product.is_on_offer,
          offerPrice: product.offer_price_amount,
        }),
      })),
    };
  }

  async getBranches(storeId: string) {
    const store = await this.prisma.stores.findFirst({
      where: { id: storeId, status: 'active' },
      select: { id: true },
    });
    if (!store) throw new NotFoundException('Tienda no encontrada');
    return this.prisma.store_branches.findMany({
      where: { store_id: storeId, status: 'active' },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        name: true,
        accepts_orders: true,
        avg_prep_time_minutes: true,
        addresses: {
          select: {
            address_line1: true,
            district: true,
            latitude: true,
            longitude: true,
          },
        },
      },
    });
  }

  async findNearby(query: NearbyStoresDto) {
    // Straight-line distance only; this does not promise delivery coverage.
    const latDelta = query.radius_km / 110.574;
    const minLat = Math.max(-90, query.lat - latDelta);
    const maxLat = Math.min(90, query.lat + latDelta);
    const cosLat = Math.cos((query.lat * Math.PI) / 180);
    const lngDelta =
      cosLat > 1e-6 ? Math.min(180, query.radius_km / (111.32 * cosLat)) : 180;
    const minLng = query.lng - lngDelta;
    const maxLng = query.lng + lngDelta;
    const lngFilter =
      minLng < -180 || maxLng > 180
        ? Prisma.empty
        : Prisma.sql`AND a.longitude BETWEEN ${minLng} AND ${maxLng}`;

    return this.prisma.$queryRaw(Prisma.sql`
      WITH candidates AS (
        SELECT s.id, s.name, s.slug, s.logo_url, b.id AS branch_id, b.name AS branch_name,
          6371 * acos(least(1.0, greatest(-1.0,
            sin(radians(${query.lat}::double precision)) * sin(radians(a.latitude::double precision)) +
            cos(radians(${query.lat}::double precision)) * cos(radians(a.latitude::double precision)) *
            cos(radians(a.longitude::double precision - ${query.lng}::double precision))))) AS distance_km
        FROM stores s JOIN store_branches b ON b.store_id = s.id
        JOIN addresses a ON a.id = b.address_id
        WHERE s.status = 'active' AND b.status = 'active' AND b.accepts_orders = true
          AND a.latitude BETWEEN ${minLat} AND ${maxLat}
          ${lngFilter}
      ) SELECT * FROM candidates WHERE distance_km <= ${query.radius_km}
      ORDER BY distance_km, branch_id LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}
    `);
  }

  async findPopular(categoryCode?: string, limit = 20) {
    const where: Record<string, unknown> = {
      status: 'active',
      store_branches: {
        some: { status: 'active', accepts_orders: true },
      },
    };

    if (categoryCode) {
      where.business_categories = { code: categoryCode };
    }

    const stores = await this.prisma.stores.findMany({
      where,
      take: limit,
      orderBy: [{ avg_rating: 'desc' }, { total_reviews: 'desc' }],
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        logo_url: true,
        cover_image_url: true,
        avg_rating: true,
        total_reviews: true,
        min_order_amount: true,
        business_categories: { select: { code: true, name: true } },
        catalog_categories: {
          where: { is_active: true },
          orderBy: { sort_order: 'asc' },
          select: { name: true },
        },
        catalog_items: {
          where: { is_active: true },
          take: 1,
          select: { image_url: true },
        },
        store_branches: {
          where: { status: 'active', accepts_orders: true },
          orderBy: { name: 'asc' },
          select: {
            id: true,
            name: true,
            avg_prep_time_minutes: true,
            _count: { select: { branch_catalog_items: true } },
            addresses: {
              select: {
                address_line1: true,
                district: true,
              },
            },
            branch_catalog_items: {
              where: { is_available: true },
              take: 1,
              select: {
                catalog_items: {
                  select: { image_url: true },
                },
              },
            },
          },
        },
      },
    });

    return stores.map((s) => {
      const sortedBranches = [...s.store_branches].sort(
        (a, b) =>
          (b._count?.branch_catalog_items ?? 0) -
          (a._count?.branch_catalog_items ?? 0),
      );
      const primaryBranch = sortedBranches[0];
      return {
        id: s.id,
        name: s.name,
        slug: s.slug,
        description: s.description,
        logo_url: s.logo_url,
        cover_image_url: s.cover_image_url,
        category: s.business_categories,
        product_categories: s.catalog_categories.map((c) => c.name),
        avg_rating: s.avg_rating ? Number(s.avg_rating) : null,
        total_reviews: s.total_reviews,
        min_order_amount: s.min_order_amount ? Number(s.min_order_amount) : null,
        prep_time_min: primaryBranch?.avg_prep_time_minutes ?? 20,
        branch_id: primaryBranch?.id ?? null,
        branch_count: sortedBranches.length,
        branches: sortedBranches.map((b) => ({
          id: b.id,
          name: b.name,
          avg_prep_time_minutes: b.avg_prep_time_minutes,
          address: b.addresses?.address_line1 ?? null,
          district: b.addresses?.district ?? null,
          item_count: b._count?.branch_catalog_items ?? 0,
        })),
        image_url:
          s.cover_image_url ||
          primaryBranch?.branch_catalog_items[0]?.catalog_items?.image_url ||
          s.catalog_items?.[0]?.image_url ||
          null,
      };
    });
  }

  /**
   * With `perStoreOverride` every store returns up to that many products and
   * `limit` only caps how many stores are scanned, so Home can show a full rail
   * per store. Without it, the legacy interleaved list capped at `limit`.
   */
  async findPopularProducts(limit = 20, perStoreOverride?: number) {
    const perStore =
      perStoreOverride ?? Math.max(4, Math.min(8, Math.ceil(limit / 3)));
    const storeTake =
      perStoreOverride !== undefined
        ? Math.min(limit, 25)
        : Math.min(Math.max(limit, 20), 50);
    const stores = await this.prisma.stores.findMany({
      where: {
        status: 'active',
        store_branches: {
          some: { status: 'active', accepts_orders: true },
        },
      },
      take: storeTake,
      orderBy: [{ avg_rating: 'desc' }, { total_reviews: 'desc' }],
      select: {
        id: true,
        name: true,
        catalog_items: {
          where: {
            is_active: true,
            branch_catalog_items: {
              some: this.availableBranch,
            },
          },
          select: {
            id: true,
            name: true,
            image_url: true,
            description: true,
            base_price_amount: true,
            offer_price_amount: true,
            is_on_offer: true,
            branch_catalog_items: {
              where: this.availableBranch,
              orderBy: [{ price_amount: 'asc' }, { id: 'asc' }],
              select: { id: true, branch_id: true, price_amount: true },
              take: 1,
            },
          },
          take: perStore,
          orderBy: [{ is_on_offer: 'desc' }, { created_at: 'desc' }],
        },
      },
    });

    // Interleave round-robin so the top rail shows variety across all stores,
    // while every active store still gets its own full section on Home.
    const perStoreLists = stores.map((store) =>
      store.catalog_items.map((i) => {
        const branch = i.branch_catalog_items[0];
        const resolvedPrice = Number(
          branch?.price_amount ?? i.base_price_amount,
        );
        return {
          id: i.id,
          name: i.name,
          image_url: i.image_url,
          description: i.description,
          base_price_amount: resolvedPrice,
          price_amount: resolvedPrice,
          offer_price_amount:
            i.offer_price_amount !== null && i.offer_price_amount !== undefined
              ? Number(i.offer_price_amount)
              : null,
          is_on_offer: i.is_on_offer,
          store_id: store.id,
          store_name: store.name,
          branch_id: branch?.branch_id ?? null,
          branch_catalog_item_id: branch?.id ?? null,
        };
      }),
    );

    const result: (typeof perStoreLists)[number] = [];
    for (let idx = 0; idx < perStore; idx++) {
      for (const list of perStoreLists) {
        if (idx < list.length) result.push(list[idx]);
      }
    }
    return perStoreOverride !== undefined ? result : result.slice(0, limit);
  }

  async findOne(slug: string) {
    const store = await this.prisma.stores.findUnique({
      where: { slug, status: 'active' },
      include: {
        business_categories: { select: { code: true, name: true } },
        store_branches: {
          where: { status: 'active', accepts_orders: true },
          include: {
            addresses: true,
          },
        },
      },
    });

    if (!store) throw new NotFoundException('Tienda no encontrada');

    return {
      ...store,
      avg_rating: store.avg_rating ? Number(store.avg_rating) : null,
      min_order_amount: store.min_order_amount
        ? Number(store.min_order_amount)
        : null,
    };
  }

  async getCategories() {
    return this.prisma.business_categories.findMany({
      where: { is_active: true },
      orderBy: { name: 'asc' },
    });
  }

  async getProductsByCategory(categoryCode: string, limit = 20) {
    const items = await this.prisma.catalog_items.findMany({
      where: {
        is_active: true,
        stores: {
          business_categories: { code: categoryCode },
          status: 'active',
          store_branches: {
            some: { status: 'active', accepts_orders: true },
          },
        },
        branch_catalog_items: { some: this.availableBranch },
      },
      include: {
        branch_catalog_items: {
          where: this.availableBranch,
          orderBy: [{ price_amount: 'asc' }, { id: 'asc' }],
          take: 1,
        },
        stores: {
          select: { name: true },
        },
      },
      take: limit,
      orderBy: { updated_at: 'desc' },
    });

    return items.map((i) => ({
      id: i.id,
      name: i.name,
      image_url: i.image_url,
      description: i.description,
      base_price_amount: Number(
        i.branch_catalog_items[0]?.price_amount ?? i.base_price_amount,
      ),
      offer_price_amount: i.offer_price_amount
        ? Number(i.offer_price_amount)
        : null,
      is_on_offer: i.is_on_offer,
      store_id: i.store_id,
      store_name: i.stores.name,
      branch_id: i.branch_catalog_items[0]?.branch_id ?? null,
      branch_catalog_item_id: i.branch_catalog_items[0]?.id ?? null,
    }));
  }

  async getOffers(limit = 30) {
    const items = await this.prisma.catalog_items.findMany({
      where: {
        is_on_offer: true,
        is_active: true,
        stores: {
          status: 'active',
          store_branches: {
            some: { status: 'active', accepts_orders: true },
          },
        },
        branch_catalog_items: { some: this.availableBranch },
      },
      include: {
        branch_catalog_items: {
          where: this.availableBranch,
          orderBy: [{ price_amount: 'asc' }, { id: 'asc' }],
          take: 1,
        },
        stores: {
          include: {
            business_categories: true,
          },
        },
      },
      take: limit,
      orderBy: { updated_at: 'desc' },
    });

    return items.map((i) => ({
      id: i.id,
      name: i.name,
      image_url: i.image_url,
      description: i.description,
      base_price_amount: Number(
        i.branch_catalog_items[0]?.price_amount ?? i.base_price_amount,
      ),
      offer_price_amount: i.offer_price_amount
        ? Number(i.offer_price_amount)
        : null,
      is_on_offer: i.is_on_offer,
      store_id: i.store_id,
      store_name: i.stores.name,
      category_name: i.stores.business_categories?.name ?? 'Varios',
      branch_id: i.branch_catalog_items[0]?.branch_id ?? null,
      branch_catalog_item_id: i.branch_catalog_items[0]?.id ?? null,
    }));
  }

  /**
   * Real offer totals per store, priced against the cheapest available branch
   * price like the catalog. Offers that do not lower that price are skipped.
   */
  async getOffersSummary() {
    const rows = await this.prisma.$queryRaw<
      {
        store_id: string;
        store_name: string;
        offer_count: number;
        max_discount: number;
      }[]
    >`
      WITH priced AS (
        SELECT ci.store_id, s.name AS store_name, ci.offer_price_amount AS offer,
          (SELECT bci.price_amount
             FROM branch_catalog_items bci
             JOIN store_branches b ON b.id = bci.branch_id
             LEFT JOIN catalog_item_variants v ON v.id = bci.variant_id
            WHERE bci.catalog_item_id = ci.id
              AND bci.is_available
              AND b.status = 'active' AND b.accepts_orders
              AND (bci.availability_mode <> 'stock' OR bci.stock_qty > 0)
              AND (bci.variant_id IS NULL OR v.is_active)
            ORDER BY bci.price_amount, bci.id
            LIMIT 1) AS base
          FROM catalog_items ci
          JOIN stores s ON s.id = ci.store_id
         WHERE ci.is_active AND ci.is_on_offer AND s.status = 'active'
      )
      SELECT store_id, store_name,
             count(*)::int AS offer_count,
             max(round((base - offer) / base * 100))::int AS max_discount
        FROM priced
       WHERE base > 0 AND offer > 0 AND offer < base
       GROUP BY store_id, store_name
       ORDER BY max_discount DESC, offer_count DESC, store_id`;
    return rows;
  }

  async getCatalogItems(
    storeId: string,
    branchId: string,
    categoryId?: string,
  ) {
    const branch = await this.prisma.store_branches.findFirst({
      where: {
        id: branchId,
        store_id: storeId,
        status: 'active',
        stores: { status: 'active' },
      },
      select: { id: true },
    });
    if (!branch) throw new NotFoundException('Sucursal no encontrada');
    const items = await this.prisma.branch_catalog_items.findMany({
      where: {
        branch_id: branchId,
        is_available: true,
        store_branches: { store_id: storeId, status: 'active' },
        catalog_items: {
          is_active: true,
          ...(categoryId ? { category_id: categoryId } : {}),
        },
      },
      select: {
        id: true,
        price_amount: true,
        catalog_items: {
          select: {
            id: true,
            name: true,
            image_url: true,
            description: true,
            item_type: true,
            is_on_offer: true,
            offer_price_amount: true,
          },
        },
        catalog_item_variants: {
          select: { id: true, name: true },
        },
      },
      take: 200,
    });

    if (items.length > 0) {
      return items.map((bci) => ({
        id: bci.catalog_items.id,
        branch_catalog_item_id: bci.id,
        name: bci.catalog_items.name,
        image_url: bci.catalog_items.image_url,
        description: bci.catalog_items.description,
        item_type: bci.catalog_items.item_type,
        price: Number(bci.price_amount),
        is_on_offer: bci.catalog_items.is_on_offer,
        offer_price_amount: bci.catalog_items.offer_price_amount
          ? Number(bci.catalog_items.offer_price_amount)
          : null,
        variant: bci.catalog_item_variants
          ? {
              id: bci.catalog_item_variants.id,
              name: bci.catalog_item_variants.name,
            }
          : null,
      }));
    }

    // Fallback: return store-level catalog items when branch_catalog_items is empty.
    const catalogItems = await this.prisma.catalog_items.findMany({
      where: {
        store_id: storeId,
        is_active: true,
        ...(categoryId ? { category_id: categoryId } : {}),
      },
      select: {
        id: true,
        name: true,
        image_url: true,
        description: true,
        item_type: true,
        base_price_amount: true,
        is_on_offer: true,
        offer_price_amount: true,
      },
      orderBy: { name: 'asc' },
      take: 200,
    });

    return catalogItems.map((ci) => ({
      id: ci.id,
      branch_catalog_item_id: null,
      name: ci.name,
      image_url: ci.image_url,
      description: ci.description,
      item_type: ci.item_type,
      price: Number(ci.base_price_amount),
      is_on_offer: ci.is_on_offer,
      offer_price_amount: ci.offer_price_amount
        ? Number(ci.offer_price_amount)
        : null,
      variant: null,
    }));
  }

  async getStoreProductCategories(storeId: string) {
    return this.prisma.catalog_categories.findMany({
      where: { store_id: storeId, is_active: true },
      orderBy: { sort_order: 'asc' },
    });
  }
}
