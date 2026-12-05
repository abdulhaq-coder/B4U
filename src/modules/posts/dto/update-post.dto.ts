import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { PostMediaInputDto } from './create-post.dto';

export class UpdatePostDto {
  @ApiPropertyOptional({
    description: 'Updated post caption',
    minLength: 1,
    maxLength: 500,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  caption?: string;

  @ApiPropertyOptional({
    description: 'Updated active top-level ServiceCategory ID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({
    description: 'Updated active subcategory ID (or null to clear)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdatePostDto) => o.subcategoryId !== null && o.subcategoryId !== undefined)
  @IsUUID()
  subcategoryId?: string | null;

  @ApiPropertyOptional({
    description: 'Updated linked Service ID belonging to the same brand (or null to clear)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdatePostDto) => o.serviceId !== null && o.serviceId !== undefined)
  @IsUUID()
  serviceId?: string | null;

  @ApiPropertyOptional({
    description: 'Updated linked Deal ID belonging to the same brand (or null to clear)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdatePostDto) => o.dealId !== null && o.dealId !== undefined)
  @IsUUID()
  dealId?: string | null;

  @ApiPropertyOptional({
    description: 'Replacement ordered media items (1 to 5 items)',
    type: [PostMediaInputDto],
    minItems: 1,
    maxItems: 5,
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => PostMediaInputDto)
  media?: PostMediaInputDto[];

  @ApiPropertyOptional({
    description: 'Updated Staff ID (or null to clear)',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdatePostDto) => o.staffId !== null && o.staffId !== undefined)
  @IsUUID()
  staffId?: string | null;

  @ApiPropertyOptional({
    description: 'Updated tagged stylist name (or null to clear)',
    maxLength: 80,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || null : value))
  @ValidateIf((o: UpdatePostDto) => o.taggedStylistName !== null && o.taggedStylistName !== undefined)
  @IsString()
  @MaxLength(80)
  taggedStylistName?: string | null;

  @ApiPropertyOptional({
    description: 'Updated tagged stylist role (or null to clear)',
    maxLength: 80,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || null : value))
  @ValidateIf((o: UpdatePostDto) => o.taggedStylistRole !== null && o.taggedStylistRole !== undefined)
  @IsString()
  @MaxLength(80)
  taggedStylistRole?: string | null;
}
