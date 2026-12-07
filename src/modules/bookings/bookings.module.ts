import { Module } from '@nestjs/common';
import { ClientsModule } from '../clients/clients.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PromosModule } from '../promos/promos.module';
import { WaitlistModule } from '../waitlist/waitlist.module';
import { BookingRemindersService } from './booking-reminders.service';
import { BookingsService } from './bookings.service';
import { CustomerBookingsController } from './customer-bookings.controller';
import { OwnerBookingsController } from './owner-bookings.controller';
import { PublicSlotsController } from './public-slots.controller';

@Module({
  imports: [NotificationsModule, ClientsModule, PromosModule, WaitlistModule],
  controllers: [
    PublicSlotsController,
    CustomerBookingsController,
    OwnerBookingsController,
  ],
  providers: [BookingsService, BookingRemindersService],
  exports: [BookingsService, BookingRemindersService],
})
export class BookingsModule {}
