// Development-only: one fictional, fully stocked store for every active
// business category that has no active store. Products, prices and stores are
// illustrative. Photos come from Wikimedia Commons (free licenses), found with
// the local Firecrawl MCP server and credited in uploads/commons/CREDITS.json.
// Idempotent: rerunning updates the same rows (matched by slug / email).
//
// Usage: NODE_ENV=development DATABASE_URL=... SEED_PASSWORD=... node scripts/seed-empty-categories.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

assert.equal(process.env.NODE_ENV, 'development');
const require = createRequire(new URL('../../BackendAdminweb/package.json', import.meta.url));
const bcrypt = require('bcrypt');

const UPLOADS = fileURLToPath(new URL('../../BackendAdminweb/uploads/commons/', import.meta.url));
const PUBLIC_BASE = 'http://localhost:3001/uploads/commons/';
const FIRECRAWL = process.env.FIRECRAWL_MCP_URL ?? 'http://127.0.0.1:3003/mcp';
const PASSWORD = process.env.SEED_PASSWORD;
assert.ok(PASSWORD, 'SEED_PASSWORD is required');
const LICENSES = /^(cc0|cc[- ]by(-sa)?[- ]?\d|public domain|pd)/i;
const UA = 'FastGo local development catalog/1.0';

const p = (name, price, query, offer) => ({ name, price, query, offer });

// Short real-sounding product copy for the seed (neutral Spanish).
const DESCRIPTIONS = {
  'Espresso doble': 'Doble carga de café de altura, cuerpo intenso y crema dorada.',
  'Cappuccino': 'Espresso con leche vaporizada y espuma cremosa, espolvoreado con cacao.',
  'Café latte': 'Espresso suave con abundante leche texturizada. Vaso de 12 oz.',
  'Café helado': 'Cold brew servido con hielo y un toque de leche. Refrescante para el calor.',
  'Cheesecake de maracuyá': 'Base de galleta, crema de queso y coulis de maracuyá de la zona.',
  'Torta de chocolate': 'Bizcocho húmedo de chocolate con fudge. Porción generosa.',
  'Brownie con nueces': 'Brownie denso y chocolatoso con trozos de nuez.',
  'Croissant de mantequilla': 'Hojaldrado y crocante, horneado cada mañana.',
  'Sánguche de pollo': 'Pollo deshilachado, lechuga, tomate y mayonesa en pan francés.',
  'Triple de palta': 'Pan de molde con palta, tomate y huevo. Clásico y contundente.',
  'Empanada de carne': 'Masa horneada rellena de carne, cebolla, aceituna y huevo.',
  'Jugo de naranja': 'Naranjas exprimidas al momento, sin azúcar añadida. 400 ml.',
  'Hamburguesa clásica': 'Carne de res a la parrilla, lechuga, tomate y salsas. Incluye papas.',
  'Hamburguesa doble queso': 'Doble carne y doble queso cheddar derretido. Incluye papas.',
  'Hamburguesa con huevo y plátano': 'La royal de la selva: carne, huevo frito y plátano maduro.',
  'Hamburguesa de pollo': 'Filete de pollo crocante, lechuga y mayonesa de la casa.',
  'Pollo broaster 2 piezas': 'Pollo crujiente por fuera y jugoso por dentro, con papas y ensalada.',
  'Alitas BBQ x8': 'Ocho alitas bañadas en salsa BBQ ahumada, con papas.',
  'Salchipapa clásica': 'Papas fritas con hot dog en rodajas y cremas al gusto.',
  'Papas fritas grandes': 'Porción grande de papas fritas doradas y crocantes.',
  'Gaseosa 500 ml': 'Gaseosa personal bien helada. Sabor según disponibilidad.',
  'Chicha morada 1 L': 'Hecha con maíz morado, piña y canela. Jarra de un litro.',
  'Limonada frozen': 'Limonada licuada con hielo, dulce y bien ácida.',
  'Malteada de fresa': 'Helado de vainilla y fresas licuadas con leche. 16 oz.',
  'Martillo de uña 16 oz': 'Cabeza de acero forjado y mango antivibración. Para clavar y extraer.',
  'Juego de destornilladores x6': 'Tres planos y tres estrella, puntas imantadas y mango ergonómico.',
  'Alicate universal 8"': 'Corta, sujeta y dobla cable. Mangos aislados.',
  'Wincha 5 m': 'Cinta métrica con freno y clip para cinturón. Carcasa resistente.',
  'Foco LED 12 W': 'Luz blanca equivalente a 100 W, rosca E27. Ahorra energía.',
  'Extensión 5 m con 3 tomas': 'Cable de 5 metros con tres tomacorrientes e interruptor.',
  'Cinta aislante': 'Cinta de PVC para empalmes eléctricos. Rollo de 10 m.',
  'Taladro percutor 600 W': 'Perfora madera, metal y concreto. Velocidad variable y reversa.',
  'Llave de paso 1/2"': 'Válvula de bronce para tubería de agua de media pulgada.',
  'Llave stilson 14"': 'Llave para tubos de acero, mandíbula ajustable.',
  'Pintura látex blanca 1 gl': 'Látex lavable de acabado mate para interiores. Un galón.',
  'Brocha de 3"': 'Cerdas suaves para pintura látex y esmalte.',
  'Six pack cerveza rubia': 'Seis botellas de cerveza rubia bien heladas.',
  'Cerveza artesanal IPA': 'IPA lupulada de cervecería peruana, amargor marcado. 330 ml.',
  'Cerveza negra 620 ml': 'Cerveza negra dulce y maltosa, botella retornable.',
  'Caja cerveza x12 latas': 'Doce latas de 355 ml, ideales para la reunión.',
  'Vino tinto borgoña 750 ml': 'Vino tinto dulce y frutado, para acompañar comidas.',
  'Vino blanco seco': 'Vino blanco fresco y ligero. Sírvelo bien frío.',
  'Pisco quebranta 700 ml': 'Pisco puro de uva quebranta, perfecto para pisco sour.',
  'Ron añejo 750 ml': 'Ron añejado con notas de vainilla y madera.',
  'Hielo en bolsa 3 kg': 'Hielo en cubos para tus bebidas.',
  'Agua tónica 1.5 L': 'Agua tónica para preparar tus tragos.',
  'Piqueo de maní salado': 'Maní tostado y salado, bolsa para compartir.',
  'Vasos descartables x25': 'Paquete de 25 vasos de 12 oz.',
  'Croquetas perro adulto 3 kg': 'Alimento balanceado completo para perros adultos de todas las razas.',
  'Croquetas gato 1.5 kg': 'Alimento seco para gatos adultos, con taurina para su salud visual.',
  'Comida húmeda gato x3': 'Tres sobres de comida húmeda en salsa, sabores surtidos.',
  'Snacks dentales perro': 'Premios que ayudan a limpiar los dientes y refrescar el aliento.',
  'Collar ajustable': 'Collar de nylon con hebilla de liberación rápida. Talla regulable.',
  'Correa retráctil 5 m': 'Correa extensible hasta 5 m con botón de freno.',
  'Cama acolchada mediana': 'Cama suave y lavable para perros o gatos medianos.',
  'Juguete pelota de goma': 'Pelota resistente para morder y jugar a buscar.',
  'Shampoo para perro 500 ml': 'Limpia y deja el pelaje suave, con pH para mascotas.',
  'Arena para gato 5 kg': 'Arena aglutinante que controla los olores.',
  'Cepillo de cerdas': 'Retira el pelo muerto y da brillo al pelaje.',
  'Transportadora para mascota': 'Kennel con ventilación y puerta segura para gatos y perros pequeños.',
  'Audífonos inalámbricos': 'Audífonos bluetooth con estuche de carga y micrófono para llamadas.',
  'Audífonos de diadema': 'Sonido envolvente y almohadillas cómodas, con cable de 3.5 mm.',
  'Parlante bluetooth': 'Parlante portátil resistente a salpicaduras, hasta 8 horas de batería.',
  'Micrófono de solapa': 'Micrófono lavalier para grabar videos y clases desde el celular.',
  'Cargador rápido 20 W': 'Cargador USB-C de carga rápida, compatible con iPhone y Android.',
  'Cable USB-C 1 m': 'Cable reforzado para carga y datos.',
  'Power bank 10000 mAh': 'Batería portátil con dos salidas, carga tu celular hasta dos veces.',
  'Soporte de celular para auto': 'Se fija a la rejilla de ventilación y gira 360°.',
  'Mouse inalámbrico': 'Mouse silencioso con receptor USB y batería de larga duración.',
  'Teclado USB': 'Teclado en español, teclas silenciosas y resistente a derrames.',
  'Memoria USB 64 GB': 'USB 3.0 compacta para tus archivos.',
  'Webcam HD 1080p': 'Cámara Full HD con micrófono, ideal para clases y videollamadas.',
};

// [code, store, slug, email, description, coverQuery, mode, categories{name: products}]
const STORES = [
  {
    code: 'CAFETERA', name: 'Café Huallaga', slug: 'cafe-huallaga', owner: 'Rosa',
    description: 'Café de altura de la selva central, postres y sánguches recién hechos.',
    cover: 'barista espresso machine cafe', catalog: 'food', prep: 12,
    categories: {
      'Cafés': [p('Espresso doble', 7, 'espresso cup'), p('Cappuccino', 9.5, 'cappuccino cup', 7.9), p('Café latte', 9, 'caffe latte glass'), p('Café helado', 11, 'iced coffee', 9.5)],
      'Postres': [p('Cheesecake de maracuyá', 12, 'cheesecake slice'), p('Torta de chocolate', 10, 'chocolate cake slice', 8.5), p('Brownie con nueces', 7.5, 'brownie walnut'), p('Croissant de mantequilla', 6, 'croissant')],
      'Sánguches': [p('Sánguche de pollo', 13, 'chicken sandwich'), p('Triple de palta', 11, 'sandwich avocado'), p('Empanada de carne', 6.5, 'empanada'), p('Jugo de naranja', 8, 'orange juice glass')],
    },
  },
  {
    code: 'FAST_FOOD', name: 'Brasa Burger Express', slug: 'brasa-burger-express', owner: 'Luis',
    description: 'Hamburguesas a la parrilla, broaster crocante y salchipapas al toque.',
    cover: 'hamburger and french fries', catalog: 'food', prep: 18,
    categories: {
      'Hamburguesas': [p('Hamburguesa clásica', 14, 'hamburger'), p('Hamburguesa doble queso', 19, 'cheeseburger', 16), p('Hamburguesa con huevo y plátano', 17, 'burger fried egg'), p('Hamburguesa de pollo', 15, 'chicken burger')],
      'Pollo y papas': [p('Pollo broaster 2 piezas', 16, 'fried chicken', 13.5), p('Alitas BBQ x8', 22, 'chicken wings barbecue'), p('Salchipapa clásica', 12, 'salchipapa'), p('Papas fritas grandes', 8, 'french fries')],
      'Bebidas': [p('Gaseosa 500 ml', 4, 'soda bottle'), p('Chicha morada 1 L', 9, 'chicha morada drink glass', 7.5), p('Limonada frozen', 8, 'lemonade drink'), p('Malteada de fresa', 11, 'strawberry milkshake')],
    },
  },
  {
    code: 'FERRETERA', name: 'Ferretería El Constructor', slug: 'ferreteria-el-constructor', owner: 'Carlos',
    description: 'Herramientas, electricidad y gasfitería para tu obra o tu casa.',
    cover: 'tools shop shelves hammers', catalog: 'retail', prep: 25,
    categories: {
      'Herramientas': [p('Martillo de uña 16 oz', 28, 'claw hammer'), p('Juego de destornilladores x6', 32, 'screwdriver set', 26.9), p('Alicate universal 8"', 24, 'pliers tool'), p('Wincha 5 m', 15, 'tape measure')],
      'Electricidad': [p('Foco LED 12 W', 9, 'led light bulb', 7.5), p('Extensión 5 m con 3 tomas', 22, 'power strip extension cord'), p('Cinta aislante', 3.5, 'insulating tape'), p('Taladro percutor 600 W', 189, 'power drill', 159)],
      'Gasfitería y pintura': [p('Llave de paso 1/2"', 18, 'ball valve'), p('Llave stilson 14"', 38, 'pipe wrench'), p('Pintura látex blanca 1 gl', 45, 'white paint gallon can'), p('Brocha de 3"', 8, 'paint brush')],
    },
  },
  {
    code: 'LICORERA', name: 'La Bodeguita Licores', slug: 'la-bodeguita-licores', owner: 'Miguel',
    description: 'Cervezas heladas, vinos, piscos y todo para tu reunión. Solo mayores de 18.',
    cover: 'liquor store shelves bottles', catalog: 'retail', prep: 15,
    categories: {
      'Cervezas': [p('Six pack cerveza rubia', 32, 'beer bottles', 27.9), p('Cerveza artesanal IPA', 12, 'craft beer ipa'), p('Cerveza negra 620 ml', 8.5, 'dark beer glass'), p('Caja cerveza x12 latas', 58, 'beer cans', 52)],
      'Vinos y piscos': [p('Vino tinto borgoña 750 ml', 24, 'red wine bottle'), p('Vino blanco seco', 35, 'white wine glass'), p('Pisco quebranta 700 ml', 48, 'pisco bottle', 42), p('Ron añejo 750 ml', 55, 'rum bottle')],
      'Para la reunión': [p('Hielo en bolsa 3 kg', 6, 'ice cubes'), p('Agua tónica 1.5 L', 7, 'tonic water'), p('Piqueo de maní salado', 5, 'salted peanuts'), p('Vasos descartables x25', 6.5, 'plastic cups', 5)],
    },
  },
  {
    code: 'MASCOTAS', name: 'Patitas Pet Shop', slug: 'patitas-pet-shop', owner: 'Andrea',
    description: 'Alimento, accesorios y cuidado para perros y gatos.',
    cover: 'pet shop store', catalog: 'retail', prep: 20,
    categories: {
      'Alimento': [p('Croquetas perro adulto 3 kg', 49, 'dog food kibble', 42), p('Croquetas gato 1.5 kg', 32, 'cat food dry'), p('Comida húmeda gato x3', 12, 'wet cat food'), p('Snacks dentales perro', 15, 'dog treats')],
      'Accesorios': [p('Collar ajustable', 18, 'dog collar'), p('Correa retráctil 5 m', 39, 'dog leash', 33), p('Cama acolchada mediana', 75, 'dog bed'), p('Juguete pelota de goma', 9, 'dog toy ball')],
      'Higiene': [p('Shampoo para perro 500 ml', 22, 'dog shampoo bath'), p('Arena para gato 5 kg', 25, 'cat litter box', 21), p('Cepillo de cerdas', 16, 'pet grooming brush'), p('Transportadora para mascota', 59, 'pet carrier')],
    },
  },
  {
    code: 'TECNOLOGA', name: 'TecnoSelva', slug: 'tecnoselva', owner: 'Diego',
    description: 'Accesorios de celular y computo con garantía y entrega rápida.',
    cover: 'electronics store', catalog: 'retail', prep: 20,
    categories: {
      'Audio': [p('Audífonos inalámbricos', 89, 'wireless earbuds', 74.9), p('Audífonos de diadema', 65, 'headphones'), p('Parlante bluetooth', 79, 'bluetooth speaker', 69), p('Micrófono de solapa', 35, 'lavalier microphone')],
      'Celular': [p('Cargador rápido 20 W', 39, 'usb charger'), p('Cable USB-C 1 m', 15, 'usb-c cable'), p('Power bank 10000 mAh', 69, 'power bank', 59), p('Soporte de celular para auto', 25, 'car phone holder')],
      'Cómputo': [p('Mouse inalámbrico', 35, 'computer mouse wireless'), p('Teclado USB', 45, 'computer keyboard'), p('Memoria USB 64 GB', 29, 'usb flash drive', 24.9), p('Webcam HD 1080p', 99, 'webcam')],
    },
  },
];
const missingCopy = STORES.flatMap((s) => Object.values(s.categories).flat()).filter((i) => !DESCRIPTIONS[i.name]);
assert.deepEqual(missingCopy.map((i) => i.name), [], 'every product needs a description');

const slugify = (v) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function firecrawlSearch(query) {
  const res = await fetch(FIRECRAWL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'firecrawl_search', arguments: { query: `${query} wikimedia commons file`, limit: 10 } } }),
    signal: AbortSignal.timeout(90000),
  });
  const line = (await res.text()).split('\n').find((l) => l.startsWith('data: '));
  const payload = JSON.parse(line.slice(6));
  const text = payload.result?.content?.[0]?.text ?? '';
  assert(!payload.result?.isError, text.slice(0, 200));
  return (JSON.parse(text).data?.web ?? [])
    .map((r) => r.url)
    .filter((u) => /commons\.wikimedia\.org\/wiki\/File:.+\.(jpe?g|png)$/i.test(decodeURIComponent(u)));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Commons throttles bursts with HTTP 429 (sometimes as a plain-text 200), so
// space every API call and back off before retrying.
async function commonsApi(url) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(1200 * 2 ** attempt);
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    const body = await res.text();
    if (res.ok && body.startsWith('{')) return JSON.parse(body);
  }
  throw new Error('Commons API no responde (limite de solicitudes)');
}

// Same source, searched by Commons itself: used when keyless Firecrawl
// returns nothing (its free search quota silently answers with no results).
async function commonsSearch(query) {
  const api = `https://commons.wikimedia.org/w/api.php?action=query&format=json&list=search&srnamespace=6&srlimit=10&srsearch=${encodeURIComponent(`${query} filetype:bitmap`)}`;
  return ((await commonsApi(api)).query?.search ?? [])
    .map((r) => `https://commons.wikimedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`)
    .filter((u) => /\.(jpe?g|png)$/i.test(u));
}

async function searchFiles(query) {
  const found = await firecrawlSearch(query).catch(() => []);
  return found.length ? { via: 'firecrawl', files: found } : { via: 'commons', files: await commonsSearch(query) };
}

// License, author and a 900px rendition straight from the Commons API.
async function commonsInfo(fileUrl) {
  const title = decodeURIComponent(fileUrl.split('/wiki/')[1]);
  const api = `https://commons.wikimedia.org/w/api.php?action=query&format=json&prop=imageinfo&iiprop=url|extmetadata|size|mime&iiurlwidth=900&titles=${encodeURIComponent(title)}`;
  const page = Object.values((await commonsApi(api)).query?.pages ?? {})[0];
  const info = page?.imageinfo?.[0];
  if (!info) return null;
  const meta = info.extmetadata ?? {};
  const license = meta.LicenseShortName?.value ?? '';
  const author = (meta.Artist?.value ?? 'Unknown').replace(/<[^>]+>/g, '').trim();
  if (!LICENSES.test(license) || info.width < 500 || !/image\/(jpeg|png)/.test(info.mime)) return null;
  return { url: info.thumburl ?? info.url, page: info.descriptionurl, license, author };
}

const credits = existsSync(UPLOADS + 'CREDITS.json') ? JSON.parse(readFileSync(UPLOADS + 'CREDITS.json', 'utf8')) : {};

// Returns the public URL of a local photo for [query], downloading it once.
async function photo(key, query) {
  const file = `${key}.jpg`;
  if (existsSync(UPLOADS + file) && credits[file]) return PUBLIC_BASE + file;
  const { via, files } = await searchFiles(query);
  for (const candidate of files) {
    const info = await commonsInfo(candidate).catch(() => null);
    if (!info) continue;
    const res = await fetch(info.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
    if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) continue;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length < 8000) continue;
    writeFileSync(UPLOADS + file, bytes);
    credits[file] = { query, author: info.author, license: info.license, source: info.page, foundVia: via };
    writeFileSync(UPLOADS + 'CREDITS.json', JSON.stringify(credits, null, 2));
    return PUBLIC_BASE + file;
  }
  console.log(`  sin foto libre para "${query}"`);
  return null;
}

mkdirSync(UPLOADS, { recursive: true });

// Phase 1: photos (network). Kept outside the DB transaction.
for (const store of STORES) {
  console.log(store.name);
  store.coverUrl = await photo(`${store.slug}--cover`, store.cover);
  for (const products of Object.values(store.categories)) {
    for (const item of products) item.imageUrl = await photo(`${store.slug}--${slugify(item.name)}`, item.query);
  }
}

// Phase 2: database, all or nothing.
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
try {
  await c.query('BEGIN');
  await c.query("SELECT pg_advisory_xact_lock(hashtext('fastgo-empty-categories'))");
  const hash = await bcrypt.hash(PASSWORD, 10);
  const { rows: [merchantRole] } = await c.query("SELECT id FROM roles WHERE code='merchant'");
  assert(merchantRole, 'Falta el rol merchant');

  for (const [i, s] of STORES.entries()) {
    const { rows: [cat] } = await c.query('SELECT id FROM business_categories WHERE code=$1 AND is_active', [s.code]);
    assert(cat, `Falta la categoria ${s.code}`);
    const email = `merchant.${s.slug.replace(/-/g, '')}@fastgo.pe`;

    const { rows: [user] } = await c.query(
      `INSERT INTO users (email, password_hash, auth_provider, first_name, last_name, status, is_email_verified)
       VALUES ($1,$2,'email',$3,'Comerciante','active',true)
       ON CONFLICT (email) DO UPDATE SET first_name=EXCLUDED.first_name, status='active'
       RETURNING id`, [email, hash, s.owner]);
    await c.query(
      `INSERT INTO user_roles (user_id, role_id, scope_type)
       SELECT $1,$2,'platform' WHERE NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id=$1 AND role_id=$2 AND scope_type='platform')`,
      [user.id, merchantRole.id]);

    let { rows: [merchant] } = await c.query('SELECT id FROM merchant_profiles WHERE owner_user_id=$1', [user.id]);
    if (!merchant) {
      ({ rows: [merchant] } = await c.query(
        "INSERT INTO merchant_profiles (owner_user_id, business_name, status) VALUES ($1,$2,'active') RETURNING id", [user.id, s.name]));
    }
    await c.query(
      `INSERT INTO merchant_users (merchant_id, user_id, role_code)
       SELECT $1,$2,'owner' WHERE NOT EXISTS (SELECT 1 FROM merchant_users WHERE merchant_id=$1 AND user_id=$2)`,
      [merchant.id, user.id]);

    const { rows: [store] } = await c.query(
      `INSERT INTO stores (merchant_id, business_category_id, name, slug, description, logo_url, cover_image_url,
                           service_mode, catalog_mode, status, min_order_amount, avg_rating, total_reviews)
       VALUES ($1,$2,$3,$4,$5,$6,$6,'delivery',$7,'active',10,$8,$9)
       ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, description=EXCLUDED.description, logo_url=EXCLUDED.logo_url,
         cover_image_url=EXCLUDED.cover_image_url, catalog_mode=EXCLUDED.catalog_mode, status='active'
       RETURNING id`,
      [merchant.id, cat.id, s.name, s.slug, s.description, s.coverUrl, s.catalog, (4.4 + (i % 5) / 10).toFixed(1), 40 + i * 17]);

    let { rows: [branch] } = await c.query('SELECT id FROM store_branches WHERE store_id=$1 ORDER BY created_at LIMIT 1', [store.id]);
    if (!branch) {
      const { rows: [address] } = await c.query(
        `INSERT INTO addresses (label, contact_name, country_code, region, province, district, city, address_line1, reference, latitude, longitude)
         VALUES ('Sucursal principal',$1,'PE','Huanuco','Leoncio Prado','Rupa-Rupa','Tingo Maria',$2,'Direccion ficticia de desarrollo',$3,$4) RETURNING id`,
        [s.name, `Jr. Ficticio ${120 + i * 35}`, (-9.2970 + i * 0.0012).toFixed(5), (-75.9985 - i * 0.0011).toFixed(5)]);
      ({ rows: [branch] } = await c.query(
        `INSERT INTO store_branches (store_id, address_id, name, status, accepts_orders, avg_prep_time_minutes)
         VALUES ($1,$2,$3,'active',true,$4) RETURNING id`, [store.id, address.id, `${s.name} Centro`, s.prep]));
    }
    await c.query("UPDATE store_branches SET status='active', accepts_orders=true WHERE id=$1", [branch.id]);

    let order = 0;
    for (const [categoryName, products] of Object.entries(s.categories)) {
      const { rows: [{ id: categoryId }] } = await c.query(
        `INSERT INTO catalog_categories (store_id, name, slug, sort_order, is_active) VALUES ($1,$2,$3,$4,true)
         ON CONFLICT (store_id, slug) DO UPDATE SET name=EXCLUDED.name, sort_order=EXCLUDED.sort_order, is_active=true
         RETURNING id`, [store.id, categoryName, slugify(categoryName), ++order]);

      for (const item of products) {
        const slug = slugify(item.name);
        const values = [categoryId, s.catalog === 'food' ? 'food_item' : 'retail_product', item.name,
          DESCRIPTIONS[item.name], item.imageUrl, item.price, Boolean(item.offer), item.offer ?? null];
        let { rows: [catalogItem] } = await c.query('SELECT id FROM catalog_items WHERE store_id=$1 AND slug=$2', [store.id, slug]);
        if (catalogItem) {
          await c.query(
            `UPDATE catalog_items SET category_id=$2, item_type=$3, name=$4, description=$5, image_url=$6,
               base_price_amount=$7, is_on_offer=$8, offer_price_amount=$9, is_active=true WHERE id=$1`,
            [catalogItem.id, ...values]);
        } else {
          ({ rows: [catalogItem] } = await c.query(
            `INSERT INTO catalog_items (store_id, slug, category_id, item_type, name, description, image_url,
               base_price_amount, is_on_offer, offer_price_amount, is_active)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true) RETURNING id`, [store.id, slug, ...values]));
        }
        // Branch price equals the base price so every screen shows the same discount.
        await c.query(
          `INSERT INTO branch_catalog_items (branch_id, catalog_item_id, price_amount, availability_mode, is_available, stock_qty)
           SELECT $1,$2,$3,'manual',true,100 WHERE NOT EXISTS (SELECT 1 FROM branch_catalog_items WHERE branch_id=$1 AND catalog_item_id=$2)`,
          [branch.id, catalogItem.id, item.price]);
        await c.query('UPDATE branch_catalog_items SET price_amount=$3, is_available=true WHERE branch_id=$1 AND catalog_item_id=$2',
          [branch.id, catalogItem.id, item.price]);
      }
    }
    console.log(`OK ${s.name} <${email}>`);
  }
  await c.query('COMMIT');
} catch (error) {
  await c.query('ROLLBACK');
  throw error;
} finally {
  await c.end();
}
