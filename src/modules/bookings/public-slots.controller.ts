import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { BookingsService } from './bookings.service';
import { GetAvailabilityCalendarQueryDto } from './dto/get-availability-calendar-query.dto';
import { GetSlotsQueryDto } from './dto/get-slots-query.dto';

@ApiTags('Bookings & Availability')
@Controller('salons')
export class PublicSlotsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Public()
  @Get(':branchId/availability-calendar')
  @ApiOperation({
    summary: 'Month-view availability calendar for an approved salon branch (single-pass, zero N+1)',
    description:
      'Returns day-by-day availability status (PAST, CLOSED, HOLIDAY, FULLY_BOOKED, AVAILABLE) and available slot counts for an entire month.',
  })
  @ApiResponse({ status: 200, description: 'Month availability calendar with per-day status and slot counts' })
  @ApiResponse({ status: 400, description: 'Invalid month, serviceIds, or dealId' })
  @ApiResponse({ status: 404, description: 'Approved salon branch or requested staff not found' })
  getAvailabilityCalendar(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: GetAvailabilityCalendarQueryDto,
  ) {
    return this.bookingsService.getAvailabilityCalendar(branchId, query);
  }

  @Public()
  @Get(':branchId/slots')
  @ApiOperation({
    summary: 'Real-time available booking slots for an approved salon branch on a specific date',
    description:
      'Calculates available start/end time slots in the branch timezone based on operating hours, active online staff, service/deal duration, and existing PENDING/CONFIRMED bookings.',
  })
  @ApiResponse({ status: 200, description: 'Available slots and branch hours for the date' })
  @ApiResponse({ status: 400, description: 'Invalid date, serviceIds, or dealId' })
  @ApiResponse({ status: 404, description: 'Approved salon branch or requested staff not found' })
  getSlots(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: GetSlotsQueryDto,
  ) {
    return this.bookingsService.getAvailableSlots(branchId, query);
  }
}
