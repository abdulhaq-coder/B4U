import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';

export class CustomerRescheduleBookingDto {
  @ApiProperty({
    description: 'New appointment calendar date in branch local timezone (YYYY-MM-DD)',
    example: '2026-12-22',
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
    description: 'Optional new online staff member UUID at the same branch assigned to all booking services',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'Optional reason for rescheduling (up to 300 characters)',
    example: 'Need to move my appointment to the afternoon',
    maxLength: 300,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
