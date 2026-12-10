// Canonical order-status transition table (mirror). Source of truth: BackendAdminweb/src/orders/order-status.constants.ts — do not edit independently.

import { order_status_type } from '@prisma/client';

export type OrderStatusSource =
  | 'system'
  | 'customer'
  | 'store'
  | 'rider'
  | 'admin';

export interface OrderStatusTransition {
  from: order_status_type;
  to: order_status_type;
  sources: OrderStatusSource[];
}

export const ORDER_STATUS_TRANSITIONS: OrderStatusTransition[] = [
  {
    from: order_status_type.created,
    to: order_status_type.pending_store_acceptance,
    sources: ['system'],
  },
  {
    from: order_status_type.pending_store_acceptance,
    to: order_status_type.accepted_by_store,
    sources: ['store', 'admin'],
  },
  {
    from: order_status_type.pending_store_acceptance,
    to: order_status_type.rejected_by_store,
    sources: ['store', 'admin'],
  },
  {
    from: order_status_type.pending_store_acceptance,
    to: order_status_type.cancelled,
    sources: ['customer', 'admin'],
  },
  {
    from: order_status_type.accepted_by_store,
    to: order_status_type.preparing,
    sources: ['store', 'admin'],
  },
  {
    from: order_status_type.accepted_by_store,
    to: order_status_type.cancelled,
    sources: ['customer', 'store', 'admin'],
  },
  {
    from: order_status_type.preparing,
    to: order_status_type.ready_for_pickup,
    sources: ['store', 'admin'],
  },
  {
    from: order_status_type.preparing,
    to: order_status_type.cancelled,
    sources: ['store', 'admin'],
  },
  {
    from: order_status_type.ready_for_pickup,
    to: order_status_type.rider_assigned,
    sources: ['rider', 'admin'],
  },
  {
    from: order_status_type.ready_for_pickup,
    to: order_status_type.cancelled,
    sources: ['admin'],
  },
  {
    from: order_status_type.rider_assigned,
    to: order_status_type.picked_up,
    sources: ['rider', 'admin'],
  },
  {
    from: order_status_type.rider_assigned,
    to: order_status_type.ready_for_pickup,
    sources: ['rider', 'admin'],
  },
  {
    from: order_status_type.rider_assigned,
    to: order_status_type.cancelled,
    sources: ['admin'],
  },
  {
    from: order_status_type.picked_up,
    to: order_status_type.on_the_way,
    sources: ['rider', 'admin'],
  },
  {
    from: order_status_type.on_the_way,
    to: order_status_type.delivered,
    sources: ['rider', 'admin'],
  },
  {
    from: order_status_type.on_the_way,
    to: order_status_type.failed_delivery,
    sources: ['rider', 'admin'],
  },
  {
    from: order_status_type.on_the_way,
    to: order_status_type.returned_to_store,
    sources: ['rider', 'admin'],
  },
  {
    from: order_status_type.failed_delivery,
    to: order_status_type.on_the_way,
    sources: ['rider', 'admin'],
  },
  {
    from: order_status_type.failed_delivery,
    to: order_status_type.returned_to_store,
    sources: ['rider', 'admin'],
  },
];

// Terminal statuses (no outgoing transitions):
// delivered, rejected_by_store, cancelled, returned_to_store
