import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, Max, Min, ValidateIf } from 'class-validator';

export class UpdateBranchServiceDto {
  @ApiPropertyOptional({
    description: 'Branch-specific price override (null to revert to brand base price)',
    minimum: 1,
    maximum: 9999999,
    nullable: true,
  })
  @ValidateIf((o: UpdateBranchServiceDto) => o.priceOverride !== null && o.priceOverride !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(9999999)
  priceOverride?: number | null;

  @ApiPropertyOptional({
    description: 'Branch-specific discount percentage override (0..99, or null to revert)',
    minimum: 0,
    maximum: 99,
    nullable: true,
  })
  @ValidateIf(
    (o: UpdateBranchServiceDto) =>
      o.discountPercentOverride !== null && o.discountPercentOverride !== undefined,
  )
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(99)
  discountPercentOverride?: number | null;

  @ApiPropertyOptional({
    description: 'Branch-specific duration override in minutes (5..480, or null to revert)',
    minimum: 5,
    maximum: 480,
    nullable: true,
  })
  @ValidateIf(
    (o: UpdateBranchServiceDto) =>
      o.durationMinOverride !== null && o.durationMinOverride !== undefined,
  )
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(480)
  durationMinOverride?: number | null;

  @ApiPropertyOptional({
    description: 'Whether this service is available at this branch',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  isAvailable?: boolean;
}
