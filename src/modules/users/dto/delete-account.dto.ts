import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class DeleteAccountDto {
  @ApiPropertyOptional({
    example: 'Password123',
    description: 'Current password (required for accounts that have a password set)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  password?: string;
}

