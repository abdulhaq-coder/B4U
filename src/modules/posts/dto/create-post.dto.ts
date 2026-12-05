import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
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
  ValidateNested,
} from 'class-validator';

export class PostMediaInputDto {
  @ApiProperty({
    description: 'Confirmed MediaAsset ID (POST_IMAGE or POST_VIDEO)',
    format: 'uuid',
  })
  @IsUUID()
  mediaId!: string;

  @ApiPropertyOptional({
    description: 'Optional VIDEO_THUMBNAIL MediaAsset ID (only valid when mediaId is a POST_VIDEO)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  thumbnailId?: string;
}

export class CreatePostDto {
  @ApiProperty({ description: 'Salon branch ID owned by the authenticated owner', format: 'uuid' })
  @IsUUID()
  branchId!: string;

  @ApiProperty({
    description: 'Post caption describing the work, transformation, or look',
    minLength: 1,
    maxLength: 500,
    example: 'Signature soft glam Walima bridal look with classic jura styling.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  caption!: string;

  @ApiProperty({ description: 'Active top-level ServiceCategory ID', format: 'uuid' })
  @IsUUID()
  categoryId!: string;

  @ApiPropertyOptional({
    description: 'Optional active subcategory ID belonging to categoryId',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  subcategoryId?: string;

  @ApiPropertyOptional({
    description: 'Optional Service ID belonging to the same salon brand',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @ApiPropertyOptional({
    description: 'Optional Deal ID belonging to the same salon brand',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  dealId?: string;

  @ApiProperty({
    description: '1 to 5 ordered media items (images and/or confirmed videos)',
    type: [PostMediaInputDto],
    minItems: 1,
    maxItems: 5,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => PostMediaInputDto)
  media!: PostMediaInputDto[];

  @ApiPropertyOptional({
    description: 'Optional staff member UUID (auto-fills taggedStylistName & taggedStylistRole)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'Optional tagged stylist display name',
    maxLength: 80,
    example: 'Ayesha Khan',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  taggedStylistName?: string;

  @ApiPropertyOptional({
    description: 'Optional tagged stylist role/title',
    maxLength: 80,
    example: 'Senior Bridal Makeup Artist',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  taggedStylistRole?: string;
}
