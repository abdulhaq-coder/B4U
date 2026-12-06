import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class RefreshTokenDto {
  @ApiPropertyOptional({ description: 'Optional on web when using httpOnly cookies, required on mobile' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  refreshToken?: string;
}
