import {
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class DiscoveryPageDto {
  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @ApiPropertyOptional({ default: 1, minimum: 1, maximum: 1000 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  page: number = 1;
}

export class ProductSearchDto extends DiscoveryPageDto {
  @ApiProperty({ maxLength: 120 })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  q: string;
}

export class NearbyStoresDto extends DiscoveryPageDto {
  @ApiProperty({ minimum: -90, maximum: 90 })
  @IsLatitude()
  lat: number;

  @ApiProperty({ minimum: -180, maximum: 180 })
  @IsLongitude()
  lng: number;

  @ApiPropertyOptional({ default: 5, minimum: 0.1, maximum: 50 })
  @IsOptional()
  @IsNumber()
  @Min(0.1)
  @Max(50)
  radius_km: number = 5;
}
