import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';

export type ScheduleTimeOfDayFilter = 'all' | 'morning' | 'afternoon' | 'evening';

export class ScheduleQueryDto {
  @ApiPropertyOptional({
    description: 'Optional owned branch UUID (aggregates across all owned branches if omitted)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Schedule calendar date in branch timezone (YYYY-MM-DD); defaults to today',
    example: '2026-12-07',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be in YYYY-MM-DD format' })
  date?: string;

  @ApiPropertyOptional({
    description: 'Time-of-day window evaluated in branch timezone (morning < 12:00, afternoon 12:00-16:59, evening >= 17:00)',
    enum: ['all', 'morning', 'afternoon', 'evening'],
    default: 'all',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsOptional()
  @IsIn(['all', 'morning', 'afternoon', 'evening'])
  timeOfDay: ScheduleTimeOfDayFilter = 'all';

  @ApiPropertyOptional({
    description: 'Filter schedule to a specific staff member UUID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'Search schedule by customer name, phone, bookingCode, service name, or staff name',
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;
}
