import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { OwnerStaffController } from './owner-staff.controller';
import { PublicStaffController } from './public-staff.controller';
import { StaffService } from './staff.service';

@Module({
  imports: [MediaModule],
  controllers: [OwnerStaffController, PublicStaffController],
  providers: [StaffService],
  exports: [StaffService],
})
export class StaffModule {}
