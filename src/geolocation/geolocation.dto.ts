import { Type } from 'class-transformer';
import {
  IsNumber,
  IsDefined,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class CoordinatesDto {
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng: number;
}

export class SearchAddressDto {
  @IsString()
  @MinLength(3)
  @MaxLength(120)
  q: string;
}

export class RouteDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => CoordinatesDto)
  origin: CoordinatesDto;

  @IsDefined()
  @ValidateNested()
  @Type(() => CoordinatesDto)
  destination: CoordinatesDto;
}
