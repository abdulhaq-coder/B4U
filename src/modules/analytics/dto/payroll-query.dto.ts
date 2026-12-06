import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';

export type PayrollOutputFormat = 'json' | 'csv';

export class PayrollQueryDto {
  @ApiPropertyOptional({
    description: 'Calendar month in YYYY-MM format (defaults to current calendar month in branch timezone)',
    example: '2026-12',
  })
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'month must be in YYYY-MM format' })
  month?: string;

  @ApiPropertyOptional({
    description: 'Optional custom start date (inclusive, YYYY-MM-DD in branch timezone)',
    example: '2026-12-01',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be in YYYY-MM-DD format' })
  from?: string;

  @ApiPropertyOptional({
    description: 'Optional custom end date (inclusive, YYYY-MM-DD in branch timezone)',
    example: '2026-12-15',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be in YYYY-MM-DD format' })
  to?: string;

  @ApiPropertyOptional({
    description: 'Optional owned branch UUID (aggregates across all owned branches if omitted)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Response format: json or csv (downloads RFC-4180 CSV attachment)',
    enum: ['json', 'csv'],
    default: 'json',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsOptional()
  @IsIn(['json', 'csv'])
  format: PayrollOutputFormat = 'json';
}
