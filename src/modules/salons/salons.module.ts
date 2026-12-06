import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { OwnerReviewsController } from './owner-reviews.controller';
import { ReviewsController } from './reviews.controller';
import { ReviewsService } from './reviews.service';
import { SalonsController } from './salons.controller';
import { SalonsService } from './salons.service';

@Module({
  imports: [NotificationsModule],
  controllers: [SalonsController, ReviewsController, OwnerReviewsController],
  providers: [SalonsService, ReviewsService],
  exports: [SalonsService, ReviewsService],
})
export class SalonsModule {}
