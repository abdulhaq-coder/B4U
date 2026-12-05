import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class VoidWorkLogDto {
  @ApiProperty({
    description: 'Reason for voiding this work log entry',
    minLength: 3,
    maxLength: 300,
    example: 'Duplicate walk-in entry recorded by mistake',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}
