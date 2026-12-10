// Local prospect import; no commercial affiliation or product availability is implied.
// Data: © OpenStreetMap contributors, ODbL https://www.openstreetmap.org/copyright
import assert from 'node:assert/strict';
import pg from 'pg';

const categories = {
  'amenity:restaurant': 'RESTAURANTE',
  'amenity:fast_food': 'FAST_FOOD',
  'amenity:cafe': 'CAFETERA',
  'amenity:pharmacy': 'FARMACIA',
  'shop:supermarket': 'TIENDA',
  'shop:convenience': 'TIENDA',
  'shop:clothes': 'BOUTIQUE_ROPA',
  'shop:hardware': 'FERRETERA',
  'shop:electronics': 'TECNOLOGA',
  'shop:computer': 'TECNOLOGA',
  'shop:pet': 'MASCOTAS',
  'shop:alcohol': 'LICORERA',
  'shop:bakery': 'COMIDA',
};
// Reviewed named POIs; generic descriptions and existing Inkafarma are excluded.
const selected = new Set([
  'N4375126892','N4555717591','N9815678417','N12766564768','N8910940657',
  'N8773257718','N9964318716','W1488683693','N8721805017','N9964295894',
  'N9780588217','N5825422554','N5825422553','N11548404687','N4373776493',
  'N4216596952','N14195565576','N14195546291','N9690939617','N8773231119',
  'N11548420751','N14195569745','N5703508625','N4216668827',
  'W1489527378','W1488358457','N14195498890','N14195564235',
  'N8063271685','N5703509621',
]);
const normalize = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const base = process.env.PHOTON_URL;
assert(base, 'PHOTON_URL is required');
assert(process.env.NODE_ENV !== 'production', 'Import only in development');
const places = new Map();
for (const [tag, category] of Object.entries(categories)) {
  const url = new URL('/reverse', base);
  url.search = new URLSearchParams({lat:'-9.29837',lon:'-76.00030',radius:'5',limit:'50',osm_tag:tag,dedupe:'0'});
  const res = await fetch(url, {signal: AbortSignal.timeout(10000)});
  assert(res.ok, 'Photon returned ' + res.status);
  const {features} = await res.json();
  for (const f of features) {
    const p = f.properties;
    const id = String(p.osm_type) + p.osm_id;
    if (!selected.has(id) || !p.name || !p.street) continue;
    const [lng, lat] = f.geometry.coordinates;
    assert(Number.isFinite(lat) && Number.isFinite(lng) && lat >= -9.35 && lat <= -9.24 && lng >= -76.05 && lng <= -75.95);
    const district = ['Castillo Grande','Luyando'].includes(p.city) ? p.city : 'Rupa-Rupa';
    const source = 'https://www.openstreetmap.org/' + ({N:'node',W:'way',R:'relation'}[p.osm_type]) + '/' + p.osm_id;
    places.set(id, {id, name:p.name, category, lat, lng, district, address:[p.street,p.housenumber].filter(Boolean).join(' '), source});
  }
}
assert(places.size > 0, 'No reviewed POIs returned');
const client = new pg.Client({connectionString:process.env.DATABASE_URL});
await client.connect();
try {
  await client.query('BEGIN');
  // Prevent two imports from creating duplicate prospect profiles.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('fastgo-osm-tingo-import'))");
  const existing = (await client.query('SELECT name,slug FROM stores')).rows;
  const names = new Set(existing.map(s => normalize(s.name)));
  const slugs = new Set(existing.map(s => s.slug));
  const activeCategories = new Map((await client.query('SELECT code,id FROM business_categories WHERE is_active')).rows.map(c => [c.code,c.id]));
  const candidates = [...places.values()].filter(p => !names.has(normalize(p.name)) && !slugs.has('osm-tingo-'+p.id.toLowerCase()) && activeCategories.has(p.category));
  console.log(JSON.stringify({found:places.size,new:candidates.length,skipped:places.size-candidates.length,places:candidates},null,2));
  if (!process.argv.includes('--apply') || !candidates.length) {
    await client.query('ROLLBACK');
  } else {
    const admins = (await client.query("SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE r.code='admin' AND u.status='active'")).rows;
    assert(admins.length === 1, 'Exactly one active admin must own the internal prospect workspace');
    const workspace = 'FastGo - prospectos OSM (sin afiliacion)';
    let merchant = (await client.query("SELECT id FROM merchant_profiles WHERE owner_user_id=$1 AND business_name=$2 AND status='onboarding'",[admins[0].id,workspace])).rows[0];
    if (!merchant) merchant = (await client.query("INSERT INTO merchant_profiles(owner_user_id,business_name,status) VALUES($1,$2,'onboarding') RETURNING id",[admins[0].id,workspace])).rows[0];
    for (const p of candidates) {
      const description = 'Prospecto comercial sin afiliacion verificada. Fuente: © OpenStreetMap contributors (ODbL), ' + p.source + ' ; https://www.openstreetmap.org/copyright. Confirmar direccion, titular, catalogo y cobertura antes de publicar.';
      const food = ['RESTAURANTE','FAST_FOOD','CAFETERA','COMIDA'].includes(p.category);
      const {rows:[store]} = await client.query("INSERT INTO stores(merchant_id,business_category_id,name,slug,description,service_mode,catalog_mode,status) VALUES($1,$2,$3,$4,$5,'both',$6,'draft') RETURNING id",[merchant.id,activeCategories.get(p.category),p.name,'osm-tingo-'+p.id.toLowerCase(),description,food?'food':'retail']);
      const {rows:[address]} = await client.query("INSERT INTO addresses(label,country_code,region,province,district,city,address_line1,reference,latitude,longitude) VALUES('Ubicacion OSM','PE','Huanuco','Leoncio Prado',$1,$2,$3,$4,$5,$6) RETURNING id",[p.district,p.district==='Rupa-Rupa'?'Tingo Maria':p.district,p.address,'Ubicacion de mapa, no verificada: '+p.source,p.lat,p.lng]);
      await client.query("INSERT INTO store_branches(store_id,address_id,name,status,accepts_orders) VALUES($1,$2,$3,'paused',false)",[store.id,address.id,p.name]);
    }
    await client.query('COMMIT');
    console.log('Imported '+candidates.length+' draft stores; no orders enabled.');
  }
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
