import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class RejectBookingDto {
  @ApiProperty({
    description: 'Reason for rejecting the pending booking request',
    minLength: 3,
    maxLength: 300,
    example: 'Requested stylist is unexpectedly unavailable.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}
