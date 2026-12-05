import { ApiPropertyOptional } from '@nestjs/swagger';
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
  ValidateIf,
} from 'class-validator';

export class UpdateDealDto {
  @ApiPropertyOptional({
    description: 'Updated deal name (2 to 50 characters)',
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
    description: 'Updated description (or null to revert to auto-generated fallback)',
    maxLength: 300,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || null : value))
  @ValidateIf((o: UpdateDealDto) => o.description !== null && o.description !== undefined)
  @IsString()
  @MaxLength(300)
  description?: string | null;

  @ApiPropertyOptional({
    description: 'Updated discounted price (must be strictly less than combined base prices)',
    minimum: 1,
    maximum: 9999999,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(9999999)
  discountedPrice?: number;

  @ApiPropertyOptional({
    description: 'Replacement list of 1 to 10 unique Service IDs belonging to the owner brand',
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: 10,
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  serviceIds?: string[];

  @ApiPropertyOptional({
    description: 'Updated DEAL_IMAGE MediaAsset ID (or null to remove image)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdateDealDto) => o.imageId !== null && o.imageId !== undefined)
  @IsUUID()
  imageId?: string | null;

  @ApiPropertyOptional({ description: 'Toggle featured flag' })
  @IsOptional()
  @IsBoolean()
  isFeatured?: boolean;

  @ApiPropertyOptional({
    description: 'Updated ISO-8601 start date/time (or null to clear)',
    nullable: true,
  })
  @ValidateIf((o: UpdateDealDto) => o.startsAt !== null && o.startsAt !== undefined)
  @IsISO8601()
  startsAt?: string | null;

  @ApiPropertyOptional({
    description: 'Updated ISO-8601 expiry date/time (or null to clear)',
    nullable: true,
  })
  @ValidateIf((o: UpdateDealDto) => o.endsAt !== null && o.endsAt !== undefined)
  @IsISO8601()
  endsAt?: string | null;

  @ApiPropertyOptional({
    description: 'Replacement subset of owner branch IDs (empty array [] applies to all branches)',
    type: [String],
    format: 'uuid',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  branchIds?: string[];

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

  @ApiPropertyOptional({ description: 'Toggle active state' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
