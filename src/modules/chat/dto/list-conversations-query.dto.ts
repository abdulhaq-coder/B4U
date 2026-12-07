import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export class ListConversationsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Optional branch ID filter (verified for ownership when caller is OWNER)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;
}
