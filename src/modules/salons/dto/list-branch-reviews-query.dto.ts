import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export const REVIEWS_SORT = ['newest', 'highest', 'lowest'] as const;
export type ReviewsSort = (typeof REVIEWS_SORT)[number];

export class ListBranchReviewsQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: 'Filter reviews linked to a specific Service ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @ApiPropertyOptional({ description: 'Filter reviews linked to a specific Deal ID', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  dealId?: string;

  @ApiPropertyOptional({ description: 'Filter by exact star rating (1 to 5)', minimum: 1, maximum: 5 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;

  @ApiPropertyOptional({
    enum: REVIEWS_SORT,
    default: 'newest',
    description: 'Sort order: newest, highest, or lowest rating',
  })
  @IsOptional()
  @IsIn(REVIEWS_SORT)
  sort: ReviewsSort = 'newest';
}
