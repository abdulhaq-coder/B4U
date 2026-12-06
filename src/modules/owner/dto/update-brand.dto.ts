import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class UpdateBrandDto {
  @ApiPropertyOptional({
    example: 'Lavish Salon & Spa',
    description: 'Updated brand business name (2 to 80 characters)',
    minLength: 2,
    maxLength: 80,
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional({
    example: 'Premier beauty & styling services across Karachi',
    description: 'Updated brand bio / about text (or null to clear)',
    maxLength: 500,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(500)
  bio?: string | null;

  @ApiPropertyOptional({
    example: '00000000-0000-4000-8000-000000000000',
    description: 'Updated BRAND_LOGO MediaAsset ID (or null to remove logo)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsUUID()
  logoId?: string | null;

  @ApiPropertyOptional({
    example: 'PKR',
    description: 'Default 3-letter ISO 4217 currency code for brand (e.g. PKR, AED, GBP, USD)',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^[A-Z]{3}$/, {
    message: 'currency must be a 3-letter ISO code (e.g. PKR, AED, GBP, USD)',
  })
  currency?: string;
}
