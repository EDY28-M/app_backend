import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreateOrderDto } from './dto';
import { order_status_type } from '@prisma/client';
import { EventsGateway } from '../events/events.gateway';
import { OrderStatusChangedPayload } from '../events/order-status-changed.payload';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private prisma: PrismaService,
    private readonly eventsGateway: EventsGateway,
    private readonly configService: ConfigService,
  ) {}

  private async _notifyOrderStatusChanged(
    payload: OrderStatusChangedPayload,
  ): Promise<void> {
    try {
      this.eventsGateway.emitOrderStatusChanged(payload);
    } catch (err) {
      this.logger.error('Failed to emit local order_status_changed event', err);
    }

    try {
      const adminBackendUrl = this.configService.get<string>(
        'ADMIN_BACKEND_INTERNAL_URL',
      );
      if (!adminBackendUrl) return;

      const internalSecret = this.configService.get<string>(
        'INTERNAL_EVENTS_SECRET',
      );

      const res = await fetch(
        `${adminBackendUrl}/internal/events/order-status-changed`,
        {
          method: 'POST',
          headers: {
            'x-internal-secret': internalSecret ?? '',
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(2000),
        },
      );
      // fetch only rejects on network errors — a 401/500 from the peer resolves normally.
      if (!res.ok) {
        this.logger.error(
          `Relay to admin backend rejected with HTTP ${res.status}`,
        );
      }
    } catch (err) {
      this.logger.error(
        'Failed to relay order_status_changed to admin backend',
        err,
      );
    }
  }

  private _toEffectivePrice(input: {
    basePrice: unknown;
    isOnOffer: boolean;
    offerPrice: unknown;
  }) {
    const base = Number(input.basePrice);
    const offer =
      input.offerPrice !== null && input.offerPrice !== undefined
        ? Number(input.offerPrice)
        : null;
    if (input.isOnOffer && offer !== null && offer > 0) {
      return offer;
    }
    return base;
  }

  async create(userId: string, dto: CreateOrderDto) {
    const cart = await this.prisma.carts.findFirst({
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

    const address = await this.prisma.addresses.findFirst({
      where: { id: dto.delivery_address_id, user_id: userId },
    });
    if (!address) throw new BadRequestException('Dirección no válida');

    const user = await this.prisma.users.findUnique({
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
    const customerPhone = user.phone_e164 ?? user.email ?? '';

    const orderCode = `FG-${Date.now().toString(36).toUpperCase()}`;

    const repricedItems = cart.cart_items.map((ci) => {
      const effective = this._toEffectivePrice({
        basePrice: ci.branch_catalog_items.price_amount,
        isOnOffer: ci.catalog_items.is_on_offer,
        offerPrice: ci.catalog_items.offer_price_amount,
      });
      return {
        ...ci,
        effective_unit_price: effective,
      };
    });

    const priceUpdates: Array<
      ReturnType<typeof this.prisma.cart_items.update>
    > = [];
    for (const ci of repricedItems) {
      if (Number(ci.unit_price_amount) === ci.effective_unit_price) continue;
      priceUpdates.push(
        this.prisma.cart_items.update({
          where: { id: ci.id },
          data: { unit_price_amount: ci.effective_unit_price },
        }),
      );
    }
    if (priceUpdates.length > 0) {
      await this.prisma.$transaction(priceUpdates);
    }

    const subtotal = repricedItems.reduce((s, ci) => {
      return s + ci.effective_unit_price * ci.qty;
    }, 0);

    const order = await this.prisma.$transaction(async (tx) => {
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
          discount_amount: 0,
          delivery_fee_amount: 0,
          service_fee_amount: 0,
          tip_amount: 0,
          total_amount: subtotal,
          notes: dto.notes,
          customer_name_snapshot: customerName,
          customer_phone_snapshot: customerPhone,
        },
      });

      await tx.carts.update({
        where: { id: cart.id },
        data: { status: 'converted' },
      });

      for (const ci of repricedItems) {
        const lineTotal = ci.effective_unit_price * ci.qty;
        await tx.order_items.create({
          data: {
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
            line_total_amount: lineTotal,
            notes: ci.notes,
          },
        });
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

      return createdOrder;
    });

    // Fire-and-forget: never rejects, and a down peer backend must not add latency here.
    void this._notifyOrderStatusChanged({
      order_id: order.id,
      order_code: order.order_code,
      status: order.status,
      previous_status: null,
      source: 'system',
      store_id: order.store_id,
      merchant_id: cart.stores.merchant_id,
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
            cancellation_reason: reason ?? null,
            cancelled_at: new Date(),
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

      void this._notifyOrderStatusChanged({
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
    const statuses: order_status_type[] =
      tab === 'history'
        ? [
            'delivered',
            'cancelled',
            'failed_delivery',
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
          ];

    const orders = await this.prisma.orders.findMany({
      where: { customer_user_id: userId, status: { in: statuses } },
      orderBy: { created_at: 'desc' },
      take: 50,
      include: {
        order_items: true,
        stores: { select: { name: true } },
        store_branches: { select: { name: true } },
        deliveries: {
          select: {
            status: true,
            estimated_minutes: true,
            rider_profiles: {
              include: {
                users: { select: { first_name: true, last_name: true } },
              },
            },
          },
        },
      },
    });

    return orders.map((o) => this._formatOrder(o));
  }

  async findOne(userId: string, orderId: string) {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, customer_user_id: userId },
      include: {
        order_items: true,
        stores: { select: { name: true } },
        store_branches: { select: { name: true } },
        deliveries: {
          include: {
            rider_profiles: {
              include: {
                users: { select: { first_name: true, last_name: true } },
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
    status: string;
    payment_status: string;
    fulfillment_status: string;
    subtotal_amount: unknown;
    total_amount: unknown;
    created_at: Date;
    order_items: Array<{
      item_name_snapshot: string;
      variant_name_snapshot: string | null;
      qty: number;
      line_total_amount: unknown;
    }>;
    stores: { name: string };
    store_branches: { name: string };
    deliveries: {
      status: string;
      estimated_minutes: number | null;
      rider_profiles: {
        users: { first_name: string; last_name: string | null };
        rating_avg: unknown;
      } | null;
    } | null;
  }) {
    const delivery = order.deliveries;
    const rider = delivery?.rider_profiles;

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
      branch_name: order.store_branches.name,
      eta_minutes: delivery?.estimated_minutes,
      items: order.order_items.map((i) => ({
        name: i.item_name_snapshot,
        variant: i.variant_name_snapshot,
        qty: i.qty,
        line_total: Number(i.line_total_amount),
      })),
      rider: rider
        ? {
            name: `${rider.users.first_name} ${rider.users.last_name}`.trim(),
            rating: rider.rating_avg ? Number(rider.rating_avg) : null,
          }
        : null,
    };
  }
}
