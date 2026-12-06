import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { ListOwnerReviewsQueryDto } from './dto/list-owner-reviews-query.dto';
import { ReplyReviewDto } from './dto/reply-review.dto';
import { ReviewsService } from './reviews.service';

@ApiTags('Owner Reviews')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner/reviews')
export class OwnerReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Get()
  @ApiOperation({
    summary: 'List all customer reviews across owned branches with unreplied count & rating summary',
  })
  @ApiResponse({ status: 200, description: 'Paginated owner reviews with summary' })
  @ApiResponse({ status: 403, description: 'Filtered branchId does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Filtered branchId not found' })
  listOwnerReviews(@CurrentUser() user: AuthUser, @Query() query: ListOwnerReviewsQueryDto) {
    return this.reviews.listOwnerReviews(user.id, query);
  }

  @Patch(':reviewId/reply')
  @ApiOperation({
    summary: 'Post or update an owner reply on a customer review and notify the customer',
  })
  @ApiResponse({ status: 200, description: 'Owner reply saved on review' })
  @ApiResponse({ status: 400, description: 'Invalid reply payload' })
  @ApiResponse({ status: 403, description: 'Review does not belong to authenticated owner brand' })
  @ApiResponse({ status: 404, description: 'Review not found' })
  replyToReview(
    @CurrentUser() user: AuthUser,
    @Param('reviewId', ParseUUIDPipe) reviewId: string,
    @Body() dto: ReplyReviewDto,
  ) {
    return this.reviews.replyToReview(user.id, reviewId, dto);
  }

  @Delete(':reviewId/reply')
  @ApiOperation({ summary: 'Remove the owner reply from a customer review' })
  @ApiResponse({ status: 200, description: 'Owner reply removed from review' })
  @ApiResponse({ status: 403, description: 'Review does not belong to authenticated owner brand' })
  @ApiResponse({ status: 404, description: 'Review not found' })
  deleteReviewReply(
    @CurrentUser() user: AuthUser,
    @Param('reviewId', ParseUUIDPipe) reviewId: string,
  ) {
    return this.reviews.deleteReviewReply(user.id, reviewId);
  }
}
