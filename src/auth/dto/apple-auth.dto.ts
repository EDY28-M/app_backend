import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AppleAuthDto {
  @ApiProperty({
    description: 'Apple identityToken JWT obtained from Sign in with Apple',
  })
  @IsString()
  @IsNotEmpty()
  identity_token: string;

  @ApiPropertyOptional({
    description: 'Given name sent by Apple on first authorization',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  first_name?: string;

  @ApiPropertyOptional({
    description: 'Family name sent by Apple on first authorization',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  last_name?: string;
}
