import { ApiPropertyOptional } from '@nestjs/swagger';
import { PromoDiscountType } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class UpdatePromoDto {
  @ApiPropertyOptional({
    description: 'Updated promo code (3-32 chars, letters/numbers/dash/underscore; stored UPPERCASE)',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z0-9_-]{3,32}$/, {
    message: 'code must be 3-32 characters containing only letters, numbers, dashes, or underscores',
  })
  code?: string;

  @ApiPropertyOptional({
    description: 'Updated title',
    minLength: 2,
    maxLength: 100,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  title?: string;

  @ApiPropertyOptional({
    description: 'Updated description (pass null to clear)',
    nullable: true,
    maxLength: 300,
  })
  @Transform(({ value }) => {
    if (value === null) return null;
    return typeof value === 'string' ? value.trim() || null : value;
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsString()
  @MaxLength(300)
  description?: string | null;

  @ApiPropertyOptional({
    description: 'Updated discount type',
    enum: PromoDiscountType,
  })
  @IsOptional()
  @IsEnum(PromoDiscountType)
  discountType?: PromoDiscountType;

  @ApiPropertyOptional({
    description: 'Updated discount value (> 0; for PERCENTAGE must be <= 100)',
    minimum: 0.01,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99_999_999)
  discountValue?: number;

  @ApiPropertyOptional({
    description: 'Updated minimum order amount (>= 0)',
    minimum: 0,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999)
  minOrderAmount?: number;

  @ApiPropertyOptional({
    description: 'Updated maximum discount cap (pass null to remove cap)',
    nullable: true,
    minimum: 0.01,
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99_999_999)
  maxDiscountAmount?: number | null;

  @ApiPropertyOptional({
    description: 'Updated total usage cap (pass null for unlimited)',
    nullable: true,
    minimum: 1,
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  maxUses?: number | null;

  @ApiPropertyOptional({
    description: 'Updated per-customer redemption limit (>= 1)',
    minimum: 1,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  maxUsesPerCustomer?: number;

  @ApiPropertyOptional({
    description: 'Updated ISO-8601 start timestamp (pass null to clear)',
    nullable: true,
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsDateString()
  startsAt?: string | null;

  @ApiPropertyOptional({
    description: 'Updated ISO-8601 expiration timestamp (pass null to clear)',
    nullable: true,
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsDateString()
  expiresAt?: string | null;

  @ApiPropertyOptional({
    description: 'Restrict to branch UUID (pass null for brand-wide)',
    nullable: true,
    format: 'uuid',
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsUUID()
  branchId?: string | null;

  @ApiPropertyOptional({
    description: 'Enable or disable the promo code',
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
