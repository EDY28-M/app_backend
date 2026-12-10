import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { IsIn, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { EventsGateway } from '../events/events.gateway';
import type { OrderStatusChangedPayload } from '../events/order-status-changed.payload';
import { InternalSecretGuard } from './internal-secret.guard';
import { Public } from '../common/decorators';

const ORDER_EVENT_SOURCES = [
  'system',
  'customer',
  'store',
  'rider',
  'admin',
] as const;

export class OrderStatusChangedDto implements OrderStatusChangedPayload {
  @IsOptional()
  @IsString()
  event_id?: string;

  @IsString()
  @IsNotEmpty()
  order_id: string;

  @IsString()
  @IsNotEmpty()
  order_code: string;

  @IsString()
  @IsNotEmpty()
  status: string;

  @IsOptional()
  @IsString()
  previous_status: string | null = null;

  @IsIn(ORDER_EVENT_SOURCES)
  source: OrderStatusChangedPayload['source'];

  @IsString()
  @IsNotEmpty()
  store_id: string;

  @IsOptional()
  @IsString()
  merchant_id: string | null = null;

  @IsString()
  @IsNotEmpty()
  customer_user_id: string;

  @IsOptional()
  @IsString()
  rider_user_id: string | null = null;

  @IsString()
  @IsNotEmpty()
  changed_at: string;

  @IsOptional()
  @IsString()
  notes: string | null = null;
}

// Server-to-server only: authenticated by the shared secret, not a user JWT —
// so it must opt out of the global JwtAuthGuard and ThrottlerGuard (APP_GUARD).
@Public()
@SkipThrottle()
@Controller('internal/events')
@UseGuards(InternalSecretGuard)
export class InternalEventsController {
  constructor(private readonly eventsGateway: EventsGateway) {}

  @Post('order-status-changed')
  orderStatusChanged(@Body() body: OrderStatusChangedDto) {
    this.eventsGateway.emitOrderStatusChanged(body);
    return { ok: true };
  }
}
