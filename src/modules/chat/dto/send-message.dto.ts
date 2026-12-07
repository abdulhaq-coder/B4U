import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class SendMessageDto {
  @ApiPropertyOptional({
    description: 'Message text content (required if imageId is not provided)',
    maxLength: 2000,
    example: 'Hi! Do you have an opening around 3 PM today?',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  text?: string;

  @ApiPropertyOptional({
    description: 'Uploaded CHAT_IMAGE MediaAsset ID (required if text is not provided)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  imageId?: string;
}
