import {
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export enum AuthProviderDto {
  PHONE = 'phone',
  EMAIL = 'email',
  GOOGLE = 'google',
  APPLE = 'apple',
}

export class RegisterDto {
  @ApiPropertyOptional({ example: 'Juan' })
  @ValidateIf((dto: RegisterDto) => dto.auth_provider !== AuthProviderDto.APPLE)
  @IsString()
  @IsNotEmpty()
  first_name?: string;

  @ApiPropertyOptional({ example: 'Pérez' })
  @IsString()
  @IsOptional()
  last_name?: string;

  @ApiProperty({ enum: AuthProviderDto, example: 'phone' })
  @IsEnum(AuthProviderDto)
  auth_provider: AuthProviderDto;

  @ApiPropertyOptional({ example: '+51962345678' })
  @IsOptional()
  @Matches(/^\+[1-9]\d{6,14}$/, {
    message: 'phone_e164 debe estar en formato E.164 (ej: +51962345678)',
  })
  phone_e164?: string;

  @ApiPropertyOptional({ example: 'juan@correo.com' })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional({
    example: 'MiPassword123',
    minLength: 6,
    maxLength: 72,
  })
  @IsOptional()
  @IsString()
  @MinLength(6)
  @MaxLength(72)
  password?: string;

  @ApiPropertyOptional({
    description: '6-digit OTP code required for phone registration',
  })
  @IsOptional()
  @IsString()
  otp_code?: string;

  @ApiPropertyOptional({ description: 'Google ID token' })
  @IsOptional()
  @IsString()
  google_token?: string;

  @ApiPropertyOptional({ description: 'Apple identity token' })
  @IsOptional()
  @IsString()
  apple_token?: string;
}
