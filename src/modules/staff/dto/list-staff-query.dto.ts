import { ApiPropertyOptional } from '@nestjs/swagger';
import { EarningType } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export type StaffStatusFilter = 'all' | 'online' | 'offline';

export class ListStaffQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Filter staff members by a specific branch owned by the authenticated owner',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Filter by online availability status',
    enum: ['all', 'online', 'offline'],
    default: 'all',
  })
  @IsOptional()
  @IsIn(['all', 'online', 'offline'])
  status: StaffStatusFilter = 'all';

  @ApiPropertyOptional({
    description: 'Filter by compensation model',
    enum: EarningType,
  })
  @IsOptional()
  @IsEnum(EarningType)
  earningType?: EarningType;

  @ApiPropertyOptional({
    description: 'Search by staff name, title, or phone',
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;
}
