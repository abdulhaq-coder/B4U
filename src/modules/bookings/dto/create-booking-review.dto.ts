import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class CreateBookingReviewDto {
  @ApiProperty({
    description: 'Salon star rating from 1 to 5',
    minimum: 1,
    maximum: 5,
    example: 5,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @ApiPropertyOptional({
    description: 'Optional review comment for the salon (up to 1000 characters)',
    maxLength: 1000,
    example: 'Spotless salon, warm welcome, and right on time!',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;

  @ApiPropertyOptional({
    description: 'Optional stylist star rating from 1 to 5',
    minimum: 1,
    maximum: 5,
    example: 5,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  staffRating?: number;

  @ApiPropertyOptional({
    description: 'Optional review comment for the stylist (up to 1000 characters)',
    maxLength: 1000,
    example: 'Zara nailed my bridal blowout effortlessly!',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  staffComment?: string;
}
