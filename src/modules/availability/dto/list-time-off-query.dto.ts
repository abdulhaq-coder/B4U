import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class ListTimeOffQueryDto {
  @ApiPropertyOptional({
    description: 'Filter time-off overlapping on or after this date (YYYY-MM-DD) or ISO-8601 timestamp',
    example: '2026-12-01',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  from?: string;

  @ApiPropertyOptional({
    description: 'Filter time-off overlapping on or before this date (YYYY-MM-DD) or ISO-8601 timestamp',
    example: '2026-12-31',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  to?: string;
}
