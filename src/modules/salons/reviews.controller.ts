import {
  Body,
  Controller,
  Delete,
  Param,
  ParseUUIDPipe,
  Patch,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { UpdateReviewDto } from './dto/update-review.dto';
import { ReviewsService } from './reviews.service';

@ApiTags('Client Stories (Reviews)')
@ApiBearerAuth()
@Controller('reviews')
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Roles(Role.CUSTOMER)
  @Patch(':id')
  @ApiOperation({ summary: 'Update your own review and recompute branch rating average' })
  @ApiResponse({ status: 200, description: 'Review updated successfully' })
  @ApiResponse({ status: 400, description: 'Invalid rating, comment, serviceId, or dealId' })
  @ApiResponse({ status: 403, description: 'Cannot edit another customer review' })
  @ApiResponse({ status: 404, description: 'Review not found' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdateReviewDto,
  ) {
    return this.reviews.updateReview(id, user.id, dto);
  }

  @Roles(Role.CUSTOMER, Role.ADMIN)
  @Delete(':id')
  @ApiOperation({ summary: 'Delete own review (Customer) or remove abusive review (Admin)' })
  @ApiResponse({ status: 200, description: 'Review deleted and branch rating summary updated' })
  @ApiResponse({ status: 403, description: 'Cannot delete another user review' })
  @ApiResponse({ status: 404, description: 'Review not found' })
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.reviews.deleteReview(id, user);
  }
}
