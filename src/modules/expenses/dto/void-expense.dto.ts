import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class VoidExpenseDto {
  @ApiProperty({
    description: 'Audit reason for voiding this expense',
    minLength: 3,
    maxLength: 250,
    example: 'Entered duplicate receipt by mistake',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(250)
  reason!: string;
}
