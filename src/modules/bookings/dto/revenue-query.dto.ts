import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';
import { EarningsPeriod } from '../../../common/utils/time.util';

export class RevenueQueryDto {
  @ApiPropertyOptional({
    description: 'Optional owned branch UUID (aggregates across all owned branches if omitted)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Named period evaluated in branch timezone (ignored when custom from/to are provided)',
    enum: ['today', 'this_week', 'this_month', 'all_time'],
    default: 'today',
  })
  @IsOptional()
  @IsIn(['today', 'this_week', 'this_month', 'all_time'])
  period: EarningsPeriod = 'today';

  @ApiPropertyOptional({
    description: 'Optional custom start date (inclusive, YYYY-MM-DD)',
    example: '2026-12-01',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be in YYYY-MM-DD format' })
  from?: string;

  @ApiPropertyOptional({
    description: 'Optional custom end date (inclusive, YYYY-MM-DD)',
    example: '2026-12-31',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be in YYYY-MM-DD format' })
  to?: string;
}
