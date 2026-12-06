import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class NoShowBookingDto {
  @ApiPropertyOptional({
    description: 'Optional note or reason for marking the booking as no-show',
    example: 'Customer did not arrive after 20 minutes',
    maxLength: 300,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
