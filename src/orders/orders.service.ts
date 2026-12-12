import { randomBytes } from 'crypto';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreateOrderDto } from './dto';
import { order_status_type } from '@prisma/client';
import {
  ORDER_STATUS_CHANGED,
  OrderStatusChangedPayload,
} from '../events/order-status-changed.payload';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { effectivePrice } from '../common/pricing/effective-price';
import { verifyDeliveryCoverage } from './delivery-coverage';

@Injectable()
export class OrdersService {
  constructor(
    private prisma: PrismaService,
    private readonly events: EventEmitter2,
    private readonly loyaltyService: LoyaltyService,
  ) {}

  private publishOrderStatus(payload: OrderStatusChangedPayload): void {
    this.events.emit(ORDER_STATUS_CHANGED, payload);
  }

  async quote(userId: string, dto: CreateOrderDto) {
    const cart = await this.prisma.carts.findFirst({
      where: { id: dto.cart_id, customer_user_id: userId, status: 'active' },
      include: {
        stores: true,
        store_branches: true,
        cart_items: {
          include: {
            catalog_items: true,
            catalog_item_variants: true,
            branch_catalog_items: true,
          },
        },
      },
    });
    if (!cart || !cart.cart_items.length)
      throw new BadRequestException('Carrito vacío o no encontrado');
    const address = await this.prisma.addresses.findFirst({
      where: { id: dto.delivery_address_id, user_id: userId },
      select: { id: true, latitude: true, longitude: true },
    });
    if (!address) throw new BadRequestException('Dirección no válida');
    const coverage = await verifyDeliveryCoverage(
      this.prisma,
      cart.branch_id,
      address,
    );
    if (
      cart.stores.status !== 'active' ||
      cart.store_branches.status !== 'active' ||
      !cart.store_branches.accepts_orders
    )
      throw new BadRequestException('Sucursal no disponible');
    const quantities = new Map<string, number>();
    let subtotal = 0;
    for (const item of cart.cart_items) {
      const branch = item.branch_catalog_items;
      if (
        !item.catalog_items.is_active ||
        !branch.is_available ||
        branch.branch_id !== cart.branch_id ||
        branch.catalog_item_id !== item.catalog_item_id ||
        branch.variant_id !== item.variant_id ||
        (item.variant_id && !item.catalog_item_variants?.is_active)
      )
        throw new BadRequestException(
          `Producto no disponible: ${item.catalog_items.name}`,
        );
      const qty = (quantities.get(branch.id) ?? 0) + item.qty;
      quantities.set(branch.id, qty);
      if (
        branch.availability_mode === 'stock' &&
        (branch.stock_qty === null || qty > branch.stock_qty)
      )
        throw new BadRequestException(
          `Stock insuficiente: ${item.catalog_items.name}`,
        );
      subtotal += Number(
        (
          effectivePrice({
            basePrice: branch.price_amount,
            isOnOffer: item.catalog_items.is_on_offer,
            offerPrice: item.catalog_items.offer_price_amount,
          }) * item.qty
        ).toFixed(2),
      );
    }
    subtotal = Number(subtotal.toFixed(2));
    if (
      cart.stores.min_order_amount !== null &&
      subtotal < Number(cart.stores.min_order_amount)
    )
      throw new BadRequestException(
        'El pedido no alcanza el mínimo de la tienda',
      );
    const pricing = await this.loyaltyService.quoteCheckout(
      userId,
      subtotal,
      dto.redeem_points ?? 0,
    );
    return {
      cart_id: cart.id,
      delivery_address_id: address.id,
      ...pricing,
      ...coverage,
      stock_reserved: false,
    };
  }

  async history(userId: string, orderId: string) {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, customer_user_id: userId },
      select: { id: true },
    });
    if (!order) throw new NotFoundException('Pedido no encontrado');
    return this.prisma.order_status_history.findMany({
      where: { order_id: orderId },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: {
        old_status: true,
        new_status: true,
        source: true,
        created_at: true,
      },
    });
  }

  async review(
    userId: string,
    orderId: string,
    rating: number,
    comment?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.orders.findFirst({
        where: { id: orderId, customer_user_id: userId },
        select: { id: true, status: true, store_id: true },
      });
      if (!order) throw new NotFoundException('Pedido no encontrado');
      if (order.status !== 'delivered')
        throw new BadRequestException(
          'Solo se pueden valorar pedidos entregados',
        );
      const rows = await tx.$queryRaw<
        Array<{ rating: number; comment: string | null; created_at: Date }>
      >`INSERT INTO order_reviews (order_id, rating, comment) VALUES (${orderId}::uuid, ${rating}, ${comment ?? null}) ON CONFLICT (order_id) DO NOTHING RETURNING rating, comment, created_at`;
      if (!rows.length)
        throw new ConflictException('El pedido ya tiene una valoración');

      const [stats] = await tx.$queryRaw<
        Array<{ avg_rating: number | null; total_reviews: number }>
      >`SELECT ROUND(AVG(r.rating)::numeric, 2)::float8 AS avg_rating, COUNT(*)::int AS total_reviews
        FROM order_reviews r
        JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ${order.store_id}::uuid`;
      if (stats) {
        await tx.stores.update({
          where: { id: order.store_id },
          data: {
            avg_rating: stats.avg_rating,
            total_reviews: stats.total_reviews,
          },
        });
      }

      return rows[0];
    });
  }

  async getReview(userId: string, orderId: string) {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, customer_user_id: userId },
      select: { id: true },
    });
    if (!order) throw new NotFoundException('Pedido no encontrado');
    const [review] = await this.prisma.$queryRaw<
      Array<{ rating: number; comment: string | null; created_at: Date }>
    >`SELECT rating, comment, created_at FROM order_reviews WHERE order_id = ${orderId}::uuid`;
    return review ?? null;
  }

  async create(userId: string, dto: CreateOrderDto) {
    const { order, merchantId } = await this.prisma.$transaction(
      async (tx) => {
        const cart = await tx.carts.findFirst({
          where: {
            id: dto.cart_id,
            customer_user_id: userId,
            status: 'active',
          },
          include: {
            cart_items: {
              include: {
                catalog_items: true,
                catalog_item_variants: true,
                branch_catalog_items: true,
              },
            },
            stores: { include: { business_categories: true } },
          },
        });

        if (!cart || cart.cart_items.length === 0)
          throw new BadRequestException('Carrito vacío o no encontrado');

        const address = await tx.addresses.findFirst({
          where: { id: dto.delivery_address_id, user_id: userId },
        });
        if (!address) throw new BadRequestException('Dirección no válida');
        await verifyDeliveryCoverage(tx, cart.branch_id, address);

        const user = await tx.users.findUnique({
          where: { id: userId },
          select: {
            first_name: true,
            last_name: true,
            phone_e164: true,
            email: true,
          },
        });
        if (!user) throw new NotFoundException('Usuario no encontrado');

        const customerName = [user.first_name, user.last_name]
          .filter(Boolean)
          .join(' ');
        const customerPhone = (
          address.contact_phone ||
          user.phone_e164 ||
          ''
        ).slice(0, 20);

        const orderCode = `FG-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`;

        const repricedItems = cart.cart_items
          .map((ci) => {
            const effective = effectivePrice({
              basePrice: ci.branch_catalog_items.price_amount,
              isOnOffer: ci.catalog_items.is_on_offer,
              offerPrice: ci.catalog_items.offer_price_amount,
            });
            return {
              ...ci,
              effective_unit_price: effective,
            };
          })
          // Lock branch_catalog_items in a deterministic order to avoid 40P01 deadlocks.
          .sort((a, b) =>
            a.branch_catalog_item_id.localeCompare(b.branch_catalog_item_id),
          );

        for (const ci of repricedItems) {
          if (Number(ci.unit_price_amount) === ci.effective_unit_price)
            continue;
          await tx.cart_items.update({
            where: { id: ci.id },
            data: { unit_price_amount: ci.effective_unit_price },
          });
        }

        const subtotal = Number(
          repricedItems
            .reduce(
              (s, ci) =>
                s + Number((ci.effective_unit_price * ci.qty).toFixed(2)),
              0,
            )
            .toFixed(2),
        );

        const requestedRedeemPoints = dto.redeem_points ?? 0;
        const pricing = await this.loyaltyService.quoteCheckout(
          userId,
          subtotal,
          requestedRedeemPoints,
          tx,
        );
        if (pricing.loyalty.redeem_points !== requestedRedeemPoints) {
          throw new ConflictException(
            'Tus puntos disponibles cambiaron. Revisa la nueva cotización.',
          );
        }
        const deliveryFee = pricing.delivery_fee_amount;
        const discount = pricing.discount_amount;
        const total = pricing.total_amount;
        if (
          dto.expected_total_amount !== undefined &&
          dto.expected_total_amount !== total
        ) {
          throw new ConflictException(
            'El importe cambió. Revisa la nueva cotización antes de confirmar.',
          );
        }

        const converted = await tx.carts.updateMany({
          where: {
            id: cart.id,
            customer_user_id: userId,
            status: 'active',
          },
          data: { status: 'converted', updated_at: new Date() },
        });
        if (converted.count === 0) {
          throw new ConflictException('El carrito ya fue procesado');
        }

        const store = cart.stores;
        const branch = await tx.store_branches.findUnique({
          where: { id: cart.branch_id },
        });
        if (!store || store.status !== 'active') {
          throw new BadRequestException('La tienda no está disponible');
        }
        if (
          !branch ||
          branch.store_id !== cart.store_id ||
          branch.status !== 'active' ||
          !branch.accepts_orders
        ) {
          throw new BadRequestException(
            'La sucursal no está aceptando pedidos',
          );
        }
        if (
          store.min_order_amount !== null &&
          subtotal < Number(store.min_order_amount)
        ) {
          throw new BadRequestException(
            `El pedido mínimo para esta tienda es S/ ${Number(store.min_order_amount).toFixed(2)}`,
          );
        }

        for (const ci of repricedItems) {
          if (
            !ci.catalog_items.is_active ||
            !ci.branch_catalog_items.is_available ||
            ci.branch_catalog_items.branch_id !== cart.branch_id ||
            ci.branch_catalog_items.catalog_item_id !== ci.catalog_item_id ||
            ci.catalog_items.store_id !== cart.store_id ||
            ci.branch_catalog_items.variant_id !== ci.variant_id ||
            (ci.variant_id && !ci.catalog_item_variants?.is_active)
          ) {
            throw new BadRequestException(
              `El producto "${ci.catalog_items.name}" ya no está disponible`,
            );
          }
          if (ci.branch_catalog_items.availability_mode === 'stock') {
            const decremented = await tx.branch_catalog_items.updateMany({
              where: {
                id: ci.branch_catalog_item_id,
                is_available: true,
                availability_mode: 'stock',
                stock_qty: { gte: ci.qty },
              },
              data: { stock_qty: { decrement: ci.qty } },
            });
            if (decremented.count === 0) {
              throw new BadRequestException(
                `Stock insuficiente para "${ci.catalog_items.name}"`,
              );
            }
          }
        }

        const createdOrder = await tx.orders.create({
          data: {
            order_code: orderCode,
            customer_user_id: userId,
            store_id: cart.store_id,
            branch_id: cart.branch_id,
            delivery_address_id: dto.delivery_address_id,
            source_channel: 'app',
            order_type: 'delivery',
            business_category_snapshot: cart.stores.business_categories.code,
            // Auto-accepted: a customer order no longer waits for a manual
            // "accept" step. It is born already accepted by the store, so the
            // merchant's first action is "Empezar preparación" (preparing).
            status: order_status_type.accepted_by_store,
            payment_status: 'pending',
            fulfillment_status: 'preparing',
            accepted_at: new Date(),
            subtotal_amount: subtotal,
            modifier_total_amount: 0,
            discount_amount: discount,
            delivery_fee_amount: deliveryFee,
            service_fee_amount: 0,
            tip_amount: 0,
            total_amount: total,
            notes: dto.notes,
            customer_name_snapshot: customerName,
            customer_phone_snapshot: customerPhone,
          },
        });

        await this.loyaltyService.redeemForOrder(
          tx,
          userId,
          createdOrder.id,
          requestedRedeemPoints,
        );

        const cash = await tx.payment_methods.findFirst({
          where: { code: 'cash', is_active: true },
          select: { id: true },
        });
        if (!cash)
          throw new BadRequestException('No hay método de pago disponible');
        await tx.payments.create({
          data: {
            order_id: createdOrder.id,
            payment_method_id: cash.id,
            status: 'pending',
            amount: createdOrder.total_amount,
          },
        });

        await tx.order_items.createMany({
          data: repricedItems.map((ci) => ({
            order_id: createdOrder.id,
            catalog_item_id: ci.catalog_item_id,
            variant_id: ci.variant_id,
            branch_catalog_item_id: ci.branch_catalog_item_id,
            item_type: ci.catalog_items.item_type,
            item_name_snapshot: ci.catalog_items.name,
            variant_name_snapshot: ci.catalog_item_variants?.name,
            sku_snapshot: ci.catalog_items.sku,
            base_unit_price_amount: ci.effective_unit_price,
            modifier_unit_total_amount: 0,
            qty: ci.qty,
            line_total_amount: Number(
              (ci.effective_unit_price * ci.qty).toFixed(2),
            ),
            notes: ci.notes,
          })),
        });

        const stockDebits = new Map<string, number>();
        for (const ci of repricedItems) {
          if (ci.branch_catalog_items.availability_mode === 'stock') {
            stockDebits.set(
              ci.branch_catalog_item_id,
              (stockDebits.get(ci.branch_catalog_item_id) ?? 0) + ci.qty,
            );
          }
        }
        if (stockDebits.size > 0) {
          const branchCatalogItemIds = [...stockDebits.keys()];
          const qtys = [...stockDebits.values()];
          await tx.$executeRaw`INSERT INTO order_stock_debits (order_id, branch_catalog_item_id, qty)
            SELECT ${createdOrder.id}::uuid, d.branch_catalog_item_id, d.qty
            FROM unnest(${branchCatalogItemIds}::uuid[], ${qtys}::int[]) AS d(branch_catalog_item_id, qty)
            ON CONFLICT (order_id, branch_catalog_item_id) DO UPDATE SET qty = order_stock_debits.qty + EXCLUDED.qty`;
        }

        await tx.order_status_history.create({
          data: {
            order_id: createdOrder.id,
            old_status: null,
            new_status: order_status_type.accepted_by_store,
            changed_by_user_id: null,
            source: 'system',
            notes: null,
          },
        });

        await tx.deliveries.create({
          data: {
            order_id: createdOrder.id,
            pickup_branch_id: cart.branch_id,
            dropoff_address_id: dto.delivery_address_id,
            status: 'pending_assignment',
          },
        });

        return { order: createdOrder, merchantId: store.merchant_id };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 15000,
      },
    );

    // Fire-and-forget: never rejects, and a down peer backend must not add latency here.
    this.publishOrderStatus({
      order_id: order.id,
      order_code: order.order_code,
      status: order.status,
      previous_status: null,
      source: 'system',
      store_id: order.store_id,
      merchant_id: merchantId,
      customer_user_id: order.customer_user_id,
      rider_user_id: order.rider_user_id,
      changed_at: order.created_at.toISOString(),
      notes: null,
    });

    return this.findOne(userId, order.id);
  }

  async cancel(orderId: string, customerUserId: string, reason?: string) {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      include: { stores: { select: { merchant_id: true } } },
    });

    if (!order || order.customer_user_id !== customerUserId) {
      throw new NotFoundException('Pedido no encontrado');
    }

    // The customer may cancel while the store hasn't started preparing yet.
    // Orders are auto-accepted on creation, so both statuses are a valid
    // "not yet being prepared" window.
    const cancellableStatuses: order_status_type[] = [
      order_status_type.pending_store_acceptance,
      order_status_type.accepted_by_store,
    ];
    if (!cancellableStatuses.includes(order.status)) {
      throw new BadRequestException(
        `Order cannot be cancelled from status '${order.status}'`,
      );
    }
    const cancellableFrom = order.status;

    try {
      const cancelledOrder = await this.prisma.$transaction(async (tx) => {
        const updatedOrder = await tx.orders.update({
          where: {
            id: orderId,
            status: cancellableFrom,
          },
          data: {
            status: order_status_type.cancelled,
            fulfillment_status: 'cancelled',
            cancellation_reason: reason ?? null,
            cancelled_at: new Date(),
          },
        });

        await tx.deliveries.updateMany({
          where: { order_id: orderId },
          data: {
            status: 'failed',
            failed_at: new Date(),
            failure_reason: reason || 'Cancelado por el cliente',
          },
        });

        await tx.order_status_history.create({
          data: {
            order_id: orderId,
            old_status: cancellableFrom,
            new_status: order_status_type.cancelled,
            changed_by_user_id: customerUserId,
            source: 'customer',
            notes: reason ?? null,
          },
        });

        return updatedOrder;
      });

      this.publishOrderStatus({
        order_id: cancelledOrder.id,
        order_code: cancelledOrder.order_code,
        status: cancelledOrder.status,
        previous_status: cancellableFrom,
        source: 'customer',
        store_id: cancelledOrder.store_id,
        merchant_id: order.stores.merchant_id,
        customer_user_id: cancelledOrder.customer_user_id,
        rider_user_id: cancelledOrder.rider_user_id,
        changed_at: (cancelledOrder.cancelled_at ?? new Date()).toISOString(),
        notes: reason ?? null,
      });

      return cancelledOrder;
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2025'
      ) {
        throw new ConflictException(
          'Order status already changed, please refresh and try again',
        );
      }
      throw err;
    }
  }

  async findMyOrders(userId: string, tab: 'active' | 'history' = 'active') {
    // Normalize: anything other than 'history' is treated as 'active'. An
    // unrecognized value used to fall through to history, which hid newly
    // placed orders from the app.
    const isHistory = tab === 'history';
    const statuses: order_status_type[] = isHistory
      ? [
          'delivered',
          'cancelled',
          'returned_to_store',
          'rejected_by_store',
        ]
      : [
          'created',
          'pending_store_acceptance',
          'accepted_by_store',
          'preparing',
          'ready_for_pickup',
          'rider_assigned',
          'picked_up',
          'on_the_way',
          'failed_delivery',
        ];

    if (isHistory) {
      // Keep history list queries lean — terminal orders never render a live map
      // and must not join location tables or rider GPS coordinates.
      const historyOrders = await this.prisma.orders.findMany({
        where: { customer_user_id: userId, status: { in: statuses } },
        orderBy: { created_at: 'desc' },
        take: 50,
        include: {
          order_items: true,
          stores: {
            select: {
              name: true,
              logo_url: true,
              cover_image_url: true,
              status: true,
            },
          },
          store_branches: {
            select: { name: true, status: true, accepts_orders: true },
          },
          deliveries: {
            select: {
              status: true,
              estimated_minutes: true,
              rider_profiles: {
                include: {
                  users: {
                    select: {
                      first_name: true,
                      last_name: true,
                      photo_url: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      return historyOrders.map((o) => this._formatOrder(o));
    }

    // Active (non-terminal) orders include lightweight store, delivery, and
    // latest rider GPS fix so the "En curso" tab renders the live street map
    // immediately without an extra round-trip per order.
    const activeOrders = await this.prisma.orders.findMany({
      where: { customer_user_id: userId, status: { in: statuses } },
      orderBy: { created_at: 'desc' },
      take: 50,
      include: {
        order_items: true,
        stores: {
          select: {
            name: true,
            logo_url: true,
            cover_image_url: true,
            status: true,
          },
        },
        store_branches: {
          select: {
            name: true,
            status: true,
            accepts_orders: true,
            addresses: { select: { latitude: true, longitude: true } },
          },
        },
        addresses: {
          select: {
            latitude: true,
            longitude: true,
            address_line1: true,
            address_line2: true,
            label: true,
          },
        },
        deliveries: {
          select: {
            status: true,
            estimated_minutes: true,
            rider_profiles: {
              include: {
                users: {
                  select: {
                    first_name: true,
                    last_name: true,
                    photo_url: true,
                  },
                },
                rider_locations: {
                  orderBy: { recorded_at: 'desc' },
                  take: 1,
                },
              },
            },
          },
        },
      },
    });

    return activeOrders.map((o) => this._formatOrder(o));
  }

  async findOne(userId: string, orderId: string) {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, customer_user_id: userId },
      include: {
        order_items: true,
        stores: {
          select: {
            name: true,
            logo_url: true,
            cover_image_url: true,
            status: true,
          },
        },
        store_branches: {
          select: {
            name: true,
            status: true,
            accepts_orders: true,
            addresses: { select: { latitude: true, longitude: true } },
          },
        },
        addresses: {
          select: {
            latitude: true,
            longitude: true,
            address_line1: true,
            address_line2: true,
            label: true,
          },
        },
        deliveries: {
          include: {
            rider_profiles: {
              include: {
                users: {
                  select: {
                    first_name: true,
                    last_name: true,
                    photo_url: true,
                  },
                },
                rider_locations: {
                  orderBy: { recorded_at: 'desc' },
                  take: 1,
                },
              },
            },
          },
        },
      },
    });

    if (!order) throw new NotFoundException('Pedido no encontrado');

    return this._formatOrder(order);
  }

  private _formatOrder(order: {
    id: string;
    order_code: string;
    store_id: string;
    branch_id: string;
    status: string;
    payment_status: string;
    fulfillment_status: string;
    subtotal_amount: unknown;
    total_amount: unknown;
    created_at: Date;
    rider_assigned_at?: Date | null;
    business_category_snapshot: string | null;
    order_items: Array<{
      item_name_snapshot: string;
      variant_name_snapshot: string | null;
      qty: number;
      line_total_amount: unknown;
    }>;
    stores: {
      name: string;
      logo_url: string | null;
      cover_image_url: string | null;
      status: string;
    };
    store_branches: {
      name: string;
      status: string;
      accepts_orders: boolean;
      // Present when findOne() or findMyOrders('active') joins the branch's
      // address; absent (undefined) from the history list query.
      addresses?: { latitude: unknown; longitude: unknown } | null;
    };
    // Present when findOne() or findMyOrders('active') joins the delivery address.
    addresses?: {
      latitude: unknown;
      longitude: unknown;
      address_line1: string;
      address_line2: string | null;
      label: string | null;
    } | null;
    deliveries: {
      status: string;
      estimated_minutes: number | null;
      rider_profiles: {
        users: {
          first_name: string;
          last_name: string | null;
          photo_url: string | null;
        };
        rating_avg: unknown;
        vehicle_plate: string | null;
        // Present when findOne() or findMyOrders('active') joins the rider's latest fix.
        rider_locations?: Array<{
          latitude: unknown;
          longitude: unknown;
          heading: unknown;
          speed_kph?: unknown;
          accuracy_meters?: unknown;
          recorded_at: Date;
        }>;
      } | null;
    } | null;
  }) {
    const delivery = order.deliveries;
    const rider = delivery?.rider_profiles;
    const storeAddress = order.store_branches.addresses;
    const deliveryAddress = order.addresses;
    // Historical orders must not expose a rider's current whereabouts.
    const candidateLocation = rider?.rider_locations?.[0];
    const latestRiderLocation =
      ['rider_assigned', 'picked_up', 'on_the_way', 'failed_delivery'].includes(
        order.status,
      ) &&
      candidateLocation &&
      order.rider_assigned_at &&
      candidateLocation.recorded_at >= order.rider_assigned_at &&
      Date.now() - candidateLocation.recorded_at.getTime() <= 120000 &&
      candidateLocation.recorded_at.getTime() <= Date.now()
        ? candidateLocation
        : undefined;

    return {
      id: order.id,
      order_code: order.order_code,
      status: order.status,
      payment_status: order.payment_status,
      fulfillment_status: order.fulfillment_status,
      subtotal: Number(order.subtotal_amount),
      total: Number(order.total_amount),
      created_at: order.created_at,
      store_name: order.stores.name,
      store_id: order.store_id,
      branch_id: order.branch_id,
      store_logo_url: order.stores.logo_url,
      store_image_url: order.stores.cover_image_url,
      can_reorder:
        order.stores.status === 'active' &&
        order.store_branches.status === 'active' &&
        order.store_branches.accepts_orders,
      delivery_address: deliveryAddress
        ? [
            deliveryAddress.label,
            deliveryAddress.address_line1,
            deliveryAddress.address_line2,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
      branch_name: order.store_branches.name,
      business_category_code: order.business_category_snapshot ?? null,
      eta_minutes: delivery?.estimated_minutes,
      store_location: storeAddress
        ? {
            lat: Number(storeAddress.latitude),
            lng: Number(storeAddress.longitude),
          }
        : null,
      delivery_location: deliveryAddress
        ? {
            lat: Number(deliveryAddress.latitude),
            lng: Number(deliveryAddress.longitude),
          }
        : null,
      items: order.order_items.map((i) => ({
        name: i.item_name_snapshot,
        variant: i.variant_name_snapshot,
        qty: i.qty,
        line_total: Number(i.line_total_amount),
      })),
      rider: rider
        ? {
            name: `${rider.users.first_name} ${rider.users.last_name ?? ''}`.trim(),
            rating:
              rider.rating_avg !== null && rider.rating_avg !== undefined
                ? Number(rider.rating_avg)
                : null,
            photo_url: rider.users.photo_url ?? null,
            vehicle_plate: rider.vehicle_plate ?? null,
          }
        : null,
      rider_location: latestRiderLocation
        ? {
            lat: Number(latestRiderLocation.latitude),
            lng: Number(latestRiderLocation.longitude),
            heading:
              latestRiderLocation.heading !== null &&
              latestRiderLocation.heading !== undefined
                ? Number(latestRiderLocation.heading)
                : null,
            speed_kph:
              latestRiderLocation.speed_kph !== null &&
              latestRiderLocation.speed_kph !== undefined
                ? Number(latestRiderLocation.speed_kph)
                : null,
            accuracy_meters:
              latestRiderLocation.accuracy_meters !== null &&
              latestRiderLocation.accuracy_meters !== undefined
                ? Number(latestRiderLocation.accuracy_meters)
                : null,
            recorded_at: latestRiderLocation.recorded_at.toISOString(),
          }
        : null,
    };
  }
}
