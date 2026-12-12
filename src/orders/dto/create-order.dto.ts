import {
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateOrderDto {
  @ApiProperty()
  @IsUUID()
  cart_id: string;

  @ApiProperty()
  @IsUUID()
  delivery_address_id: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  expected_total_amount?: number;

  @ApiPropertyOptional({
    description: 'Puntos FastGo a canjear (100 pts = S/ 1) sobre el subtotal',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  redeem_points?: number;
}
