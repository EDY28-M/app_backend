import { Body, Controller, Get, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import {
  IsIn,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { CurrentUser, Public } from '../common/decorators';
import { InternalSecretGuard } from '../internal-events/internal-secret.guard';
import { DiscoveryPageDto } from '../stores/dto/discovery.dto';
import { OperationsService } from './operations.service';

export class RiderLocationDto {
  @IsLatitude()
  latitude: number;

  @IsLongitude()
  longitude: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(359.99)
  heading?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(9999)
  accuracy_meters?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(200)
  speed_kph?: number;
}

export class RiderAvailabilityDto {
  @IsIn(['offline', 'available', 'busy'])
  state: 'offline' | 'available' | 'busy';
}

class InternalRiderLocationDto extends RiderLocationDto {
  @IsUUID()
  actor_id: string;
}

class InternalRiderAvailabilityDto extends RiderAvailabilityDto {
  @IsUUID()
  actor_id: string;
}

@Public()
@SkipThrottle()
@UseGuards(InternalSecretGuard)
@Controller('internal/riders')
export class InternalRiderController {
  constructor(private readonly operations: OperationsService) {}

  @Patch('location')
  location(@Body() dto: InternalRiderLocationDto) {
    return this.operations.recordLocation(dto.actor_id, dto);
  }

  @Patch('availability')
  availability(@Body() dto: InternalRiderAvailabilityDto) {
    return this.operations.setAvailability(dto.actor_id, dto.state);
  }
}

@ApiTags('Riders')
@ApiBearerAuth()
@Controller('riders/me')
export class RiderController {
  constructor(private readonly operations: OperationsService) {}

  @Patch('location')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  location(@CurrentUser('id') userId: string, @Body() dto: RiderLocationDto) {
    return this.operations.recordLocation(userId, dto);
  }

  @Patch('availability')
  availability(
    @CurrentUser('id') userId: string,
    @Body() dto: RiderAvailabilityDto,
  ) {
    return this.operations.setAvailability(userId, dto.state);
  }

  @Get('earnings')
  earnings(@CurrentUser('id') userId: string, @Query() page: DiscoveryPageDto) {
    return this.operations.riderEarnings(userId, page);
  }
}

@ApiTags('Merchants')
@ApiBearerAuth()
@Controller('merchants/me')
export class MerchantSettlementsController {
  constructor(private readonly operations: OperationsService) {}

  @Get('settlements')
  settlements(
    @CurrentUser('id') userId: string,
    @Query() page: DiscoveryPageDto,
  ) {
    return this.operations.merchantSettlements(userId, page);
  }
}
