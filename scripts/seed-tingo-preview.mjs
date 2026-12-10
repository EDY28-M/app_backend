// Development-only catalog. Products, prices and photos are illustrative.
// The original catalog, orders and branch inventory are never overwritten.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

assert.equal(process.env.NODE_ENV, 'development');
const assets = fileURLToPath(new URL('../../flutter_app/assets/photos/', import.meta.url));
const commons = {
  tacacho: ['Tacacho_con_cecina.jpg', 'Mayimbu', 'CC BY-SA 4.0'],
  juane: ['Juane,_plato_emblema_de_la_selva_del_Perú.jpg', 'Neil Vega Murrieta', 'CC BY-SA 2.0'],
  ceviche: ['Ceviche_at_Peru.jpg', 'ProjectManhattan', 'CC0 1.0'],
  leche: ['Milk-bottle.jpg', 'FiveRings', 'CC BY 3.0'],
  cepillo: ['Cepillo_de_dientes.png', 'Roberto Ettore', 'CC BY 3.0'],
  jabon: ['Nature_Bar_soap_bar.jpg', 'MarliesVH', 'CC BY 4.0'],
  herramientas: ['Repair_tool_kit.jpg', 'Wilfredo Rodriguez', 'CC0 1.0'],
  cinta: ['Tape_measure_diagonal_1.jpg', 'Douglaspperkins', 'CC0 1.0'],
  destornillador: ['Screwdriver_Phillips.jpg', 'Hystiff', 'CC0 1.0'],
};
const images = new Map();
for (const [key,[file,author,license]] of Object.entries(commons)) {
  const filename = 'local_' + key + (file.endsWith('.png') ? '.png' : '.jpg');
  const page = 'https://commons.wikimedia.org/wiki/File:' + encodeURIComponent(file);
  const digest = createHash('md5').update(file).digest('hex');
  const url = 'https://upload.wikimedia.org/wikipedia/commons/' + digest[0] + '/' + digest.slice(0,2) + '/' + encodeURIComponent(file);
  try {
    if (!existsSync(assets + filename)) {
      const res = await fetch(url, {headers:{'User-Agent':'FastGo local development catalog/1.0'},signal:AbortSignal.timeout(12000)});
      assert(res.ok && res.headers.get('content-type')?.startsWith('image/'), 'HTTP ' + res.status);
      const bytes = Buffer.from(await res.arrayBuffer());
      assert(bytes.length > 1000 && bytes.length < 25 * 1024 * 1024);
      writeFileSync(assets + filename, bytes);
    }
    images.set(key, {asset:'assets/photos/'+filename, credit:author+' / '+license+' / '+page});
  } catch (error) { console.log('Image skipped:', key, error.message); }
}
const stock = (name) => ({asset:'assets/photos/'+name+'_1x1.webp',credit:'Foto referencial Unsplash; ver CREDITOS.md del proyecto.'});
const item = (name,price,image,group) => ({name,price,image:images.get(image) ?? (!commons[image] ? stock(image) : null),group});
const regional = [
  item('Tacacho con cecina',24,'tacacho','Platos regionales'),
  item('Juane de gallina',16,'juane','Platos regionales'),
  item('Pollo a la brasa',25,'chicken','Platos de fondo'),
  item('Limonada',7,'lemonade','Bebidas'),
];
const poultry = [item('Cuarto de pollo a la brasa',18,'chicken','Pollos'),item('Papas fritas',8,'fries','Acompanamientos'),item('Limonada',7,'lemonade','Bebidas')];
const cafe = [item('Cafe pasado',6,'coffee','Cafes'),item('Croissant',7,'croissant','Panaderia'),item('Pan artesanal',5,'bread','Panaderia'),item('Limonada',7,'lemonade','Bebidas')];
const market = [item('Arroz a granel',5.5,'rice','Abarrotes'),item('Leche',6.5,'leche','Lacteos'),item('Pan artesanal',5,'bread','Panaderia'),item('Jabon de tocador',5,'jabon','Higiene')];
const pharmacy = [item('Cepillo dental',6,'cepillo','Higiene bucal'),item('Jabon de tocador',5,'jabon','Cuidado personal'),item('Alcohol en gel',8.5,'sanitizer','Higiene')];
const hardware = [item('Juego de herramientas',89,'herramientas','Herramientas'),item('Cinta metrica',15,'cinta','Medicion'),item('Destornillador Phillips',12,'destornillador','Herramientas'),{...item('Surtido de herramientas manuales',35,'ferreteria','Herramientas'),image:{...stock('ferreteria'),credit:'Foto ilustrativa de una categoria de herramientas, no de un juego exacto. Ver CREDITOS.md.'}}];
const templates = {RESTAURANTE:regional,FAST_FOOD:poultry,CAFETERA:cafe,COMIDA:cafe,TIENDA:market,FARMACIA:pharmacy,FERRETERA:hardware,LICORERA:[item('Limonada',7,'lemonade','Bebidas sin alcohol')]};
const sourceFor = (name) => name.includes('Encanto') ? 'https://limeo.pe/restaurante/el-encanto-de-la-selva-tingo-maria' : name.toLowerCase().includes('ruben') ? 'https://www.restaurants10.com/PE/Tingo-Mar%C3%ADa/339554934154977/Poller%C3%ADa-Rub%C3%A9n' : name.includes('Lukita') ? 'https://superlukita.com/productos/' : name.includes('Alex Market') ? 'https://www.planetaperu.pe/alex-market-F1506C60F1CD5' : name.includes('PASONKI') ? 'https://somostingomaria.com/negocio/pasonki/' : 'Rubro OSM del establecimiento';
const slug = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
const c = new pg.Client({connectionString:process.env.DATABASE_URL});
await c.connect();
try {
  await c.query('BEGIN');
  await c.query("SELECT pg_advisory_xact_lock(hashtext('fastgo-tingo-preview'))");
  const {rows:stores} = await c.query("SELECT DISTINCT s.id,s.name,bc.code FROM stores s JOIN business_categories bc ON bc.id=s.business_category_id JOIN store_branches b ON b.store_id=s.id JOIN addresses a ON a.id=b.address_id WHERE b.status='paused' AND NOT b.accepts_orders AND a.reference LIKE 'Ubicacion de mapa, no verificada: https://www.openstreetmap.org/%' AND (s.slug LIKE 'osm-tingo-%' OR s.slug='inkafarma')");
  assert(stores.length > 0);
  let count=0;
  for(const store of stores) {
    const entries = store.name.toLowerCase().includes('cevicheria') ? [item('Ceviche de pescado',25,'ceviche','Ceviches'),item('Limonada',7,'lemonade','Bebidas')] : templates[store.code] ?? [];
    const available = entries.filter(p=>p.image && existsSync(assets + p.image.asset.replace('assets/photos/','')));
    assert(available.length>0, 'No usable images for '+store.name);
    for(const p of available) {
      const groupSlug='demo-local-'+slug(p.group);
      const {rows:[cat]}=await c.query("INSERT INTO catalog_categories(store_id,name,slug,is_active) VALUES($1,$2,$3,false) ON CONFLICT(store_id,slug) DO UPDATE SET name=EXCLUDED.name RETURNING id",[store.id,p.group,groupSlug]);
      const description='Producto referencial de demostracion. Precio estimado, no confirmado por la tienda. Fuente del rubro: '+sourceFor(store.name)+'. Imagen: '+p.image.credit;
      await c.query("INSERT INTO catalog_items(store_id,category_id,item_type,name,slug,description,image_url,base_price_amount,is_active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,false) ON CONFLICT(store_id,slug) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,image_url=EXCLUDED.image_url,base_price_amount=EXCLUDED.base_price_amount WHERE NOT catalog_items.is_active",[store.id,cat.id,['RESTAURANTE','FAST_FOOD','CAFETERA','COMIDA'].includes(store.code)?'food_item':'retail_product',p.name,'demo-local-'+slug(p.name),description,p.image.asset,p.price]);
      count++;
    }
  }
  await c.query('COMMIT');
  console.log(JSON.stringify({stores:stores.length,previewProducts:count,downloadedImages:images.size}));
} catch(error) { await c.query('ROLLBACK'); throw error; } finally { await c.end(); }
