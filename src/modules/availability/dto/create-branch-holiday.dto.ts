import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class CreateBranchHolidayDto {
  @ApiProperty({
    description: 'Holiday calendar date in branch local timezone (YYYY-MM-DD)',
    example: '2026-12-25',
  })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be in YYYY-MM-DD format' })
  date!: string;

  @ApiPropertyOptional({
    description: 'Whether the branch is closed for the full day (default: true)',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  isFullDay?: boolean = true;

  @ApiPropertyOptional({
    description: 'Partial-day closure start time in 24h HH:mm format (required when isFullDay is false)',
    example: '13:00',
  })
  @IsOptional()
  @IsString()
  closedFrom?: string;

  @ApiPropertyOptional({
    description: 'Partial-day closure end time in 24h HH:mm format, supports 24:00 (required when isFullDay is false)',
    example: '15:00',
  })
  @IsOptional()
  @IsString()
  closedTo?: string;

  @ApiPropertyOptional({
    description: 'Optional reason shown to customers when slots are unavailable',
    example: 'Eid Holiday',
    maxLength: 150,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(150)
  reason?: string;
}
