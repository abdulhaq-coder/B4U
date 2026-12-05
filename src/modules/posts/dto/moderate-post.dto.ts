import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const POST_MODERATION_ACTIONS = ['HIDE', 'RESTORE', 'REMOVE', 'DISMISS_REPORTS'] as const;
export type PostModerationAction = (typeof POST_MODERATION_ACTIONS)[number];

export class ModeratePostDto {
  @ApiProperty({
    enum: POST_MODERATION_ACTIONS,
    example: 'HIDE',
    description: 'Moderation decision to apply on the post and its open reports',
  })
  @IsIn(POST_MODERATION_ACTIONS)
  action!: PostModerationAction;

  @ApiPropertyOptional({
    description: 'Optional moderation reason recorded on the post (recommended for HIDE/REMOVE)',
    maxLength: 500,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
