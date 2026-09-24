import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { EventsGateway } from '../events/events.gateway';
import type { OrderStatusChangedPayload } from '../events/order-status-changed.payload';
import { InternalSecretGuard } from './internal-secret.guard';
import { Public } from '../common/decorators';

// Server-to-server only: authenticated by the shared secret, not a user JWT —
// so it must opt out of the global JwtAuthGuard (APP_GUARD).
@Public()
@Controller('internal/events')
@UseGuards(InternalSecretGuard)
export class InternalEventsController {
  constructor(private readonly eventsGateway: EventsGateway) {}

  @Post('order-status-changed')
  orderStatusChanged(@Body() body: OrderStatusChangedPayload) {
    this.eventsGateway.emitOrderStatusChanged(body);
    return { ok: true };
  }
}
