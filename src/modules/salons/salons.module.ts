import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { ClientHomeController } from './client-home.controller';
import { ClientHomeService } from './client-home.service';
import { OwnerReviewsController } from './owner-reviews.controller';
import { ReviewsController } from './reviews.controller';
import { ReviewsService } from './reviews.service';
import { SalonsController } from './salons.controller';
import { SalonsService } from './salons.service';

@Module({
  imports: [NotificationsModule],
  controllers: [SalonsController, ClientHomeController, ReviewsController, OwnerReviewsController],
  providers: [SalonsService, ClientHomeService, ReviewsService],
  exports: [SalonsService, ClientHomeService, ReviewsService],
})
export class SalonsModule {}
