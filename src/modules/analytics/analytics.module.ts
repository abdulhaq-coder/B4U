import { Module } from '@nestjs/common';
import { AnalyticsService } from './analytics.service';
import { OwnerAnalyticsController } from './owner-analytics.controller';

@Module({
  controllers: [OwnerAnalyticsController],
  providers: [AnalyticsService],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
