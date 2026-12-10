# FastGo: mapas y rutas sin servicios de pago

## Arquitectura

Flutter y React renderizan mapas vectoriales mediante MapLibre y OpenFreeMap.
El módulo `geolocation` de NestJS centraliza las llamadas a Photon y Valhalla.
Los clientes no conocen URLs internas ni credenciales de estos motores.
El flujo de pedidos continúa usando PostgreSQL, Socket.IO y Transactional Outbox.
GPS es telemetría y se consulta cada 15 segundos durante un pedido activo;
no se generan eventos durables de pedidos para cada punto GPS.

## Inicio local

Abrir Docker Desktop y verificar que `docker info` responde.
Desde `app_backend`:

```sh
docker compose -f infra/compose.geo.yml up -d valhalla
docker compose -f infra/compose.geo.yml logs -f valhalla
```

El primer inicio descarga el extracto de Perú desde Geofabrik y construye
el grafo de rutas. Los datos persisten en un volumen Docker. El puerto 8002
solo se publica en localhost; no está expuesto a Internet.
El perfil Photon es opcional: no existe un índice precompilado específico
de Perú en la lista de regiones del contenedor consultado. El índice de
Sudamérica es considerablemente mayor (aproximadamente 13.8 GB comprimido).
No iniciar este perfil sin comprobar espacio y memoria.

```sh
docker compose -f infra/compose.geo.yml --profile photon up -d photon
docker compose -f infra/compose.geo.yml logs -f photon
```

Para una instalación más pequeña, importar un índice Photon desde una base
Nominatim que contenga únicamente Perú, siguiendo el manual de Photon.
No hay fallback automático a servidores públicos de demostración.
Si los proveedores no están disponibles, la API responde 502/503;
Flutter conserva selección manual y GPS, sin inventar distancias.

Verificar las variables de `.env` a partir de `geo.env.example`.
Arrancar ambos backends según el procedimiento habitual. React requiere
HTTPS o localhost para solicitar GPS; el navegador pide consentimiento.
La navegación externa hacia Google Maps o Apple Maps usa enlaces y no API keys.
En Flutter, MapLibre necesita iOS 15 o macOS 14.3 como mínimo.
`MAP_STYLE_URL` (Dart define) y `VITE_MAP_STYLE_URL` (React) permiten cambiar
el proveedor de estilo sin modificar la lógica de negocio.

## Seguridad y límites

- GET /api/geo/autocomplete?q=...; GET /api/geo/reverse-geocode?lat=...&lng=...;
  POST /api/geo/routes con origin/destination {lat,lng}.
  JWT obligatorio, límite por ruta/IP, parámetros validados, timeout de 5 s.
- PATCH /rider/location y /rider/availability en BackendAdminweb usan el
  JWT del repartidor y un relay interno autenticado hacia app_backend.
  GPS requiere perfil activo y pedido activo. Los puntos recientes se
  consultan solamente durante un pedido asignado al repartidor. No se
  expone una posición anterior a la asignación ni de más de dos minutos.
- Las ubicaciones nuevas requieren selección explícita. Las direcciones
  históricas que se guardaron con coordenadas fijas deben revisarse manualmente.
- Los tiempos de Valhalla son estimaciones de recorrido, no de tráfico
  en vivo, preparación de comida ni promesas de entrega.
- OpenFreeMap y OpenStreetMap requieren atribución; se conserva el control
  de atribución del SDK. OpenFreeMap público no tiene SLA contratado.
- Revisar retención/borrado de coordenadas, HTTPS, cuotas y monitoreo antes
  de un lanzamiento comercial. El navegador no garantiza GPS en segundo plano.
- Las imágenes `latest` de los servicios opcionales son para desarrollo;
  fijar y auditar versiones/digests antes de desplegar públicamente.

## Referencias

- https://openfreemap.org/quick_start/
- https://maplibre.org/flutter-maplibre/docs/getting-started/platforms/
- https://github.com/valhalla/valhalla/tree/master/docker
- https://valhalla.github.io/valhalla/api/route/api-reference/
- https://github.com/komoot/photon
- https://github.com/rtuszik/photon-docker
- https://download.geofabrik.de/south-america/peru.html

Las herramientas Garage, Valkey, Prometheus, Grafana, Caddy, Coolify y
Uptime Kuma son infraestructura opcional. El MVP conserva PostgreSQL,
almacenamiento local y el servidor actual, sin añadir contenedores
innecesarios ni cambiar autenticación o pagos. FCM ya existe en el proyecto;
validar sus credenciales y entrega real por separado.
