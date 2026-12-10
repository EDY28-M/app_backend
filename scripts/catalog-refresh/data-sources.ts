import { ProfileKey, SourceProduct } from './types';
import { inferKind, normalizeSpaces } from './utils';

const USER_AGENT = 'FastGoCatalogRefresh/1.0 (public-data-sources)';

interface OpenFactsProduct {
  product_name?: string;
  brands?: string;
  image_url?: string;
  categories_tags_en?: string[];
}

interface OpenFactsResponse {
  count?: number;
  page?: number;
  page_size?: number;
  products?: OpenFactsProduct[];
}

interface DummyProduct {
  title: string;
  description: string;
  category: string;
  price: number;
  brand?: string;
  images?: string[];
  thumbnail?: string;
}

interface DummyProductResponse {
  products: DummyProduct[];
}

interface MealDbMeal {
  strMeal: string;
  strCategory: string;
  strArea: string;
  strMealThumb: string;
  strTags?: string;
}

interface MealDbResponse {
  meals: MealDbMeal[] | null;
}

export interface SourcePools {
  byProfile: Record<ProfileKey, SourceProduct[]>;
  metadata: {
    fetchedAt: string;
    counts: Record<string, number>;
  };
}

function cleanBrand(value?: string): string | null {
  if (!value) return null;
  const first = value
    .split(',')[0]
    .split(';')[0]
    .replace(/\s+/g, ' ')
    .trim();
  if (!first) return null;
  return first.slice(0, 120);
}

function isValidSourceProduct(p: Partial<SourceProduct>): p is SourceProduct {
  const name = p.name ? normalizeSpaces(p.name) : '';
  const image = p.imageUrl ? p.imageUrl.trim() : '';

  return (
    name.length >= 4 &&
    name.length <= 180 &&
    /^https?:\/\//i.test(image) &&
    !/^https?:\/\/placehold/i.test(image)
  );
}

function dedupeProducts(products: SourceProduct[]): SourceProduct[] {
  const seen = new Set<string>();
  const output: SourceProduct[] = [];

  for (const product of products) {
    const key = `${normalizeSpaces(product.name).toLowerCase()}|${(product.brand ?? '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({
      ...product,
      name: normalizeSpaces(product.name).slice(0, 180),
      description: normalizeSpaces(product.description).slice(0, 220),
      brand: product.brand ? normalizeSpaces(product.brand).slice(0, 120) : null,
    });
  }

  return output;
}

async function fetchJsonWithRetry<T>(url: string, retries = 2): Promise<T | null> {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        if (attempt === retries) return null;
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        continue;
      }

      const text = await response.text();
      try {
        return JSON.parse(text) as T;
      } catch {
        if (attempt === retries) return null;
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    } catch {
      if (attempt === retries) return null;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }

  return null;
}

async function fetchOpenFactsByTag(
  baseUrl: string,
  sourceName: string,
  tag: string,
  maxItems: number,
): Promise<SourceProduct[]> {
  const products: SourceProduct[] = [];
  const pageSize = 100;
  const maxPages = 8;

  for (let page = 1; page <= maxPages; page += 1) {
    if (products.length >= maxItems) break;

    const url = `${baseUrl}/api/v2/search?categories_tags_en=${encodeURIComponent(tag)}&fields=product_name,brands,image_url,categories_tags_en&page_size=${pageSize}&page=${page}`;

    const data = await fetchJsonWithRetry<OpenFactsResponse>(url, 2);
    const batch = data?.products ?? [];

    if (!batch.length) break;

    for (const row of batch) {
      const normalized: Partial<SourceProduct> = {
        source: `${sourceName}:${tag}`,
        name: row.product_name?.trim(),
        brand: cleanBrand(row.brands),
        description:
          row.categories_tags_en && row.categories_tags_en.length
            ? `Categoría: ${row.categories_tags_en.slice(0, 3).join(', ')}`
            : `Producto comercial de ${tag}`,
        imageUrl: row.image_url?.trim(),
        tags: row.categories_tags_en ?? [tag],
        suggestedPrice: 0,
        kind: 'retail_product',
      };

      if (isValidSourceProduct(normalized)) {
        products.push(normalized);
        if (products.length >= maxItems) break;
      }
    }

    if ((data?.count ?? 0) <= page * pageSize) break;
  }

  return dedupeProducts(products);
}

async function fetchDummyProducts(): Promise<SourceProduct[]> {
  const data = await fetchJsonWithRetry<DummyProductResponse>(
    'https://dummyjson.com/products?limit=0',
    1,
  );
  const rows = data?.products ?? [];

  const mapped = rows
    .map((row): Partial<SourceProduct> => {
      const image = row.images?.[0] ?? row.thumbnail;
      return {
        source: 'dummyjson:products',
        name: row.title,
        brand: row.brand ?? null,
        description: row.description,
        imageUrl: image,
        tags: [row.category],
        suggestedPrice: Number(row.price) || 0,
        kind: 'retail_product',
      };
    })
    .filter(isValidSourceProduct);

  return dedupeProducts(mapped);
}

async function fetchMealDbProducts(): Promise<SourceProduct[]> {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const meals: SourceProduct[] = [];

  for (const letter of letters) {
    const data = await fetchJsonWithRetry<MealDbResponse>(
      `https://www.themealdb.com/api/json/v1/1/search.php?f=${letter}`,
      1,
    );

    const rows = data?.meals ?? [];
    for (const meal of rows) {
      const mapped: Partial<SourceProduct> = {
        source: 'themealdb:meals',
        name: meal.strMeal,
        brand: null,
        description: `Receta ${meal.strCategory} (${meal.strArea}).`,
        imageUrl: meal.strMealThumb,
        tags: [meal.strCategory, meal.strArea, ...(meal.strTags ? meal.strTags.split(',') : [])],
        suggestedPrice: 0,
        kind: 'food_item',
      };

      if (isValidSourceProduct(mapped)) {
        meals.push(mapped);
      }
    }
  }

  return dedupeProducts(meals);
}

function filterByTags(products: SourceProduct[], keywords: string[]): SourceProduct[] {
  const lowered = keywords.map((k) => k.toLowerCase());

  return products.filter((product) => {
    const text = `${product.name} ${product.description} ${product.tags.join(' ')}`.toLowerCase();
    return lowered.some((key) => text.includes(key));
  });
}

function filterOutByRegex(products: SourceProduct[], regex: RegExp): SourceProduct[] {
  return products.filter((product) => !regex.test(`${product.name} ${product.description}`));
}

function filterByRegex(products: SourceProduct[], regex: RegExp): SourceProduct[] {
  return products.filter((product) => regex.test(`${product.name} ${product.description}`));
}

function filterByNameRegex(products: SourceProduct[], regex: RegExp): SourceProduct[] {
  return products.filter((product) => regex.test(product.name));
}

function composePool(
  ...groups: Array<{ products: SourceProduct[]; profile: ProfileKey; suggestedFloor?: number }>
): SourceProduct[] {
  const output: SourceProduct[] = [];

  for (const group of groups) {
    for (const product of group.products) {
      output.push({
        ...product,
        kind: inferKind(group.profile),
        suggestedPrice:
          product.suggestedPrice && product.suggestedPrice > 0
            ? product.suggestedPrice
            : group.suggestedFloor ?? 0,
      });
    }
  }

  return dedupeProducts(output);
}

function ensureMinPool(
  pool: SourceProduct[],
  min: number,
  fallback: SourceProduct[],
  profile: ProfileKey,
): SourceProduct[] {
  if (pool.length >= min) return pool;

  const merged = dedupeProducts([
    ...pool,
    ...fallback.map((item) => ({
      ...item,
      kind: inferKind(profile),
    })),
  ]);

  if (merged.length >= min) return merged;

  // Último fallback: generar variaciones comerciales realistas sin perder el nombre base.
  const labels = ['Pack x2', 'Pack x3', 'Edición 2026', 'Presentación Familiar'];
  const synthetic: SourceProduct[] = [];

  let i = 0;
  while (merged.length + synthetic.length < min && merged.length > 0) {
    const base = merged[i % merged.length];
    const cycle = Math.floor(i / labels.length) + 1;
    synthetic.push({
      ...base,
      name: `${base.name} ${labels[i % labels.length]} ${cycle}`,
      description: `${base.description} ${labels[i % labels.length]} ${cycle}.`,
      source: `${base.source}:variant`,
      kind: inferKind(profile),
    });
    i += 1;
  }

  return dedupeProducts([...merged, ...synthetic]);
}

export async function buildSourcePools(): Promise<SourcePools> {
  const openProductsTags = [
    ['Medicines', 220],
    ['Vitamins', 180],
    ['First aid', 120],
    ['Personal-care', 220],
    ['Hygiene', 180],
    ['Diapers', 120],
    ['Beverages', 160],
    ['Snacks', 170],
    ['Household chemicals', 280],
    ['Laundry detergent', 200],
    ['Plant-based-foods-and-beverages', 300],
    ['Plant-based-foods', 260],
    ['Dairies', 180],
    ['Cereals-and-potatoes', 160],
    ['Biscuits-and-cakes', 160],
    ['Condiments', 120],
    ['Sauces', 100],
    ['Fruits-and-vegetables-based-foods', 180],
    ['Fruits', 120],
    ['Vegetables', 120],
    ['Pet supplies', 120],
    ['Pet food', 120],
    ['Clothing', 260],
    ['Shoes', 200],
    ['Jewelry', 160],
    ['Toys', 220],
    ['Paper products', 260],
    ['Stationery', 100],
    ['Water', 120],
  ] as const;

  const openBeautyTags = [
    ['Skin care', 220],
    ['Hair care', 260],
    ['Soap', 220],
    ['Deodorants', 220],
    ['Perfumes', 200],
    ['Shampoo', 260],
  ] as const;

  const [dummyProducts, mealProducts, openProductsMap, openBeautyMap] = await Promise.all([
    fetchDummyProducts(),
    fetchMealDbProducts(),
    Promise.all(
      openProductsTags.map(async ([tag, limit]) => {
        const data = await fetchOpenFactsByTag(
          'https://world.openproductsfacts.org',
          'openproductsfacts',
          tag,
          limit,
        );
        return [tag, data] as const;
      }),
    ),
    Promise.all(
      openBeautyTags.map(async ([tag, limit]) => {
        const data = await fetchOpenFactsByTag(
          'https://world.openbeautyfacts.org',
          'openbeautyfacts',
          tag,
          limit,
        );
        return [tag, data] as const;
      }),
    ),
  ]);

  const op = Object.fromEntries(openProductsMap) as Record<string, SourceProduct[]>;
  const ob = Object.fromEntries(openBeautyMap) as Record<string, SourceProduct[]>;

  const dummyByCategory = new Map<string, SourceProduct[]>();
  for (const product of dummyProducts) {
    for (const tag of product.tags) {
      if (!dummyByCategory.has(tag)) dummyByCategory.set(tag, []);
      dummyByCategory.get(tag)!.push(product);
    }
  }

  const mealsPizza = filterByTags(mealProducts, ['pizza']);
  const mealsPasta = filterByTags(mealProducts, ['pasta', 'spaghetti', 'lasagna', 'macaroni']);
  const mealsDessert = filterByTags(mealProducts, ['dessert', 'cake', 'pie', 'pudding', 'ice cream']);
  const mealsStarter = filterByTags(mealProducts, ['starter', 'appetizer', 'soup', 'salad']);
  const mealsMains = mealProducts.filter(
    (meal) => !mealsPizza.includes(meal) && !mealsPasta.includes(meal) && !mealsDessert.includes(meal),
  );

  const beverageNameRegex =
    /\b(water|juice|jugo|cola|soda|tea|coffee|bebida|drink|lemonade|chicha|tonic|kombucha|coca|inka|milk|smoothie|nectar|beer|vino|wine)\b/i;

  const beverageCatalog = filterByNameRegex(
    dedupeProducts([
      ...(op['Beverages'] ?? []),
      ...(op['Water'] ?? []),
      ...filterByTags(dummyProducts, ['drink', 'juice', 'tea', 'coffee', 'beverage', 'soda']),
    ]),
    beverageNameRegex,
  );

  const comboMeals = dedupeProducts(
    mealsMains.slice(0, 180).map((meal, index) => {
      const bev = beverageCatalog[index % Math.max(1, beverageCatalog.length)] ?? null;
      const beverageName = bev ? ` + ${bev.name}` : '';
      return {
        source: `${meal.source}:combo`,
        name: `Combo ${meal.name}${beverageName}`,
        brand: null,
        description: `Combo con plato principal${beverageName ? ` y bebida ${bev.name}` : ''}.`,
        imageUrl: meal.imageUrl,
        tags: ['Combo', ...meal.tags],
        suggestedPrice: 0,
        kind: 'combo' as const,
      };
    }),
  );

  const foodWordRegex =
    /\b(beef|chicken|fish|steak|apple|cucumber|pepper|oil|rice|pasta|pizza|burger|cola|juice|vodka|beer|wine)\b/i;
  const fashionWordRegex =
    /\b(shoe|chaussure|sneaker|shirt|dress|bag|watch|jacket|sock|boxer|hemd|haut|polo|gown|boot)\b/i;
  const clothingWordRegex =
    /\b(shirt|dress|jacket|polo|sock|boxer|hemd|haut|gown|blouse|camisa|casaca|polera)\b/i;
  const shoeWordRegex = /\b(shoe|chaussure|sneaker|boot|sandalia|zapat)\b/i;
  const accessoryWordRegex =
    /\b(bag|watch|jewel|earring|necklace|bracelet|sunglass|belt|wallet|perfume|anillo|collar)\b/i;
  const marketSnackRegex =
    /\b(snack|chips|crisps|cookie|biscuit|cracker|chocolate|cereal|bar|nuts|ice cream|helado)\b/i;
  const marketPantryRegex =
    /\b(rice|oil|honey|milk|sugar|salt|coffee|tea|pasta|flour|cereal|sauce|condiment|powder|beans|lentil|quinoa|oat)\b/i;
  const marketFreshRegex =
    /\b(apple|kiwi|lemon|strawberry|onion|pepper|cucumber|potato|beef|chicken|fish|eggs|mulberry|tomato|lettuce|spinach|broccoli)\b/i;
  const tobaccoRegex = /\b(cigarette|tobacco|nicorette|vape|e-cig)\b/i;
  const vehicleWordRegex = /\b(vehicle|motor|car|dodge|motorcycle|suv|sedan)\b/i;
  const pharmacyWordRegex =
    /\b(vitamin|medic|first aid|pain|analgesic|shampoo|soap|deodorant|toothpaste|diaper)\b/i;

  const pharmacyFallback = filterOutByRegex(
    dedupeProducts([
      ...(op['Medicines'] ?? []),
      ...(op['Vitamins'] ?? []),
      ...(op['Personal-care'] ?? []),
      ...(ob['Skin care'] ?? []),
      ...(ob['Hair care'] ?? []),
      ...(ob['Soap'] ?? []),
      ...(ob['Deodorants'] ?? []),
      ...(dummyByCategory.get('beauty') ?? []),
      ...(dummyByCategory.get('skin-care') ?? []),
      ...(dummyByCategory.get('fragrances') ?? []),
    ]),
    new RegExp(`${foodWordRegex.source}|${vehicleWordRegex.source}`, 'i'),
  );

  const marketBeverageFallback = filterByNameRegex(
    dedupeProducts([...(op['Beverages'] ?? []), ...(op['Water'] ?? []), ...beverageCatalog]),
    beverageNameRegex,
  );

  const marketSnackFallback = filterOutByRegex(
    filterByNameRegex(
      dedupeProducts([
        ...(op['Snacks'] ?? []),
        ...(op['Biscuits-and-cakes'] ?? []),
        ...filterByTags(dummyProducts, ['snack', 'chips', 'cookie', 'cracker', 'ice cream']),
      ]),
      marketSnackRegex,
    ),
    new RegExp(`${fashionWordRegex.source}|${vehicleWordRegex.source}|${tobaccoRegex.source}`, 'i'),
  );

  const marketCleaningFallback = filterOutByRegex(
    dedupeProducts([
      ...(op['Household chemicals'] ?? []),
      ...(op['Laundry detergent'] ?? []),
      ...(ob['Soap'] ?? []),
    ]),
    new RegExp(`${fashionWordRegex.source}|${vehicleWordRegex.source}`, 'i'),
  );

  const marketPantryFallback = filterOutByRegex(
    filterByNameRegex(
      dedupeProducts([
        ...(op['Plant-based-foods-and-beverages'] ?? []),
        ...(op['Plant-based-foods'] ?? []),
        ...(op['Dairies'] ?? []),
        ...(op['Cereals-and-potatoes'] ?? []),
        ...(op['Condiments'] ?? []),
        ...(op['Sauces'] ?? []),
        ...(dummyByCategory.get('groceries') ?? []),
      ]),
      marketPantryRegex,
    ),
    new RegExp(`${fashionWordRegex.source}|${vehicleWordRegex.source}|${tobaccoRegex.source}`, 'i'),
  );

  const marketFreshFallback = filterOutByRegex(
    filterByNameRegex(
      dedupeProducts([
        ...(op['Fruits-and-vegetables-based-foods'] ?? []),
        ...(op['Fruits'] ?? []),
        ...(op['Vegetables'] ?? []),
        ...filterByTags(dummyProducts, [
          'fresh',
          'fruit',
          'vegetable',
          'organic',
          'milk',
          'egg',
          'cheese',
        ]),
      ]),
      marketFreshRegex,
    ),
    new RegExp(`${fashionWordRegex.source}|${vehicleWordRegex.source}|${tobaccoRegex.source}`, 'i'),
  );

  const marketHomeFallback = filterOutByRegex(
    dedupeProducts([
      ...(dummyByCategory.get('home-decoration') ?? []),
      ...(dummyByCategory.get('kitchen-accessories') ?? []),
      ...(dummyByCategory.get('furniture') ?? []),
      ...(dummyByCategory.get('mobile-accessories') ?? []),
      ...(dummyByCategory.get('sports-accessories') ?? []),
      ...(op['Paper products'] ?? []),
    ]),
    new RegExp(`${fashionWordRegex.source}|${vehicleWordRegex.source}`, 'i'),
  );

  const marketPetFallback = filterOutByRegex(
    dedupeProducts([...(op['Pet supplies'] ?? []), ...(op['Pet food'] ?? [])]),
    new RegExp(`${fashionWordRegex.source}|${vehicleWordRegex.source}`, 'i'),
  );

  const fashionFallback = filterOutByRegex(
    dedupeProducts([
      ...(op['Clothing'] ?? []),
      ...(op['Shoes'] ?? []),
      ...(op['Jewelry'] ?? []),
      ...(dummyByCategory.get('mens-shirts') ?? []),
      ...(dummyByCategory.get('womens-dresses') ?? []),
      ...(dummyByCategory.get('tops') ?? []),
      ...(dummyByCategory.get('mens-shoes') ?? []),
      ...(dummyByCategory.get('womens-shoes') ?? []),
      ...(dummyByCategory.get('womens-jewellery') ?? []),
      ...(dummyByCategory.get('womens-bags') ?? []),
      ...(dummyByCategory.get('sunglasses') ?? []),
      ...(dummyByCategory.get('mens-watches') ?? []),
      ...(dummyByCategory.get('womens-watches') ?? []),
    ]),
    new RegExp(`${foodWordRegex.source}|${pharmacyWordRegex.source}|${vehicleWordRegex.source}`, 'i'),
  );

  const kawaiFallback = filterOutByRegex(
    dedupeProducts([
      ...(op['Toys'] ?? []),
      ...(op['Paper products'] ?? []),
      ...(op['Stationery'] ?? []),
      ...(dummyByCategory.get('home-decoration') ?? []),
    ]),
    new RegExp(`${pharmacyWordRegex.source}|${vehicleWordRegex.source}`, 'i'),
  );

  const foodDishFallback = dedupeProducts([...mealProducts]);
  const foodBeverageFallback = dedupeProducts([...beverageCatalog]);
  const foodComboFallback = dedupeProducts([...comboMeals]);

  const profilePools: Record<ProfileKey, SourceProduct[]> = {
    pharmacy_medicines: ensureMinPool(
      composePool(
        { products: op['Medicines'] ?? [], profile: 'pharmacy_medicines', suggestedFloor: 18 },
        { products: op['Personal-care'] ?? [], profile: 'pharmacy_medicines', suggestedFloor: 12 },
      ),
      140,
      pharmacyFallback,
      'pharmacy_medicines',
    ),
    pharmacy_vitamins: ensureMinPool(
      composePool(
        { products: op['Vitamins'] ?? [], profile: 'pharmacy_vitamins', suggestedFloor: 28 },
        { products: op['Medicines'] ?? [], profile: 'pharmacy_vitamins', suggestedFloor: 22 },
      ),
      90,
      pharmacyFallback,
      'pharmacy_vitamins',
    ),
    pharmacy_first_aid: ensureMinPool(
      composePool(
        { products: op['First aid'] ?? [], profile: 'pharmacy_first_aid', suggestedFloor: 20 },
        { products: op['Medicines'] ?? [], profile: 'pharmacy_first_aid', suggestedFloor: 15 },
      ),
      80,
      pharmacyFallback,
      'pharmacy_first_aid',
    ),
    pharmacy_personal_care: ensureMinPool(
      composePool(
        { products: ob['Skin care'] ?? [], profile: 'pharmacy_personal_care', suggestedFloor: 25 },
        { products: ob['Hair care'] ?? [], profile: 'pharmacy_personal_care', suggestedFloor: 20 },
        { products: ob['Soap'] ?? [], profile: 'pharmacy_personal_care', suggestedFloor: 10 },
        { products: ob['Deodorants'] ?? [], profile: 'pharmacy_personal_care', suggestedFloor: 14 },
        {
          products: [
            ...(dummyByCategory.get('beauty') ?? []),
            ...(dummyByCategory.get('skin-care') ?? []),
            ...(dummyByCategory.get('fragrances') ?? []),
          ],
          profile: 'pharmacy_personal_care',
          suggestedFloor: 18,
        },
      ),
      160,
      pharmacyFallback,
      'pharmacy_personal_care',
    ),
    pharmacy_baby: ensureMinPool(
      composePool(
        { products: op['Diapers'] ?? [], profile: 'pharmacy_baby', suggestedFloor: 30 },
        { products: op['Personal-care'] ?? [], profile: 'pharmacy_baby', suggestedFloor: 16 },
      ),
      80,
      pharmacyFallback,
      'pharmacy_baby',
    ),

    market_beverages: ensureMinPool(
      filterOutByRegex(
        filterByNameRegex(
          composePool(
            { products: op['Beverages'] ?? [], profile: 'market_beverages', suggestedFloor: 7 },
            { products: op['Water'] ?? [], profile: 'market_beverages', suggestedFloor: 5 },
          ),
          beverageNameRegex,
        ),
        new RegExp(`${tobaccoRegex.source}`, 'i'),
      ),
      90,
      marketBeverageFallback,
      'market_beverages',
    ),
    market_snacks: ensureMinPool(
      filterOutByRegex(
        filterByNameRegex(
          composePool(
            { products: op['Snacks'] ?? [], profile: 'market_snacks', suggestedFloor: 9 },
            {
              products: op['Biscuits-and-cakes'] ?? [],
              profile: 'market_snacks',
              suggestedFloor: 11,
            },
          ),
          marketSnackRegex,
        ),
        new RegExp(`${tobaccoRegex.source}`, 'i'),
      ),
      90,
      marketSnackFallback,
      'market_snacks',
    ),
    market_cleaning: ensureMinPool(
      composePool(
        { products: op['Household chemicals'] ?? [], profile: 'market_cleaning', suggestedFloor: 18 },
        { products: op['Laundry detergent'] ?? [], profile: 'market_cleaning', suggestedFloor: 22 },
        { products: ob['Soap'] ?? [], profile: 'market_cleaning', suggestedFloor: 12 },
      ),
      120,
      marketCleaningFallback,
      'market_cleaning',
    ),
    market_pantry: ensureMinPool(
      filterOutByRegex(
        filterByNameRegex(
          composePool(
            {
              products: op['Plant-based-foods-and-beverages'] ?? [],
              profile: 'market_pantry',
              suggestedFloor: 12,
            },
            { products: op['Plant-based-foods'] ?? [], profile: 'market_pantry', suggestedFloor: 10 },
            { products: op['Dairies'] ?? [], profile: 'market_pantry', suggestedFloor: 12 },
            {
              products: op['Cereals-and-potatoes'] ?? [],
              profile: 'market_pantry',
              suggestedFloor: 14,
            },
            { products: op['Condiments'] ?? [], profile: 'market_pantry', suggestedFloor: 8 },
            { products: op['Sauces'] ?? [], profile: 'market_pantry', suggestedFloor: 8 },
            {
              products: [...(dummyByCategory.get('groceries') ?? [])],
              profile: 'market_pantry',
              suggestedFloor: 12,
            },
          ),
          marketPantryRegex,
        ),
        new RegExp(`${tobaccoRegex.source}`, 'i'),
      ),
      180,
      marketPantryFallback,
      'market_pantry',
    ),
    market_fresh: ensureMinPool(
      filterOutByRegex(
        filterByNameRegex(
          composePool(
            {
              products: op['Fruits-and-vegetables-based-foods'] ?? [],
              profile: 'market_fresh',
              suggestedFloor: 11,
            },
            { products: op['Fruits'] ?? [], profile: 'market_fresh', suggestedFloor: 10 },
            { products: op['Vegetables'] ?? [], profile: 'market_fresh', suggestedFloor: 9 },
            {
              products: filterByTags(dummyProducts, [
                'fresh',
                'fruit',
                'vegetable',
                'organic',
                'milk',
                'egg',
                'cheese',
              ]),
              profile: 'market_fresh',
              suggestedFloor: 10,
            },
          ),
          marketFreshRegex,
        ),
        new RegExp(`${tobaccoRegex.source}`, 'i'),
      ),
      120,
      marketFreshFallback,
      'market_fresh',
    ),
    market_home: ensureMinPool(
      composePool(
        {
          products: [
            ...(dummyByCategory.get('home-decoration') ?? []),
            ...(dummyByCategory.get('kitchen-accessories') ?? []),
            ...(dummyByCategory.get('furniture') ?? []),
            ...(dummyByCategory.get('mobile-accessories') ?? []),
            ...(dummyByCategory.get('sports-accessories') ?? []),
          ],
          profile: 'market_home',
          suggestedFloor: 30,
        },
        { products: op['Paper products'] ?? [], profile: 'market_home', suggestedFloor: 12 },
      ),
      120,
      marketHomeFallback,
      'market_home',
    ),
    market_pet: ensureMinPool(
      composePool(
        { products: op['Pet supplies'] ?? [], profile: 'market_pet', suggestedFloor: 18 },
        { products: op['Pet food'] ?? [], profile: 'market_pet', suggestedFloor: 16 },
      ),
      70,
      marketPetFallback,
      'market_pet',
    ),

    fashion_clothing: ensureMinPool(
      filterByRegex(
        filterOutByRegex(
          composePool(
            { products: op['Clothing'] ?? [], profile: 'fashion_clothing', suggestedFloor: 95 },
            {
              products: [
                ...(dummyByCategory.get('mens-shirts') ?? []),
                ...(dummyByCategory.get('womens-dresses') ?? []),
                ...(dummyByCategory.get('tops') ?? []),
              ],
              profile: 'fashion_clothing',
              suggestedFloor: 85,
            },
          ),
          new RegExp(`${foodWordRegex.source}|${vehicleWordRegex.source}`, 'i'),
        ),
        clothingWordRegex,
      ),
      140,
      filterByRegex(fashionFallback, clothingWordRegex),
      'fashion_clothing',
    ),
    fashion_shoes: ensureMinPool(
      filterByRegex(
        filterOutByRegex(
          composePool(
            { products: op['Shoes'] ?? [], profile: 'fashion_shoes', suggestedFloor: 130 },
            {
              products: [
                ...(dummyByCategory.get('mens-shoes') ?? []),
                ...(dummyByCategory.get('womens-shoes') ?? []),
              ],
              profile: 'fashion_shoes',
              suggestedFloor: 120,
            },
          ),
          new RegExp(`${foodWordRegex.source}|${vehicleWordRegex.source}`, 'i'),
        ),
        shoeWordRegex,
      ),
      100,
      filterByRegex(fashionFallback, shoeWordRegex),
      'fashion_shoes',
    ),
    fashion_accessories: ensureMinPool(
      filterByRegex(
        filterOutByRegex(
          composePool(
            { products: op['Jewelry'] ?? [], profile: 'fashion_accessories', suggestedFloor: 65 },
            {
              products: [
                ...(dummyByCategory.get('womens-jewellery') ?? []),
                ...(dummyByCategory.get('womens-bags') ?? []),
                ...(dummyByCategory.get('sunglasses') ?? []),
                ...(dummyByCategory.get('mens-watches') ?? []),
                ...(dummyByCategory.get('womens-watches') ?? []),
              ],
              profile: 'fashion_accessories',
              suggestedFloor: 55,
            },
          ),
          new RegExp(
            `${foodWordRegex.source}|${vehicleWordRegex.source}|${pharmacyWordRegex.source}`,
            'i',
          ),
        ),
        accessoryWordRegex,
      ),
      90,
      filterByRegex(fashionFallback, accessoryWordRegex),
      'fashion_accessories',
    ),
    kawaii_stationery: ensureMinPool(
      composePool(
        { products: op['Paper products'] ?? [], profile: 'kawaii_stationery', suggestedFloor: 12 },
        { products: op['Stationery'] ?? [], profile: 'kawaii_stationery', suggestedFloor: 11 },
      ),
      110,
      kawaiFallback,
      'kawaii_stationery',
    ),
    kawaii_plush: ensureMinPool(
      composePool({ products: op['Toys'] ?? [], profile: 'kawaii_plush', suggestedFloor: 35 }),
      90,
      kawaiFallback,
      'kawaii_plush',
    ),
    kawaii_gifts: ensureMinPool(
      composePool(
        { products: op['Toys'] ?? [], profile: 'kawaii_gifts', suggestedFloor: 28 },
        { products: op['Paper products'] ?? [], profile: 'kawaii_gifts', suggestedFloor: 15 },
        {
          products: [
            ...(dummyByCategory.get('home-decoration') ?? []),
            ...(dummyByCategory.get('womens-bags') ?? []),
          ],
          profile: 'kawaii_gifts',
          suggestedFloor: 32,
        },
      ),
      100,
      kawaiFallback,
      'kawaii_gifts',
    ),

    food_pizzas: ensureMinPool(
      composePool({ products: mealsPizza, profile: 'food_pizzas', suggestedFloor: 38 }),
      80,
      foodDishFallback,
      'food_pizzas',
    ),
    food_pastas: ensureMinPool(
      composePool({ products: mealsPasta, profile: 'food_pastas', suggestedFloor: 28 }),
      80,
      foodDishFallback,
      'food_pastas',
    ),
    food_starters: ensureMinPool(
      composePool({ products: mealsStarter, profile: 'food_starters', suggestedFloor: 18 }),
      80,
      foodDishFallback,
      'food_starters',
    ),
    food_mains: ensureMinPool(
      composePool({ products: mealsMains, profile: 'food_mains', suggestedFloor: 30 }),
      160,
      foodDishFallback,
      'food_mains',
    ),
    food_desserts: ensureMinPool(
      composePool({ products: mealsDessert, profile: 'food_desserts', suggestedFloor: 16 }),
      80,
      foodDishFallback,
      'food_desserts',
    ),
    food_beverages: ensureMinPool(
      composePool({ products: beverageCatalog, profile: 'food_beverages', suggestedFloor: 8 }),
      90,
      foodBeverageFallback,
      'food_beverages',
    ),
    food_combos: ensureMinPool(
      composePool({ products: comboMeals, profile: 'food_combos', suggestedFloor: 48 }),
      100,
      foodComboFallback,
      'food_combos',
    ),
  };

  const counts: Record<string, number> = {
    dummyProducts: dummyProducts.length,
    mealProducts: mealProducts.length,
  };

  for (const [key, value] of Object.entries(profilePools)) {
    counts[`profile:${key}`] = value.length;
  }

  return {
    byProfile: profilePools,
    metadata: {
      fetchedAt: new Date().toISOString(),
      counts,
    },
  };
}
