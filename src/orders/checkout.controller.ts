import { Body, Controller, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators';
import { CreateOrderDto } from './dto';
import { OrdersService } from './orders.service';

@ApiTags('Checkout')
@ApiBearerAuth()
@Controller('checkout')
export class CheckoutController {
  constructor(private readonly orders: OrdersService) {}

  @Post('quote')
  quote(@CurrentUser('id') userId: string, @Body() dto: CreateOrderDto) {
    return this.orders.quote(userId, dto);
  }
}
