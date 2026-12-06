import { ApiPropertyOptional } from '@nestjs/swagger';
import { SalonType } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsBoolean, IsEnum, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

function parseQueryBoolean({ value }: { value: unknown }): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return value;
}

export class ListCategoriesQueryDto {
  @ApiPropertyOptional({
    enum: SalonType,
    description: 'Filter categories by gender scope (LADIES, GENTS, UNISEX)',
  })
  @IsOptional()
  @IsEnum(SalonType)
  genderScope?: SalonType;

  @ApiPropertyOptional({
    type: Boolean,
    default: true,
    description: 'When genderScope is LADIES or GENTS, include UNISEX categories (default: true)',
  })
  @IsOptional()
  @Transform(parseQueryBoolean)
  @IsBoolean()
  includeUnisex?: boolean;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Filter subcategories belonging to a specific parent category ID',
  })
  @IsOptional()
  @IsUUID()
  parentId?: string;

  @ApiPropertyOptional({
    maxLength: 80,
    description: 'Case-insensitive search across category & subcategory names',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(80)
  search?: string;

  @ApiPropertyOptional({
    type: Boolean,
    default: true,
    description: 'Return nested parent->children tree (default: true when parentId is not specified)',
  })
  @IsOptional()
  @Transform(parseQueryBoolean)
  @IsBoolean()
  tree?: boolean;
}

export class AdminListCategoriesQueryDto extends ListCategoriesQueryDto {
  @ApiPropertyOptional({
    type: Boolean,
    default: true,
    description: 'Include inactive categories in admin results (default: true)',
  })
  @IsOptional()
  @Transform(parseQueryBoolean)
  @IsBoolean()
  includeInactive?: boolean;
}
