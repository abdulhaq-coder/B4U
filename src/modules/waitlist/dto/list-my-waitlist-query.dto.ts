import { ApiPropertyOptional } from '@nestjs/swagger';
import { WaitlistStatus } from '@prisma/client';
import { IsEnum, IsOptional } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export class ListMyWaitlistQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    enum: WaitlistStatus,
    description: 'Filter waitlist entries by status',
  })
  @IsOptional()
  @IsEnum(WaitlistStatus)
  status?: WaitlistStatus;
}
