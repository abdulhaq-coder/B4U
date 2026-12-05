import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MediaPurpose } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export const ALLOWED_VIDEO_CONTENT_TYPES = [
  'video/mp4',
  'video/quicktime',
  'video/webm',
] as const;

export type VideoContentType = (typeof ALLOWED_VIDEO_CONTENT_TYPES)[number];

export const MAX_VIDEO_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

export class PresignedUploadDto {
  @ApiProperty({ enum: [MediaPurpose.POST_VIDEO], example: MediaPurpose.POST_VIDEO })
  @IsIn([MediaPurpose.POST_VIDEO])
  purpose!: typeof MediaPurpose.POST_VIDEO;

  @ApiProperty({
    enum: ALLOWED_VIDEO_CONTENT_TYPES,
    example: 'video/mp4',
  })
  @IsIn(ALLOWED_VIDEO_CONTENT_TYPES)
  contentType!: VideoContentType;

  @ApiProperty({
    description: 'Video file size in bytes (1 KB to 50 MB)',
    example: 10485760,
    minimum: 1024,
    maximum: MAX_VIDEO_SIZE_BYTES,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1024)
  @Max(MAX_VIDEO_SIZE_BYTES)
  sizeBytes!: number;

  @ApiPropertyOptional({
    description: 'Video duration in seconds (1 to 180 seconds)',
    example: 30,
    minimum: 1,
    maximum: 180,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(180)
  durationSec?: number;

  @ApiPropertyOptional({
    description: 'Video width in pixels',
    example: 1080,
    minimum: 1,
    maximum: 4096,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(4096)
  width?: number;

  @ApiPropertyOptional({
    description: 'Video height in pixels',
    example: 1920,
    minimum: 1,
    maximum: 4096,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(4096)
  height?: number;
}
