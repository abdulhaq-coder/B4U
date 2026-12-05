import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class UpdateStaffStatusDto {
  @ApiProperty({
    description: 'Set true to mark staff online/active, false to mark offline',
    example: false,
  })
  @IsBoolean()
  isOnline!: boolean;
}
