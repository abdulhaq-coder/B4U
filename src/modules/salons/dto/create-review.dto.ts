import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateReviewDto {
  @ApiProperty({
    description: 'Star rating from 1 to 5',
    minimum: 1,
    maximum: 5,
    example: 5,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @ApiProperty({
    description: 'Client story / review comment (3 to 500 characters)',
    minLength: 3,
    maxLength: 500,
    example: 'Amazing bridal makeup experience! The stylist was super attentive and the studio is spotless.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  comment!: string;

  @ApiPropertyOptional({
    description: 'Optional Service ID from this salon brand that you experienced',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @ApiPropertyOptional({
    description: 'Optional Deal ID from this salon brand that you experienced',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  dealId?: string;
}
