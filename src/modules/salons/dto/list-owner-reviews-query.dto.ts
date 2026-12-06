import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export type ReviewReplyFilter = 'all' | 'replied' | 'unreplied';

export class ListOwnerReviewsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Filter reviews by specific branch UUID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Filter by star rating (1 to 5)',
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
    description: 'Filter by owner reply status',
    enum: ['all', 'replied', 'unreplied'],
    default: 'all',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsOptional()
  @IsIn(['all', 'replied', 'unreplied'])
  replied: ReviewReplyFilter = 'all';
}
