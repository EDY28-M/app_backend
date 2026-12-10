import { BusinessCode, CatalogItemKind, ProfileKey } from './types';

export const PLACEHOLDER_IMAGE_REGEX =
  /(placehold|picsum|dummyimage|placeholder|lorempixel|loremflickr|via\.placeholder)/i;

export const GENERIC_NAME_REGEX = /\b(producto|item)\s*\d+\b/i;
export const GENERIC_SLUG_REGEX = /(producto|item)-?\d+/i;

export function normalizeSpaces(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function slugify(value: string): string {
  return normalizeSpaces(value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 180);
}

export function uniqueSlug(baseName: string, used: Set<string>): string {
  const base = slugify(baseName) || 'item-catalogo';
  if (!used.has(base)) {
    used.add(base);
    return base;
  }

  let i = 2;
  while (i < 10_000) {
    const candidate = `${base}-${i}`.slice(0, 200);
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
    i += 1;
  }

  const fallback = `${base}-${Date.now()}`.slice(0, 200);
  used.add(fallback);
  return fallback;
}

export function isWeakDescription(description: string | null): boolean {
  return !description || normalizeSpaces(description).length < 16;
}

export function isGenericName(name: string): boolean {
  return GENERIC_NAME_REGEX.test(name);
}

export function isGenericSlug(slug: string): boolean {
  return GENERIC_SLUG_REGEX.test(slug);
}

export function isPlaceholderImage(url: string | null): boolean {
  if (!url) return true;
  return PLACEHOLDER_IMAGE_REGEX.test(url);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

export function deterministicPrice(
  seed: string,
  range: { min: number; max: number },
): number {
  const hashed = hashString(seed);
  const fraction = (hashed % 1000) / 1000;
  const raw = range.min + (range.max - range.min) * fraction;
  return Number(raw.toFixed(2));
}

export function pickOffer(seed: string, basePrice: number): {
  isOnOffer: boolean;
  offerPrice: number | null;
} {
  const hashed = hashString(seed);
  const enabled = hashed % 9 <= 1;
  if (!enabled || basePrice <= 5) {
    return { isOnOffer: false, offerPrice: null };
  }

  const discount = 0.08 + ((hashed % 5) * 0.03);
  const offerPrice = Number((basePrice * (1 - discount)).toFixed(2));
  if (offerPrice <= 0 || offerPrice >= basePrice) {
    return { isOnOffer: false, offerPrice: null };
  }

  return { isOnOffer: true, offerPrice };
}

export function inferProfile(
  businessCode: BusinessCode,
  categoryName: string | null,
  categorySlug: string | null,
): ProfileKey {
  const text = `${categoryName ?? ''} ${categorySlug ?? ''}`.toLowerCase();

  if (businessCode === 'FARMACIA') {
    if (/vitamin/.test(text)) return 'pharmacy_vitamins';
    if (/primeros-auxilios|first-aid/.test(text)) return 'pharmacy_first_aid';
    if (/bebe|infantil/.test(text)) return 'pharmacy_baby';
    if (/derm|cuidado|higiene|adulto-mayor/.test(text)) {
      return 'pharmacy_personal_care';
    }
    return 'pharmacy_medicines';
  }

  if (businessCode === 'COMIDA' || businessCode === 'restaurant') {
    if (/pizza/.test(text)) return 'food_pizzas';
    if (/pasta/.test(text)) return 'food_pastas';
    if (/postre/.test(text)) return 'food_desserts';
    if (/bebida/.test(text)) return 'food_beverages';
    if (/combo/.test(text)) return 'food_combos';
    if (/entrada/.test(text)) return 'food_starters';
    return 'food_mains';
  }

  if (businessCode === 'BOUTIQUE_ROPA') {
    if (/zapato/.test(text)) return 'fashion_shoes';
    if (/accesorio|joya/.test(text)) return 'fashion_accessories';
    if (/papeleria/.test(text)) return 'kawaii_stationery';
    if (/peluche/.test(text)) return 'kawaii_plush';
    if (/regalo|decoracion/.test(text)) return 'kawaii_gifts';
    return 'fashion_clothing';
  }

  if (/bebida|jugo/.test(text)) return 'market_beverages';
  if (/snack/.test(text)) return 'market_snacks';
  if (/limpieza/.test(text)) return 'market_cleaning';
  if (/mascota/.test(text)) return 'market_pet';
  if (/hogar|cocina/.test(text)) return 'market_home';
  if (/fruta|verdura|carne/.test(text)) return 'market_fresh';

  return 'market_pantry';
}

export function inferKind(profile: ProfileKey): CatalogItemKind {
  if (profile === 'food_combos') return 'combo';
  if (profile.startsWith('food_')) return 'food_item';
  return 'retail_product';
}

export function profilePriceRange(profile: ProfileKey): { min: number; max: number } {
  switch (profile) {
    case 'pharmacy_medicines':
      return { min: 7.5, max: 45 };
    case 'pharmacy_vitamins':
      return { min: 18, max: 85 };
    case 'pharmacy_first_aid':
      return { min: 6, max: 60 };
    case 'pharmacy_personal_care':
      return { min: 8, max: 70 };
    case 'pharmacy_baby':
      return { min: 10, max: 95 };
    case 'market_beverages':
      return { min: 2.5, max: 15 };
    case 'market_snacks':
      return { min: 3, max: 22 };
    case 'market_cleaning':
      return { min: 6, max: 55 };
    case 'market_pantry':
      return { min: 4, max: 40 };
    case 'market_fresh':
      return { min: 3.5, max: 35 };
    case 'market_home':
      return { min: 12, max: 130 };
    case 'market_pet':
      return { min: 6, max: 75 };
    case 'fashion_clothing':
      return { min: 35, max: 210 };
    case 'fashion_shoes':
      return { min: 55, max: 260 };
    case 'fashion_accessories':
      return { min: 18, max: 160 };
    case 'kawaii_stationery':
      return { min: 3, max: 45 };
    case 'kawaii_plush':
      return { min: 18, max: 90 };
    case 'kawaii_gifts':
      return { min: 12, max: 130 };
    case 'food_pizzas':
      return { min: 22, max: 88 };
    case 'food_pastas':
      return { min: 18, max: 58 };
    case 'food_starters':
      return { min: 10, max: 36 };
    case 'food_mains':
      return { min: 17, max: 70 };
    case 'food_desserts':
      return { min: 8, max: 30 };
    case 'food_beverages':
      return { min: 4, max: 18 };
    case 'food_combos':
      return { min: 35, max: 99 };
    default:
      return { min: 5, max: 40 };
  }
}

export function profileDescription(
  profile: ProfileKey,
  name: string,
  brand: string | null,
  sourceDescription: string,
): string {
  const source = normalizeSpaces(sourceDescription || '');
  if (source.length >= 28) {
    return source.slice(0, 180);
  }

  const brandText = brand ? ` Marca ${brand}.` : '';

  switch (profile) {
    case 'pharmacy_medicines':
      return `Presentación original para alivio de síntomas comunes.${brandText}`;
    case 'pharmacy_vitamins':
      return `Suplemento de uso diario para reforzar el bienestar.${brandText}`;
    case 'pharmacy_first_aid':
      return `Producto esencial para botiquín y atención inmediata en casa.${brandText}`;
    case 'pharmacy_personal_care':
      return `Cuidado personal para rutina diaria con formulación confiable.${brandText}`;
    case 'pharmacy_baby':
      return `Cuidado delicado para bebés y piel sensible.${brandText}`;
    case 'market_beverages':
      return `Bebida lista para consumo, ideal para cualquier momento.${brandText}`;
    case 'market_snacks':
      return `Snack práctico y crujiente para compartir o consumir al paso.${brandText}`;
    case 'market_cleaning':
      return `Limpieza eficiente para el hogar con rendimiento diario.${brandText}`;
    case 'market_pantry':
      return `Producto de despensa para abastecimiento semanal.${brandText}`;
    case 'market_fresh':
      return `Producto fresco seleccionado para cocina diaria.${brandText}`;
    case 'market_home':
      return `Artículo funcional para organización y uso del hogar.${brandText}`;
    case 'market_pet':
      return `Producto para cuidado y bienestar de mascotas.${brandText}`;
    case 'fashion_clothing':
      return `Prenda de tendencia con acabado cómodo para uso urbano.${brandText}`;
    case 'fashion_shoes':
      return `Calzado con diseño moderno y uso versátil.${brandText}`;
    case 'fashion_accessories':
      return `Accesorio para complementar looks casuales y formales.${brandText}`;
    case 'kawaii_stationery':
      return `Artículo de papelería kawaii para estudio y organización.${brandText}`;
    case 'kawaii_plush':
      return `Peluche decorativo de textura suave y estilo kawaii.${brandText}`;
    case 'kawaii_gifts':
      return `Regalo temático con diseño creativo y acabado atractivo.${brandText}`;
    case 'food_pizzas':
      return `Pizza elaborada al momento con ingredientes balanceados.`;
    case 'food_pastas':
      return `Pasta servida en porción completa y sabor casero.`;
    case 'food_starters':
      return `Entrada ideal para abrir la experiencia del menú.`;
    case 'food_mains':
      return `Plato de fondo preparado al estilo de la casa.`;
    case 'food_desserts':
      return `Postre para cierre dulce con buena porción.`;
    case 'food_beverages':
      return `Bebida para acompañar el menú principal.`;
    case 'food_combos':
      return `Combo con porción completa pensado para compartir.`;
    default:
      return `Producto ${name} con información comercial actualizada.${brandText}`;
  }
}

export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const safeConcurrency = Math.max(1, concurrency);
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function runner(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current], current);
    }
  }

  const runners = Array.from({ length: safeConcurrency }, () => runner());
  await Promise.all(runners);
  return results;
}

export function shuffleDeterministic<T>(items: T[], seed: string): T[] {
  const output = [...items];
  let state = hashString(seed) || 1;

  const random = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };

  for (let i = output.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [output[i], output[j]] = [output[j], output[i]];
  }

  return output;
}

export function pickRotated<T>(items: T[], index: number, rotationSeed: string): T {
  if (items.length === 0) {
    throw new Error('No hay elementos disponibles para pickRotated');
  }
  const offset = hashString(rotationSeed) % items.length;
  return items[(offset + index) % items.length];
}
