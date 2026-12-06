import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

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

export class PublicBranchStaffQueryDto {
  @ApiPropertyOptional({
    description: 'Optional single Service ID to filter staff members who perform this service',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @ApiPropertyOptional({
    description:
      'Optional comma-separated UUIDs or repeated query params — filters to active online staff assigned to ALL requested services',
    type: [String],
  })
  @IsOptional()
  @Transform(parseServiceIdsQuery)
  @IsArray()
  @ArrayMaxSize(10)
  @IsUUID(undefined, { each: true })
  serviceIds?: string[];

  @ApiPropertyOptional({
    description: 'Optional Deal/Package UUID (validates deal is active for this branch)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  dealId?: string;

  @ApiPropertyOptional({
    description: 'Optional role/title filter (case-insensitive exact match, e.g. "Master Colorist")',
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  roleTitle?: string;
}
