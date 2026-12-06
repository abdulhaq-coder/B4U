import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, Matches } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { EarningsPeriod } from '../../../common/utils/time.util';

export type WorkLogRecordStatusFilter =
  | 'all'
  | 'completed'
  | 'confirmed'
  | 'pending'
  | 'cancelled'
  | 'voided';

export class StaffEarningsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Named period resolved in the staff branch timezone (ignored when custom from/to are provided)',
    enum: ['this_month', 'this_week', 'today', 'all_time'],
    default: 'this_month',
  })
  @IsOptional()
  @IsIn(['this_month', 'this_week', 'today', 'all_time'])
  period: EarningsPeriod = 'this_month';

  @ApiPropertyOptional({
    description: 'Optional custom start date (inclusive) in branch timezone (YYYY-MM-DD)',
    example: '2026-05-01',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be in YYYY-MM-DD format' })
  from?: string;

  @ApiPropertyOptional({
    description: 'Optional custom end date (inclusive) in branch timezone (YYYY-MM-DD)',
    example: '2026-05-31',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be in YYYY-MM-DD format' })
  to?: string;

  @ApiPropertyOptional({
    description: 'Filter paginated unified earnings records (bookings + manual work logs) by status',
    enum: ['all', 'completed', 'confirmed', 'pending', 'cancelled', 'voided'],
    default: 'all',
  })
  @IsOptional()
  @IsIn(['all', 'completed', 'confirmed', 'pending', 'cancelled', 'voided'])
  recordStatus: WorkLogRecordStatusFilter = 'all';
}
