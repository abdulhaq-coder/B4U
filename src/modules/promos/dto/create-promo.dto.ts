import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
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
} from 'class-validator';

export class CreatePromoDto {
  @ApiProperty({
    description: 'Unique promo code (3-32 chars, letters/numbers/dash/underscore; stored UPPERCASE)',
    example: 'EID2026',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsString()
  @Matches(/^[A-Z0-9_-]{3,32}$/, {
    message: 'code must be 3-32 characters containing only letters, numbers, dashes, or underscores',
  })
  code!: string;

  @ApiProperty({
    description: 'Display title for the promo code',
    minLength: 2,
    maxLength: 100,
    example: 'Eid Special 15% Off',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  title!: string;

  @ApiPropertyOptional({
    description: 'Optional promo description or terms',
    maxLength: 300,
    example: 'Valid on bookings above PKR 2,000.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @ApiProperty({
    description: 'Discount type: PERCENTAGE or FIXED',
    enum: PromoDiscountType,
    example: PromoDiscountType.PERCENTAGE,
  })
  @IsEnum(PromoDiscountType)
  discountType!: PromoDiscountType;

  @ApiProperty({
    description: 'Discount value (> 0; for PERCENTAGE must be <= 100)',
    minimum: 0.01,
    example: 15,
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99_999_999)
  discountValue!: number;

  @ApiPropertyOptional({
    description: 'Minimum booking subtotal required to apply this promo',
    minimum: 0,
    default: 0,
    example: 2000,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999)
  minOrderAmount?: number;

  @ApiPropertyOptional({
    description: 'Optional cap on discount amount (primarily for PERCENTAGE promos)',
    minimum: 0.01,
    example: 1000,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99_999_999)
  maxDiscountAmount?: number;

  @ApiPropertyOptional({
    description: 'Optional total redemption cap across all customers (>= 1)',
    minimum: 1,
    example: 100,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  maxUses?: number;

  @ApiPropertyOptional({
    description: 'Maximum times a single customer can redeem this promo (>= 1, default 1)',
    minimum: 1,
    default: 1,
    example: 1,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  maxUsesPerCustomer?: number;

  @ApiPropertyOptional({
    description: 'Optional ISO-8601 start timestamp when promo becomes active',
    example: '2026-12-01T00:00:00.000Z',
  })
  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @ApiPropertyOptional({
    description: 'Optional ISO-8601 expiration timestamp',
    example: '2026-12-31T23:59:59.000Z',
  })
  @IsOptional()
  @IsDateString()
  expiresAt?: string;

  @ApiPropertyOptional({
    description: 'Optional branch UUID to restrict promo to a single branch (omit for all brand branches)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Whether the promo code is immediately active',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
