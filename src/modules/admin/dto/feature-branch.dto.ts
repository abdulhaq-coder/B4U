import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class FeatureBranchDto {
  @ApiProperty({
    example: true,
    description: 'True marks this salon branch as Featured in discovery feeds; false removes featured status',
  })
  @IsBoolean()
  isFeatured!: boolean;
}
