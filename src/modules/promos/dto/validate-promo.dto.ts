import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsNumber, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export class ValidatePromoDto {
  @ApiProperty({
    description: 'Promo code to validate (case-insensitive)',
    example: 'EID2026',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(32)
  code!: string;

  @ApiProperty({
    description: 'Pre-discount order subtotal amount',
    minimum: 0,
    example: 3500,
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999)
  orderAmount!: number;
}
