import { ApiPropertyOptional } from '@nestjs/swagger';
import { SalonType } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { transformSalonTypeFilter } from '../../../common/utils/salon-audience.util';
import { parseQueryBoolean } from '../../catalog/catalog.util';

export const EXPLORE_SALONS_SORT = ['nearest', 'rating', 'popular', 'featured'] as const;
export type ExploreSalonsSort = (typeof EXPLORE_SALONS_SORT)[number];

const parseOptionalNumber = ({ value }: { value: unknown }): unknown => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    return Number(trimmed);
  }
  return Number(value);
};

export class ExploreSalonsQueryDto extends PaginationQueryDto {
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
    description: 'Search radius in km when lat & lng are supplied',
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

  @ApiPropertyOptional({ description: 'Filter by city ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  cityId?: string;

  @ApiPropertyOptional({
    description: 'Filter salons offering active services in this root category or subcategory ID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({
    type: Boolean,
    description: 'Only include salons with at least 1 active non-expired deal',
  })
  @IsOptional()
  @Transform(parseQueryBoolean)
  @IsBoolean()
  hasDeals?: boolean;

  @ApiPropertyOptional({
    enum: SalonType,
    description: 'Filter by salon type (LADIES, GENTS, UNISEX)',
  })
  @Transform(transformSalonTypeFilter)
  @IsOptional()
  @IsEnum(SalonType)
  type?: SalonType;

  @ApiPropertyOptional({
    description: 'Filter salons by audience (men, women, both, ladies, gents, unisex — case-insensitive)',
    example: 'men',
  })
  @Transform(transformSalonTypeFilter)
  @IsOptional()
  @IsEnum(SalonType)
  gender?: SalonType;

  @ApiPropertyOptional({
    description:
      'Case-insensitive search across brand name, branch name/address, active service name, deal name, or active stylist name/title',
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;

  @ApiPropertyOptional({
    enum: EXPLORE_SALONS_SORT,
    description: 'Sort order (defaults to nearest when lat/lng supplied, else rating)',
  })
  @IsOptional()
  @IsIn(EXPLORE_SALONS_SORT)
  sort?: ExploreSalonsSort;

  @ApiPropertyOptional({
    type: Boolean,
    description: 'When true, only return salons marked as Featured',
  })
  @IsOptional()
  @Transform(parseQueryBoolean)
  @IsBoolean()
  featuredOnly?: boolean;

  @ApiPropertyOptional({
    type: Boolean,
    description: 'When authenticated as an owner, exclude your own salon branches (competitor view)',
  })
  @IsOptional()
  @Transform(parseQueryBoolean)
  @IsBoolean()
  excludeOwn?: boolean;
}
