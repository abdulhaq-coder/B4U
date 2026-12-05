import { Module } from '@nestjs/common';
import { ReviewsController } from './reviews.controller';
import { ReviewsService } from './reviews.service';
import { SalonsController } from './salons.controller';
import { SalonsService } from './salons.service';

@Module({
  controllers: [SalonsController, ReviewsController],
  providers: [SalonsService, ReviewsService],
  exports: [SalonsService, ReviewsService],
})
export class SalonsModule {}
