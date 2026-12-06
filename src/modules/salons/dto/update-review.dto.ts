import { ApiPropertyOptional } from '@nestjs/swagger';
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
  ValidateIf,
} from 'class-validator';

export class UpdateReviewDto {
  @ApiPropertyOptional({
    description: 'Updated star rating from 1 to 5',
    minimum: 1,
    maximum: 5,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;

  @ApiPropertyOptional({
    description: 'Updated review comment (3 to 500 characters)',
    minLength: 3,
    maxLength: 500,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  comment?: string;

  @ApiPropertyOptional({
    description: 'Updated Service ID from this salon brand (or null to clear)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdateReviewDto) => o.serviceId !== null && o.serviceId !== undefined)
  @IsUUID()
  serviceId?: string | null;

  @ApiPropertyOptional({
    description: 'Updated Deal ID from this salon brand (or null to clear)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdateReviewDto) => o.dealId !== null && o.dealId !== undefined)
  @IsUUID()
  dealId?: string | null;
}
