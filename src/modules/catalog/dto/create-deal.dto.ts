import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateDealDto {
  @ApiProperty({
    description: 'Deal or package name (2 to 50 characters)',
    minLength: 2,
    maxLength: 50,
    example: 'Bridal Glow Package',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  name!: string;

  @ApiPropertyOptional({
    description: 'Optional deal description (max 300 characters; auto-generated from services if omitted)',
    maxLength: 300,
    example: 'Complete bridal prep including HydraFacial, Manicure, and Signature Makeup.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @ApiProperty({
    description: 'Discounted bundle price (must be strictly less than combined base prices of included services)',
    minimum: 1,
    maximum: 9999999,
    example: 12000,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(9999999)
  discountedPrice!: number;

  @ApiProperty({
    description: '1 to 10 unique Service IDs belonging to the owner brand',
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: 10,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  serviceIds!: string[];

  @ApiPropertyOptional({
    description: 'Optional DEAL_IMAGE MediaAsset ID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  imageId?: string;

  @ApiPropertyOptional({
    description: 'Highlight this deal as a featured package on Explore & salon profile cards',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  isFeatured?: boolean;

  @ApiPropertyOptional({
    description: 'Optional ISO-8601 start date/time for the deal',
    example: '2026-05-01T00:00:00.000Z',
  })
  @IsOptional()
  @IsISO8601()
  startsAt?: string;

  @ApiPropertyOptional({
    description: 'Optional ISO-8601 expiry date/time for the deal (must be after startsAt)',
    example: '2026-06-30T23:59:59.000Z',
  })
  @IsOptional()
  @IsISO8601()
  endsAt?: string;

  @ApiPropertyOptional({
    description: 'Optional subset of owner branch IDs where this deal applies (omit or empty = all branches)',
    type: [String],
    format: 'uuid',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  branchIds?: string[];

  @ApiPropertyOptional({
    description: 'Display sort order (lower appears first)',
    default: 0,
    minimum: 0,
    maximum: 10000,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  sortOrder?: number;

  @ApiPropertyOptional({
    description: 'Whether the deal is active',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
