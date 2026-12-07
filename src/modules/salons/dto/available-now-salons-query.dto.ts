import { ApiPropertyOptional } from '@nestjs/swagger';
import { SalonType } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { transformSalonTypeFilter } from '../../../common/utils/salon-audience.util';

const parseOptionalNumber = ({ value }: { value: unknown }): unknown => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    return Number(trimmed);
  }
  return Number(value);
};

export class AvailableNowSalonsQueryDto extends PaginationQueryDto {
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
    enum: SalonType,
    description: 'Filter by salon type (LADIES, GENTS, UNISEX or men/women/parlour/salon aliases)',
  })
  @Transform(transformSalonTypeFilter)
  @IsOptional()
  @IsEnum(SalonType)
  type?: SalonType;

  @ApiPropertyOptional({
    description: 'Filter salons by audience (men, women, both, parlour, salon, ladies, gents, unisex — case-insensitive)',
    example: 'women',
  })
  @Transform(transformSalonTypeFilter)
  @IsOptional()
  @IsEnum(SalonType)
  gender?: SalonType;

  @ApiPropertyOptional({
    description: 'Lookahead window in minutes from now to find an immediate available slot',
    default: 120,
    minimum: 30,
    maximum: 360,
  })
  @Transform(parseOptionalNumber)
  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(360)
  withinMinutes?: number;

  @ApiPropertyOptional({
    description: 'Minimum required slot duration in minutes',
    default: 30,
    minimum: 15,
    maximum: 240,
  })
  @Transform(parseOptionalNumber)
  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(240)
  durationMin?: number;
}
