import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators';
import { LoyaltyService } from './loyalty.service';

@ApiTags('Loyalty')
@ApiBearerAuth()
@Controller('users/me/loyalty')
export class LoyaltyController {
  constructor(private readonly loyaltyService: LoyaltyService) {}

  @Get('delivery-fee')
  @ApiOperation({
    summary: 'Cotizar el envío según lealtad y subtotal',
  })
  quoteDeliveryFee(
    @CurrentUser('id') userId: string,
    @Query('subtotal') subtotalRaw?: string,
  ) {
    const subtotal = Number(subtotalRaw ?? 0);
    if (!Number.isFinite(subtotal) || subtotal < 0) {
      throw new BadRequestException('Subtotal inválido');
    }
    return this.loyaltyService.quoteDeliveryFee(userId, subtotal);
  }

  @Get('redeemable-products')
  @ApiOperation({ summary: 'Productos canjeables con puntos' })
  getRedeemableProducts(@CurrentUser('id') userId: string) {
    return this.loyaltyService.getRedeemableProducts(userId);
  }

  @Get()
  @ApiOperation({ summary: 'Resumen de lealtad del usuario autenticado' })
  getMine(@CurrentUser('id') userId: string) {
    return this.loyaltyService.getLoyaltyOverview(userId);
  }
}
