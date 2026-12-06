import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

export class UpdateUserSettingsDto {
  @ApiPropertyOptional({
    example: true,
    description: 'Enable or disable remote push notifications (in-app notifications remain unaffected)',
  })
  @IsOptional()
  @IsBoolean()
  pushNotificationsEnabled?: boolean;

  @ApiPropertyOptional({
    example: false,
    description: 'Enable or disable promotional and marketing emails',
  })
  @IsOptional()
  @IsBoolean()
  promotionalEmailsEnabled?: boolean;
}
