import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export const DEVICE_PLATFORMS = ['android', 'ios', 'web'] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

export class RegisterDeviceTokenDto {
  @ApiProperty({
    description: 'FCM registration token for the device',
    maxLength: 512,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  token: string;

  @ApiProperty({
    description: 'Client platform',
    enum: DEVICE_PLATFORMS,
    example: 'android',
  })
  @IsIn(DEVICE_PLATFORMS)
  platform: DevicePlatform;

  @ApiPropertyOptional({
    description: 'Human-readable device model or label',
    maxLength: 120,
    example: 'Pixel 8',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  device_name?: string;

  @ApiPropertyOptional({
    description: 'Application version string',
    maxLength: 32,
    example: '1.0.0',
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  app_version?: string;
}

export class UnregisterDeviceTokenDto {
  @ApiProperty({
    description: 'FCM registration token to deactivate',
    maxLength: 512,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  token: string;
}
