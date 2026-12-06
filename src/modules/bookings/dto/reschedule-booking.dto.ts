import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';

export class RescheduleBookingDto {
  @ApiProperty({
    description: 'New appointment calendar date in branch local timezone (YYYY-MM-DD)',
    example: '2026-12-20',
  })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be in YYYY-MM-DD format' })
  date!: string;

  @ApiProperty({
    description: 'New appointment start time in 24h HH:mm format',
    example: '15:30',
  })
  @IsString()
  startTime!: string;

  @ApiPropertyOptional({
    description: 'Optional new staff member UUID (must belong to the same branch)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'Optional reason for rescheduling (included in customer notification)',
    example: 'Stylist schedule adjusted',
    maxLength: 300,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
