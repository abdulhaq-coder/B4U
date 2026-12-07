import { ApiPropertyOptional } from '@nestjs/swagger';
import { SalonType } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsInt, IsNumber, IsOptional, IsUUID, Max, Min } from 'class-validator';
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

export class ClientHomeQueryDto {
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
    description: 'Nearby search radius in km when lat & lng are supplied',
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

  @ApiPropertyOptional({
    description: 'Optional city ID filter. Defaults to authenticated user city if available.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  cityId?: string;

  @ApiPropertyOptional({
    description: 'Maximum number of salons per horizontal carousel section',
    default: 6,
    minimum: 1,
    maximum: 20,
  })
  @Transform(parseOptionalNumber)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;

  @ApiPropertyOptional({
    enum: SalonType,
    description: 'Filter salons by type (LADIES, GENTS, UNISEX)',
  })
  @Transform(transformSalonTypeFilter)
  @IsOptional()
  @IsEnum(SalonType)
  type?: SalonType;

  @ApiPropertyOptional({
    description: 'Filter salons by audience (men, women, both, ladies, gents, unisex — case-insensitive)',
    example: 'women',
  })
  @Transform(transformSalonTypeFilter)
  @IsOptional()
  @IsEnum(SalonType)
  gender?: SalonType;
}
