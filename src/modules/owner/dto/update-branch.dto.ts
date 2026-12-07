import { ApiPropertyOptional } from '@nestjs/swagger';
import { SalonType } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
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

export class UpdateBranchDto {
  @ApiPropertyOptional({
    example: 'DHA Phase 6 Branch',
    description: 'Branch name (2 to 60 characters, or null for single-location brand)',
    minLength: 2,
    maxLength: 60,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  name?: string | null;

  @ApiPropertyOptional({
    example: '0300 9876543',
    description: 'Contact phone number for branch (normalized to E.164 using branch city country code)',
    maxLength: 20,
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(20)
  phone?: string;

  @ApiPropertyOptional({
    example: 'Plot 14-C, Bukhari Commercial, DHA Phase 6',
    description: 'Detailed street address (5 to 200 characters)',
    minLength: 5,
    maxLength: 200,
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(5)
  @MaxLength(200)
  addressLine?: string;

  @ApiPropertyOptional({
    example: '00000000-0000-4000-8000-000000000000',
    description: 'Active City ID from GET /api/v1/locations/cities',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  cityId?: string;

  @ApiPropertyOptional({
    example: 24.8012,
    description: 'GPS latitude (-90 to 90, or null alongside longitude to clear coordinates)',
    minimum: -90,
    maximum: 90,
    nullable: true,
  })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  @ApiPropertyOptional({
    example: 67.0589,
    description: 'GPS longitude (-180 to 180, or null alongside latitude to clear coordinates)',
    minimum: -180,
    maximum: 180,
    nullable: true,
  })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number | null;

  @ApiPropertyOptional({
    enum: SalonType,
    example: SalonType.UNISEX,
    description: 'Target clientele type (LADIES, GENTS, UNISEX)',
  })
  @IsOptional()
  @IsEnum(SalonType)
  type?: SalonType;

  @ApiPropertyOptional({
    example: 'Asia/Karachi',
    description: 'Valid IANA timezone (e.g. Asia/Karachi, Asia/Dubai, Europe/London, America/New_York)',
    maxLength: 64,
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(64)
  timezone?: string;

  @ApiPropertyOptional({
    example: 'PKR',
    description: '3-letter ISO 4217 currency code for this branch (e.g. PKR, AED, GBP, USD)',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^[A-Z]{3}$/, {
    message: 'currency must be a 3-letter ISO code (e.g. PKR, AED, GBP, USD)',
  })
  currency?: string;

  @ApiPropertyOptional({
    example: ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'],
    description: 'Full ordered list of 1 to 10 BRANCH_IMAGE MediaAsset IDs (index 0 = cover photo)',
    type: [String],
    minItems: 1,
    maxItems: 10,
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1, { message: 'At least 1 branch photo is required' })
  @ArrayMaxSize(10, { message: 'Maximum 10 branch photos allowed' })
  @ArrayUnique({ message: 'Duplicate image IDs are not allowed' })
  @IsUUID('4', { each: true })
  imageIds?: string[];

  @ApiPropertyOptional({
    example: true,
    description: 'When true, new customer APP bookings at this branch are automatically CONFIRMED instead of PENDING',
  })
  @IsOptional()
  @IsBoolean()
  autoConfirmBookings?: boolean;

  @ApiPropertyOptional({
    example: 2,
    description: 'Minimum hours before appointment start that a customer may cancel (0 = no cutoff, up to 168 hours)',
    minimum: 0,
    maximum: 168,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(168)
  cancellationCutoffHours?: number;

  @ApiPropertyOptional({
    example: 2,
    description: 'Minimum hours before appointment start that a customer may reschedule (0 to 168 hours)',
    minimum: 0,
    maximum: 168,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(168)
  rescheduleCutoffHours?: number;

  @ApiPropertyOptional({
    example: 3,
    description: 'Maximum number of times a customer may reschedule a booking (0 to 10)',
    minimum: 0,
    maximum: 10,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10)
  maxCustomerReschedules?: number;

  @ApiPropertyOptional({
    example: 90,
    description: 'Maximum days in advance customers may book appointments (1 to 365)',
    minimum: 1,
    maximum: 365,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  maxAdvanceBookingDays?: number;

  @ApiPropertyOptional({
    example: 10,
    description: 'Turnover/cleanup buffer minutes added between consecutive bookings (0 to 120)',
    minimum: 0,
    maximum: 120,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(120)
  bookingBufferMin?: number;
}
