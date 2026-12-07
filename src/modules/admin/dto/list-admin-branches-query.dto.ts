import { ApiPropertyOptional } from '@nestjs/swagger';
import { BranchStatus, SalonType } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsBoolean, IsEnum, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { transformSalonTypeFilter } from '../../../common/utils/salon-audience.util';
import { parseQueryBoolean } from '../../catalog/catalog.util';

export class ListAdminBranchesQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: BranchStatus, description: 'Filter by branch lifecycle status' })
  @IsOptional()
  @IsEnum(BranchStatus)
  status?: BranchStatus;

  @ApiPropertyOptional({ description: 'Filter by city ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  cityId?: string;

  @ApiPropertyOptional({
    enum: SalonType,
    description: 'Filter by salon type (LADIES, GENTS, UNISEX)',
  })
  @Transform(transformSalonTypeFilter)
  @IsOptional()
  @IsEnum(SalonType)
  type?: SalonType;

  @ApiPropertyOptional({
    description: 'Filter by salon audience (men, women, both, ladies, gents, unisex — case-insensitive)',
    example: 'women',
  })
  @Transform(transformSalonTypeFilter)
  @IsOptional()
  @IsEnum(SalonType)
  gender?: SalonType;

  @ApiPropertyOptional({ type: Boolean, description: 'Filter by featured flag' })
  @IsOptional()
  @Transform(parseQueryBoolean)
  @IsBoolean()
  isFeatured?: boolean;

  @ApiPropertyOptional({
    description: 'Search by brand name, branch name, address, city, or owner name/email',
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;
}
