import { Body, Controller, Delete, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators';
import {
  RegisterDeviceTokenDto,
  UnregisterDeviceTokenDto,
} from './dto/device-token.dto';
import { PushService } from './push.service';

@ApiTags('Notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly pushService: PushService) {}

  @Post('device-tokens')
  @ApiOperation({ summary: 'Register or refresh a device push token' })
  registerDeviceToken(
    @CurrentUser('id') userId: string,
    @Body() dto: RegisterDeviceTokenDto,
  ) {
    return this.pushService.registerToken(userId, dto);
  }

  @Delete('device-tokens')
  @ApiOperation({ summary: 'Deactivate a device push token' })
  unregisterDeviceToken(
    @CurrentUser('id') userId: string,
    @Body() dto: UnregisterDeviceTokenDto,
  ) {
    return this.pushService.unregisterToken(userId, dto.token);
  }
}
