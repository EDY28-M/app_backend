import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrdersService } from './orders.service';
import { CreateOrderDto, CancelOrderDto } from './dto';
import { CurrentUser } from '../common/decorators';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class OrderReviewDto {
  @IsInt()
  @Min(1)
  @Max(5)
  rating: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;
}

@ApiTags('Orders')
@ApiBearerAuth()
@Controller('orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Post()
  @ApiOperation({ summary: 'Crear pedido desde carrito' })
  create(@CurrentUser('id') userId: string, @Body() dto: CreateOrderDto) {
    return this.ordersService.create(userId, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Listar mis pedidos' })
  findMyOrders(
    @CurrentUser('id') userId: string,
    @Query('tab') tab?: 'active' | 'history',
  ) {
    return this.ordersService.findMyOrders(userId, tab ?? 'active');
  }

  @Get(':id')
  @ApiOperation({ summary: 'Obtener detalle de pedido' })
  findOne(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) orderId: string,
  ) {
    return this.ordersService.findOne(userId, orderId);
  }

  @Get(':id/history')
  history(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) orderId: string,
  ) {
    return this.ordersService.history(userId, orderId);
  }

  @Patch(':id/cancel')
  @ApiOperation({ summary: 'Cancelar pedido propio' })
  cancel(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) orderId: string,
    @Body() dto: CancelOrderDto,
  ) {
    return this.ordersService.cancel(orderId, userId, dto.reason);
  }

  @Post(':id/review')
  review(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) orderId: string,
    @Body() dto: OrderReviewDto,
  ) {
    return this.ordersService.review(userId, orderId, dto.rating, dto.comment);
  }

  @Get(':id/review')
  getReview(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) orderId: string,
  ) {
    return this.ordersService.getReview(userId, orderId);
  }
}
