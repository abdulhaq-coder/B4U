import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateServiceDto {
  @ApiProperty({
    description: 'Service name (2 to 50 characters)',
    minLength: 2,
    maxLength: 50,
    example: 'Signature Haircut & Blowdry',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  name!: string;

  @ApiPropertyOptional({
    description: 'Short service description (max 200 characters)',
    maxLength: 200,
    example: 'Precision haircut, relaxing wash, and voluminous blowdry finish.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @ApiProperty({
    description: 'Base price in major currency units (e.g. 1500 PKR)',
    minimum: 1,
    maximum: 9999999,
    example: 1500,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(9999999)
  price!: number;

  @ApiPropertyOptional({
    description: 'Optional discount percentage (0 to 99)',
    default: 0,
    minimum: 0,
    maximum: 99,
    example: 10,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(99)
  discountPercent?: number;

  @ApiPropertyOptional({
    description: 'Service duration in minutes (5 to 480)',
    default: 30,
    minimum: 5,
    maximum: 480,
    example: 45,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(480)
  durationMin?: number;

  @ApiProperty({
    description: 'Active root ServiceCategory ID',
    format: 'uuid',
  })
  @IsUUID()
  categoryId!: string;

  @ApiPropertyOptional({
    description: 'Optional active subcategory ID belonging to categoryId',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  subcategoryId?: string;

  @ApiPropertyOptional({
    description: 'Optional SERVICE_IMAGE MediaAsset ID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  imageId?: string;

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
    description: 'Whether the service is currently active',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
