import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CoordinatesDto, RouteDto, SearchAddressDto } from './geolocation.dto';
import { GeolocationService } from './geolocation.service';

@ApiTags('Geolocation')
@ApiBearerAuth()
@Throttle({ default: { limit: 20, ttl: 60000 } })
@Controller('geo')
export class GeolocationController {
  constructor(private readonly geo: GeolocationService) {}

  @Get('autocomplete')
  search(@Query() dto: SearchAddressDto) {
    return this.geo.search(dto.q);
  }

  @Get('reverse-geocode')
  reverse(@Query() dto: CoordinatesDto) {
    return this.geo.reverse(dto);
  }

  @Post('routes')
  route(@Body() dto: RouteDto) {
    return this.geo.route(dto.origin, dto.destination);
  }
}
