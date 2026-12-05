import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PostReportReason } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';

export class ReportPostDto {
  @ApiProperty({ enum: PostReportReason, example: PostReportReason.INAPPROPRIATE })
  @IsEnum(PostReportReason)
  reason!: PostReportReason;

  @ApiPropertyOptional({
    description: 'Optional additional context explaining why the post was reported',
    maxLength: 500,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(500)
  details?: string;
}
