import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { IsNumber, IsUUID, Min } from 'class-validator';
import { CurrentUser, Public, Roles } from '../common/decorators';
import { RolesGuard } from '../common/guards';
import { PaymentsService } from './payments.service';
import { InternalSecretGuard } from '../internal-events/internal-secret.guard';

export class SelectPaymentDto {
  @IsUUID()
  payment_method_id: string;
}

export class ConfirmCashDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  received_amount: number;
}

class InternalConfirmCashDto extends ConfirmCashDto {
  @IsUUID()
  actor_id: string;
}

@Public()
@SkipThrottle()
@UseGuards(InternalSecretGuard)
@Controller('internal/payments')
export class InternalPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post(':orderId/:paymentId/confirm-cash')
  confirm(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: InternalConfirmCashDto,
  ) {
    return this.payments.confirmCash(
      dto.actor_id,
      orderId,
      paymentId,
      dto.received_amount,
    );
  }
}

@ApiTags('Payments')
@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Public()
  @Get('payment-methods')
  methods() {
    return this.payments.methods();
  }

  @ApiBearerAuth()
  @Post('orders/:id/payments')
  select(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) orderId: string,
    @Body() dto: SelectPaymentDto,
  ) {
    return this.payments.selectCash(userId, orderId, dto.payment_method_id);
  }

  @ApiBearerAuth()
  @UseGuards(RolesGuard)
  @Roles('admin')
  @Post('orders/:id/payments/:paymentId/confirm-cash')
  confirmCash(
    @CurrentUser('id') actorId: string,
    @Param('id', ParseUUIDPipe) orderId: string,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: ConfirmCashDto,
  ) {
    return this.payments.confirmCash(
      actorId,
      orderId,
      paymentId,
      dto.received_amount,
    );
  }
}
