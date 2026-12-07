import { ApiPropertyOptional } from '@nestjs/swagger';
import { WaitlistStatus } from '@prisma/client';
import { IsEnum, IsOptional, IsString, IsUUID, Matches } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export class ListOwnerWaitlistQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Filter by specific owned branch ID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Filter by waitlist date (YYYY-MM-DD)',
    example: '2026-12-15',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'date must be in YYYY-MM-DD format',
  })
  date?: string;

  @ApiPropertyOptional({
    enum: WaitlistStatus,
    description: 'Filter waitlist entries by status',
  })
  @IsOptional()
  @IsEnum(WaitlistStatus)
  status?: WaitlistStatus;
}
