import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class ReassignStaffDto {
  @ApiProperty({
    description: 'Target staff member UUID at the same branch',
    format: 'uuid',
  })
  @IsUUID()
  staffId!: string;

  @ApiPropertyOptional({
    description: 'Optional reason for reassigning stylist',
    example: 'Original stylist on sick leave',
    maxLength: 300,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
