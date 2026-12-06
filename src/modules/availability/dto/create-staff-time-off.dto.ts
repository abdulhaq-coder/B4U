import { ApiPropertyOptional } from '@nestjs/swagger';
import { TimeOffType } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

export class CreateStaffTimeOffDto {
  @ApiPropertyOptional({
    description: 'Time-off category (LEAVE, BREAK, SICK, PERSONAL)',
    enum: TimeOffType,
    default: TimeOffType.LEAVE,
  })
  @IsOptional()
  @IsEnum(TimeOffType)
  type?: TimeOffType = TimeOffType.LEAVE;

  @ApiPropertyOptional({
    description: 'Start timestamp in ISO-8601 format (alternative to date + startTime + endTime)',
    example: '2026-12-15T08:00:00.000Z',
  })
  @IsOptional()
  @IsISO8601()
  startsAt?: string;

  @ApiPropertyOptional({
    description: 'End timestamp in ISO-8601 format (alternative to date + startTime + endTime)',
    example: '2026-12-15T10:00:00.000Z',
  })
  @IsOptional()
  @IsISO8601()
  endsAt?: string;

  @ApiPropertyOptional({
    description: 'Local calendar date in branch timezone (YYYY-MM-DD) when using startTime & endTime',
    example: '2026-12-15',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be in YYYY-MM-DD format' })
  date?: string;

  @ApiPropertyOptional({
    description: 'Local start time in 24h HH:mm format (used with date & endTime)',
    example: '13:00',
  })
  @IsOptional()
  @IsString()
  startTime?: string;

  @ApiPropertyOptional({
    description: 'Local end time in 24h HH:mm format, supports 24:00 (used with date & startTime)',
    example: '14:30',
  })
  @IsOptional()
  @IsString()
  endTime?: string;

  @ApiPropertyOptional({
    description: 'Optional reason for leave or break',
    example: 'Lunch break',
    maxLength: 200,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
