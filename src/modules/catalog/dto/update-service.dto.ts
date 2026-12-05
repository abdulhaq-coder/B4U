import { ApiPropertyOptional } from '@nestjs/swagger';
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
  ValidateIf,
} from 'class-validator';

export class UpdateServiceDto {
  @ApiPropertyOptional({
    description: 'Updated service name (2 to 50 characters)',
    minLength: 2,
    maxLength: 50,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  name?: string;

  @ApiPropertyOptional({
    description: 'Updated service description (or null to clear)',
    maxLength: 200,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || null : value))
  @ValidateIf((o: UpdateServiceDto) => o.description !== null && o.description !== undefined)
  @IsString()
  @MaxLength(200)
  description?: string | null;

  @ApiPropertyOptional({
    description: 'Updated base price in major currency units',
    minimum: 1,
    maximum: 9999999,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(9999999)
  price?: number;

  @ApiPropertyOptional({
    description: 'Updated discount percentage (0 to 99)',
    minimum: 0,
    maximum: 99,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(99)
  discountPercent?: number;

  @ApiPropertyOptional({
    description: 'Updated service duration in minutes (5 to 480)',
    minimum: 5,
    maximum: 480,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(480)
  durationMin?: number;

  @ApiPropertyOptional({
    description: 'Updated active root ServiceCategory ID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({
    description: 'Updated active subcategory ID (or null to clear)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdateServiceDto) => o.subcategoryId !== null && o.subcategoryId !== undefined)
  @IsUUID()
  subcategoryId?: string | null;

  @ApiPropertyOptional({
    description: 'Updated SERVICE_IMAGE MediaAsset ID (or null to remove image)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdateServiceDto) => o.imageId !== null && o.imageId !== undefined)
  @IsUUID()
  imageId?: string | null;

  @ApiPropertyOptional({
    description: 'Updated sort order',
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
    description: 'Toggle service active state',
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
