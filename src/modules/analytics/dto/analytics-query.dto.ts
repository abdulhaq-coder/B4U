import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';

export type AnalyticsPeriod =
  | 'today'
  | 'this_week'
  | 'this_month'
  | 'last_30_days'
  | 'this_year'
  | 'custom';

export class AnalyticsQueryDto {
  @ApiPropertyOptional({
    description: 'Analytics period evaluated in branch timezone (defaults to this_month)',
    enum: ['today', 'this_week', 'this_month', 'last_30_days', 'this_year', 'custom'],
    default: 'this_month',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsOptional()
  @IsIn(['today', 'this_week', 'this_month', 'last_30_days', 'this_year', 'custom'])
  period: AnalyticsPeriod = 'this_month';

  @ApiPropertyOptional({
    description: 'Custom start date (inclusive, YYYY-MM-DD in branch timezone)',
    example: '2026-12-01',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be in YYYY-MM-DD format' })
  from?: string;

  @ApiPropertyOptional({
    description: 'Custom end date (inclusive, YYYY-MM-DD in branch timezone)',
    example: '2026-12-31',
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
}
