import { ApiPropertyOptional } from '@nestjs/swagger';
import { BookingSource } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export type BookingStatusFilter =
  | 'all'
  | 'pending'
  | 'confirmed'
  | 'completed'
  | 'cancelled'
  | 'no_show';

export class ListBookingsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Filter by specific branch UUID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Filter bookings by lifecycle status',
    enum: ['all', 'pending', 'confirmed', 'completed', 'cancelled', 'no_show'],
    default: 'all',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsOptional()
  @IsIn(['all', 'pending', 'confirmed', 'completed', 'cancelled', 'no_show'])
  status: BookingStatusFilter = 'all';

  @ApiPropertyOptional({
    description: 'Filter by assigned staff UUID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'Filter by booking source (APP or WALK_IN)',
    enum: BookingSource,
  })
  @IsOptional()
  @IsEnum(BookingSource)
  source?: BookingSource;

  @ApiPropertyOptional({
    description: 'Filter bookings starting on a single calendar date (YYYY-MM-DD in branch timezone)',
    example: '2026-12-07',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be in YYYY-MM-DD format' })
  date?: string;

  @ApiPropertyOptional({
    description: 'Filter bookings starting on or after this date (YYYY-MM-DD in branch timezone)',
    example: '2026-12-01',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be in YYYY-MM-DD format' })
  from?: string;

  @ApiPropertyOptional({
    description: 'Filter bookings starting on or before this date (YYYY-MM-DD in branch timezone)',
    example: '2026-12-31',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be in YYYY-MM-DD format' })
  to?: string;

  @ApiPropertyOptional({
    description: 'Search by customer name, phone, bookingCode, service/deal name, or staff name',
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;
}
