# Arquitectura y mantenimiento — FastGo API

Integraciones geográficas abiertas: ver [infra/README.md](infra/README.md).
MapLibre/OpenFreeMap renderizan el mapa; NestJS centraliza geocodificación
y rutas, y PostgreSQL mantiene ubicaciones propias. No se contratan APIs
comerciales ni se sustituye la arquitectura transaccional de pedidos.

## Decisión arquitectónica

Mantener un monolito modular NestJS con comunicación orientada a eventos para efectos secundarios. Los módulos delimitan autenticación, usuarios, direcciones, tiendas, carritos, pedidos, pagos, operaciones, fidelización y notificaciones. Los controladores reciben y validan solicitudes; los servicios aplican reglas de negocio; Prisma gestiona el acceso a PostgreSQL. No introducir microservicios ni repositorios genéricos sin una necesidad demostrada. BackendAdminweb continúa como aplicación separada con la base compartida.

## Eventos internos

Transactional Outbox: un trigger sobre `order_status_history` registra el evento en `order_outbox_events` en la misma transacción, para ambos backends. `OrdersService` conserva `order.status.changed` como señal de activación después del commit; el worker también consulta cada segundo. `OrderStatusListener` procesa dos destinos independientes (Socket.IO cliente y relay HTTP administrativo), con orden por pedido, bloqueo `FOR UPDATE SKIP LOCKED` y backoff hasta 300 segundos. BackendAdminweb ya no publica directamente los mismos eventos. Los consumidores actuales refrescan el estado desde la API; el identificador `event_id` permite identificar reintentos. La entrega al relay es al menos una vez; Socket.IO no garantiza recepción por clientes desconectados. Para múltiples réplicas se necesita un adaptador distribuido de Socket.IO. Mantener app_backend activo para despachar los eventos administrativos.

## Migración e integridad de pedidos

Aplicar `npm run db:order-integrity` antes de desplegar ambos backends. La base local heredada no tiene `_prisma_migrations`; esta migración SQL aditiva se aplica explícitamente y de forma transaccional, sin ejecutar `prisma migrate reset`, `db push` ni baselines antiguos. Las tablas de infraestructura `order_outbox_events`, `order_stock_debits`, `order_reviews` y `cash_payment_confirmations`, triggers e índices parciales se administran mediante SQL versionado y consultas parametrizadas. No eliminar con herramientas de sincronización automática. Para otra base, revisar respaldo y duplicados y confirmar explícitamente el nombre mediante `CONFIRM_ORDER_MIGRATION`. La migración no inventa reservas históricas ni reescribe los pedidos existentes.

Checkout y mutaciones de carrito usan transacciones serializables; los índices únicos impiden carritos activos duplicados y líneas duplicadas. El inventario registra únicamente cantidades realmente descontadas y se restituye al cancelar/rechazar antes de preparar, exactamente una vez si sigue existiendo stock cuantitativo. Cancelaciones posteriores a preparación necesitan conciliación física. Las zonas activas de radio o Polygon GeoJSON verifican cobertura; sin zonas, desarrollo devuelve cobertura no verificada y producción rechaza el checkout. Las tarifas de fidelización existentes se conservan; las tarifas por zona y ETA aún no se usan.

## Nuevos contratos HTTP

Los endpoints anteriores se conservan. Las rutas nuevas son relativas al prefijo `/api` y mantienen la envoltura de respuesta existente. Las rutas privadas requieren JWT de `app_backend`; no asumir que un token de BackendAdminweb es intercambiable.

| Método y ruta | Entrada y comportamiento |
| --- | --- |
| GET `/products/search` | `q`, `page` (1–1000), `limit` (1–100). Consulta el catálogo disponible; `price` y `base_price_amount` son precio base de sucursal, `effective_price` aplica la oferta. Flutter utiliza este endpoint. |
| GET `/products/:id` | UUID; datos públicos del producto y precios/variantes de sus sucursales disponibles. |
| GET `/stores/nearby` | `lat`, `lng`, `radius_km` (0.1–50), `page`, `limit`. Distancia en línea recta, no cobertura ni ETA de ruta. |
| GET `/stores/:id/branches` | UUID de tienda activa; lista sus sucursales activas y `accepts_orders`. |
| POST `/checkout/quote` | JWT, `cart_id`, `delivery_address_id`, `notes` opcional. Comprueba propiedad, mínimo, disponibilidad y stock actual; cotización informativa sin reserva ni garantía de cobertura. |
| GET `/orders/:id/history` | JWT del cliente propietario; historial cronológico de estados. |
| GET `/payment-methods` | Solo efectivo activo (`cash`), no ofrece tarjeta, Yape o Plin sin integración. |
| POST `/orders/:id/payments` | JWT del cliente, `payment_method_id` UUID. Registra efectivo pendiente por el total del servidor; repetir una selección pendiente devuelve el mismo registro. No acredita dinero ni cambia el pedido a pagado. |
| PATCH `/riders/me/location` | JWT de repartidor activo; `latitude`, `longitude`, `heading` y `accuracy_meters` opcionales. 30 solicitudes/minuto/IP. Guarda la posición propia; no transmite ubicación por Socket.IO. |
| PATCH `/riders/me/availability` | JWT de repartidor activo; `state`: `offline`, `available` o `busy`. Persiste flags; la asignación de BackendAdminweb todavía no los usa como requisito. |
| GET `/riders/me/earnings` | JWT de repartidor activo; `page`, `limit`. Lee liquidaciones ya existentes, no las genera. |
| GET `/merchants/me/settlements` | JWT del propietario de comercio activo; `page`, `limit`. Lee liquidaciones existentes, no las genera. |

`POST /orders/:id/review` y `GET /orders/:id/review` permiten crear una valoración única (1–5, comentario opcional de hasta 500 caracteres) y leerla para el propietario del pedido. No se recalculan métricas históricas de tiendas. Los pedidos nuevos generan efectivo pendiente; `POST /orders/:id/payments/:paymentId/confirm-cash` confirma el importe exacto de un pedido entregado mediante administrador de plataforma, registra el actor y acredita puntos una sola vez con los umbrales de fidelización existentes. El panel administrativo consume esa operación a través de BackendAdminweb y `POST /internal/payments/:orderId/:paymentId/confirm-cash` protegido por secreto interno. No se ha simulado una pasarela de pago. Pendientes: proveedor electrónico y webhook real, zonas reales, interfaz de valoraciones en Flutter, integración de GPS/disponibilidad con portal de repartidor y asignación, generación/conciliación de liquidaciones, canje de puntos y unificación completa de las reglas de transición en una sola aplicación.

## Convenciones

- Validar DTO, UUID y parámetros de consulta en la frontera HTTP. Comprobar propiedad de recursos y permisos en el servidor, no confiar en el cliente.
- Mantener los contratos HTTP que utiliza Flutter. Los pipes, filtros e interceptores globales se configuran en `src/configure-app.ts`, compartido por arranque y pruebas e2e.
- Usar transacciones para modificaciones relacionadas; utilizar actualizaciones condicionales cuando exista competencia por el mismo registro. Tratar los conflictos de Prisma como errores HTTP controlados.
- Compartir la regla de precio efectivo entre carrito y pedidos. No duplicar reglas financieras ni modificar inventario sin revisar su ciclo completo.
- Mantener secretos fuera del repositorio. OTP local solo para desarrollo; no usarlo en producción. No registrar credenciales ni tokens reales en pruebas.
- Evitar `any`, excepciones silenciadas y dependencias implícitas. Ejecutar análisis estático antes de integrar cambios.

## Validación reproducible

Desde `app_backend`, con dependencias instaladas y PostgreSQL de desarrollo configurado:

```sh
npm run build
npm test -- --runInBand
npm run test:e2e -- --runInBand
npx --no-install eslint 'src/**/*.ts' 'test/**/*.ts' --max-warnings 0
git diff --check
npm run audit:prod
```

Resultado de la ampliación: 36 pruebas unitarias y 21 e2e de app_backend, 37 pruebas unitarias de BackendAdminweb y compilación del panel React. Las pruebas de integridad usan datos de referencia de la base de desarrollo con rollback, verifican eventos persistentes, reintentos ante HTTP 503, restitución de stock, pago y puntos idempotentes y valoración única. No realizan cobros, envíos de SMS ni notificaciones reales. Ejecutarlas exclusivamente contra una base de desarrollo o prueba con datos de referencia.

## Seguridad y despliegue

- Instalar desde `package-lock.json` con `npm ci`, compilar con `npm run build`, y desplegar solo dependencias de producción (`npm ci --omit=dev`) y el artefacto `dist`. Iniciar con `npm run start:prod` y `NODE_ENV=production`. Ejecutar `npm run audit:prod` como requisito de entrega. Se verificó una instalación aislada con `npm ci --omit=dev --ignore-scripts`, reconstrucción de bcrypt y generación de Prisma explícitas: auditoría sin alertas y API HTTP 200.
- NestJS 11.2.12, Prisma 7.10.1 y Socket.IO 4.8.4 conservan sus ramas principales. El override de `effect` en `@prisma/config` usa 3.22.6 por GHSA-7589-6fvf-x4pw (corregido desde 3.22.1). Retirar el override cuando Prisma incorpore la corrección y repetir la auditoría.
- Configurar `CORS_ORIGINS` con los orígenes HTTP web autorizados separados por comas; vacío significa no autorizar orígenes web cruzados. Flutter nativo no depende de CORS. Swagger permanece deshabilitado en producción. Helmet aplica cabeceras de seguridad; terminar TLS en un proxy de confianza.
- Autenticación: límites por IP y ruta, por minuto: 5 registros, 10 logins, 3 envíos OTP, 5 verificaciones OTP; las demás rutas de autenticación tienen un máximo de 30. El almacenamiento del throttler es local a cada proceso. Para varias réplicas se requiere almacenamiento compartido o protección en el gateway; detrás de un proxy configurar la confianza de IP según la topología real, nunca confiar indiscriminadamente en cabeceras reenviadas.
- Usar secretos JWT y de eventos fuertes, distintos y administrados fuera del repositorio. Configurar el proveedor SMS real; OTP local está bloqueado en producción. La lista HTTP de CORS no sustituye la autenticación ni restringe por sí sola WebSocket.

## Riesgos pendientes antes de producción

1. Mantener `npm run audit:prod` en CI; revisar las alertas moderadas de herramientas de desarrollo (glob/minimatch y sus dependientes). No aplicar actualizaciones forzadas indiscriminadamente.
2. Complementar los límites por IP con límites por cuenta/destino y coordinar la prueba de titularidad del teléfono durante el registro con Flutter. Verificar también el flujo de vinculación de identidad y correo.
3. Ejecutar pruebas de carga y concurrencia real, completar las pruebas de compra y entrega desde los clientes y unificar los escritores de pedidos. Las restricciones y transacciones ya incorporadas no sustituyen estas pruebas.
4. Conciliar reservas históricas y stock preparado físicamente; la restitución automática solo cubre nuevas reservas registradas antes de preparación.
5. Validar SMS, Google y Firebase reales, pasarela de pago, cobertura real, liquidaciones y despliegue. La acumulación se acredita al confirmar efectivo de un pedido entregado; no se ha implementado aún el canje en checkout.

## Referencias oficiales

- NestJS: https://docs.nestjs.com/techniques/validation ; https://docs.nestjs.com/guards ; https://docs.nestjs.com/fundamentals/testing ; https://docs.nestjs.com/fundamentals/lifecycle-events
- Prisma: https://www.prisma.io/docs/orm/prisma-client/queries/transactions ; https://www.prisma.io/docs/orm/reference/error-reference
- OWASP API Security: https://owasp.org/API-Security/
- NestJS rate limiting y cabeceras: https://docs.nestjs.com/security/rate-limiting ; https://docs.nestjs.com/security/helmet
- npm audit y overrides: https://docs.npmjs.com/cli/commands/npm-audit/ ; https://docs.npmjs.com/cli/configuring-npm/package-json/#overrides
- Aviso de Effect: https://github.com/advisories/GHSA-7589-6fvf-x4pw
- NestJS eventos: https://docs.nestjs.com/v11/techniques/events
- Transactional outbox: https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html
