import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export const EXPLORE_TABS = ['all', 'my', 'trending', 'discover'] as const;
export type ExploreTab = (typeof EXPLORE_TABS)[number];

const parseOptionalNumber = ({ value }: { value: unknown }): unknown => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    return Number(trimmed);
  }
  return Number(value);
};

export class PostsPaginationDto extends PaginationQueryDto {
  @ApiPropertyOptional({ default: 10, minimum: 1, maximum: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  override limit: number = 10;
}

export class ListPostsQueryDto extends PostsPaginationDto {
  @ApiPropertyOptional({
    enum: EXPLORE_TABS,
    default: 'all',
    description:
      'Explore feed tab: all (latest, or smart-ranked when lat/lng provided), discover (gravity + engagement + proximity + anti-spam), trending (scored), or my (authenticated owner posts)',
  })
  @IsOptional()
  @IsIn(EXPLORE_TABS)
  tab: ExploreTab = 'all';

  @ApiPropertyOptional({
    description: 'Viewer latitude (-90 to 90). Must be paired with lng.',
    minimum: -90,
    maximum: 90,
    example: 24.8607,
  })
  @Transform(parseOptionalNumber)
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @ApiPropertyOptional({
    description: 'Viewer longitude (-180 to 180). Must be paired with lat.',
    minimum: -180,
    maximum: 180,
    example: 67.0011,
  })
  @Transform(parseOptionalNumber)
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @ApiPropertyOptional({
    description: 'Proximity boost radius in km when lat & lng are supplied',
    default: 25,
    minimum: 1,
    maximum: 200,
  })
  @Transform(parseOptionalNumber)
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(200)
  radiusKm?: number;

  @ApiPropertyOptional({ description: 'Filter by top-level category ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({ description: 'Filter by subcategory ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  subcategoryId?: string;

  @ApiPropertyOptional({ description: 'Filter by branch ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ description: 'Filter by city ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  cityId?: string;

  @ApiPropertyOptional({ description: 'Filter by linked Service ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @ApiPropertyOptional({ description: 'Filter by linked Deal ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  dealId?: string;

  @ApiPropertyOptional({
    description: 'Case-insensitive search across caption, brand, category, and stylist name',
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;
}
