export const ORDER_STATUS_CHANGED = 'order.status.changed';

export interface OrderStatusChangedPayload {
  event_id?: string;
  order_id: string;
  order_code: string;
  status: string;
  previous_status: string | null;
  source: 'system' | 'customer' | 'store' | 'rider' | 'admin';
  store_id: string;
  merchant_id: string | null;
  customer_user_id: string;
  rider_user_id: string | null;
  changed_at: string;
  notes: string | null;
}
