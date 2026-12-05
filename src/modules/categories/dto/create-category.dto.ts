import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SalonType } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateCategoryDto {
  @ApiProperty({ example: 'Bridal & Party Makeup', minLength: 2, maxLength: 80 })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name!: string;

  @ApiPropertyOptional({
    example: 'bridal-party-makeup',
    maxLength: 100,
    description: 'Optional URL-friendly slug (auto-generated from name when omitted)',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsString()
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'slug must contain only lowercase letters, numbers, and single hyphens',
  })
  @MaxLength(100)
  slug?: string;

  @ApiPropertyOptional({ example: 'Signature Barat, Walima, Nikah, and party makeup looks.', maxLength: 300 })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(300)
  description?: string;

  @ApiPropertyOptional({ example: 'crown', maxLength: 64 })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(64)
  icon?: string;

  @ApiPropertyOptional({
    enum: SalonType,
    description: 'Defaults to parent genderScope for subcategories, or UNISEX for root categories',
  })
  @IsOptional()
  @IsEnum(SalonType)
  genderScope?: SalonType;

  @ApiPropertyOptional({ format: 'uuid', description: 'Parent category ID (for creating a subcategory)' })
  @IsOptional()
  @IsUUID()
  parentId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Uploaded MediaAsset ID (purpose: CATEGORY_IMAGE)' })
  @IsOptional()
  @IsUUID()
  imageId?: string;

  @ApiPropertyOptional({ example: 10, minimum: 0, maximum: 9999, default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9999)
  sortOrder?: number;

  @ApiPropertyOptional({ example: true, default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
