import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export const CATALOG_ITEM_TYPES = ['all', 'services', 'deals'] as const;
export type CatalogItemTypeFilter = (typeof CATALOG_ITEM_TYPES)[number];

export class ListBranchCatalogQueryDto {
  @ApiPropertyOptional({
    enum: CATALOG_ITEM_TYPES,
    default: 'all',
    description: 'Filter catalog items by type: all, services, or deals',
  })
  @IsOptional()
  @IsIn(CATALOG_ITEM_TYPES)
  type: CatalogItemTypeFilter = 'all';

  @ApiPropertyOptional({
    description: 'Filter by root category or subcategory UUID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({
    description: 'Case-insensitive search across service/deal name or description',
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;
}
