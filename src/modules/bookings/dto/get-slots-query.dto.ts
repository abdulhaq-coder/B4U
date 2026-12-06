import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
} from 'class-validator';
import { parseQueryBoolean } from '../../catalog/catalog.util';

function parseServiceIdsQuery({ value }: { value: unknown }): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  const rawList = Array.isArray(value) ? value : [value];
  const flattened: string[] = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string') return value;
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (trimmed) flattened.push(trimmed);
    }
  }
  return flattened.length > 0 ? flattened : undefined;
}

export class GetSlotsQueryDto {
  @ApiProperty({
    description: 'Calendar date in branch timezone (YYYY-MM-DD)',
    example: '2026-12-07',
  })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be in YYYY-MM-DD format' })
  date!: string;

  @ApiPropertyOptional({
    description: 'Optional comma-separated UUIDs or repeated query params of services to book',
    type: [String],
  })
  @IsOptional()
  @Transform(parseServiceIdsQuery)
  @IsArray()
  @ArrayMaxSize(10)
  @IsUUID(undefined, { each: true })
  serviceIds?: string[];

  @ApiPropertyOptional({
    description: 'Optional Deal/Package UUID to calculate required slot duration',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  dealId?: string;

  @ApiPropertyOptional({
    description: 'Optional specific Staff UUID to check availability for',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'Slot step granularity in minutes',
    enum: [15, 30, 60],
    default: 30,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([15, 30, 60])
  slotIntervalMin: number = 30;

  @ApiPropertyOptional({
    type: Boolean,
    default: false,
    description: 'When true, includes unavailable/booked slots with available: false (default false hides booked slots)',
  })
  @IsOptional()
  @Transform(parseQueryBoolean)
  @IsBoolean()
  includeUnavailable?: boolean;
}
