import { Module } from '@nestjs/common';
import { AvailabilityService } from './availability.service';
import { OwnerAvailabilityController } from './owner-availability.controller';

@Module({
  controllers: [OwnerAvailabilityController],
  providers: [AvailabilityService],
  exports: [AvailabilityService],
})
export class AvailabilityModule {}
