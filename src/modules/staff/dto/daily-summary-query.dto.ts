import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, Matches } from 'class-validator';

export class DailySummaryQueryDto {
  @ApiPropertyOptional({
    description: 'Local calendar date in branch timezone (YYYY-MM-DD). Defaults to today in branch timezone.',
    example: '2026-05-01',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be in YYYY-MM-DD format' })
  date?: string;
}
