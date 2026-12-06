import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { BookingsService } from './bookings.service';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { CompleteBookingDto } from './dto/complete-booking.dto';
import { CreateWalkInBookingDto } from './dto/create-walkin-booking.dto';
import { DashboardQueryDto } from './dto/dashboard-query.dto';
import { ListBookingsQueryDto } from './dto/list-bookings-query.dto';
import { NoShowBookingDto } from './dto/no-show-booking.dto';
import { ReassignStaffDto } from './dto/reassign-staff.dto';
import { RejectBookingDto } from './dto/reject-booking.dto';
import { RescheduleBookingDto } from './dto/reschedule-booking.dto';
import { RevenueQueryDto } from './dto/revenue-query.dto';
import { ScheduleQueryDto } from './dto/schedule-query.dto';
import { UpdateBookingPaymentDto } from './dto/update-booking-payment.dto';

@ApiTags('Owner Bookings, Schedule & Dashboard')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner')
export class OwnerBookingsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Post('bookings/walk-in')
  @ApiOperation({
    summary: 'Create a front-desk walk-in booking (auto-CONFIRMED or immediately COMPLETED & PAID)',
  })
  @ApiResponse({ status: 201, description: 'Walk-in booking created with commission snapshot' })
  @ApiResponse({ status: 400, description: 'Invalid date/time, outside branch hours, or invalid service/deal' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Branch or staff not found' })
  @ApiResponse({ status: 409, description: 'Selected time slot overlaps an active booking' })
  createWalkIn(@CurrentUser() user: AuthUser, @Body() dto: CreateWalkInBookingDto) {
    return this.bookingsService.createWalkInBooking(user.id, dto);
  }

  @Get('bookings')
  @ApiOperation({
    summary: 'Manage salon bookings with status counters, search, branch/staff/source/date filters',
  })
  @ApiResponse({ status: 200, description: 'Paginated owner bookings with statusCounts' })
  @ApiResponse({ status: 403, description: 'Filtered branchId does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Filtered branchId not found' })
  listBookings(@CurrentUser() user: AuthUser, @Query() query: ListBookingsQueryDto) {
    return this.bookingsService.listOwnerBookings(user.id, query);
  }

  @Get('bookings/:id')
  @ApiOperation({ summary: 'Get complete booking details including items, payment, and commission snapshot' })
  @ApiResponse({ status: 200, description: 'Booking details returned' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  getBooking(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookingsService.getOwnerBooking(user.id, id);
  }

  @Patch('bookings/:id/accept')
  @ApiOperation({ summary: 'Accept a PENDING booking request (PENDING -> CONFIRMED) and notify customer' })
  @ApiResponse({ status: 200, description: 'Booking confirmed' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  @ApiResponse({ status: 409, description: 'Invalid booking status transition' })
  acceptBooking(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookingsService.acceptBooking(user.id, id);
  }

  @Patch('bookings/:id/reject')
  @ApiOperation({ summary: 'Reject a PENDING booking request with a reason and notify customer' })
  @ApiResponse({ status: 200, description: 'Booking rejected and cancelled' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  @ApiResponse({ status: 409, description: 'Invalid booking status transition' })
  rejectBooking(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectBookingDto,
  ) {
    return this.bookingsService.rejectBooking(user.id, id, dto);
  }

  @Patch('bookings/:id/complete')
  @ApiOperation({ summary: 'Complete a CONFIRMED booking, record payment, and notify customer' })
  @ApiResponse({ status: 200, description: 'Booking marked COMPLETED' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  @ApiResponse({ status: 409, description: 'Invalid booking status transition' })
  completeBooking(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteBookingDto,
  ) {
    return this.bookingsService.completeBooking(user.id, id, dto);
  }

  @Patch('bookings/:id/cancel')
  @ApiOperation({ summary: 'Cancel a CONFIRMED booking as the salon owner and notify customer' })
  @ApiResponse({ status: 200, description: 'Booking cancelled' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  @ApiResponse({ status: 409, description: 'Invalid booking status transition' })
  cancelBooking(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelBookingDto,
  ) {
    return this.bookingsService.ownerCancelBooking(user.id, id, dto);
  }

  @Patch('bookings/:id/reschedule')
  @ApiOperation({
    summary:
      'Reschedule a PENDING or CONFIRMED booking to a new date/time (and optionally new staff) with full holiday, time-off, and overlap checks',
  })
  @ApiResponse({ status: 200, description: 'Booking rescheduled and customer notified' })
  @ApiResponse({ status: 400, description: 'Invalid date/time, past slot, or outside branch hours' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Booking or target staff not found' })
  @ApiResponse({
    status: 409,
    description: 'Invalid booking status, holiday closure, staff time-off, or slot overlap',
  })
  rescheduleBooking(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RescheduleBookingDto,
  ) {
    return this.bookingsService.rescheduleBooking(user.id, id, dto);
  }

  @Patch('bookings/:id/reassign-staff')
  @ApiOperation({
    summary:
      'Reassign a PENDING or CONFIRMED booking to another staff member at the same branch and recalculate commission snapshot',
  })
  @ApiResponse({ status: 200, description: 'Booking staff reassigned and customer notified' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Booking or target staff not found' })
  @ApiResponse({
    status: 409,
    description: 'Invalid booking status, staff on time-off, or staff already booked',
  })
  reassignStaff(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReassignStaffDto,
  ) {
    return this.bookingsService.reassignBookingStaff(user.id, id, dto);
  }

  @Patch('bookings/:id/no-show')
  @ApiOperation({
    summary: 'Mark a CONFIRMED booking as NO_SHOW, increment client noShowCount, and notify customer',
  })
  @ApiResponse({ status: 200, description: 'Booking marked as NO_SHOW' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  @ApiResponse({ status: 409, description: 'Invalid booking status transition' })
  markNoShow(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: NoShowBookingDto,
  ) {
    return this.bookingsService.markBookingNoShow(user.id, id, dto);
  }

  @Patch('bookings/:id/payment')
  @ApiOperation({
    summary: 'Update payment status (PAID or REFUNDED) and optional method on a COMPLETED booking',
  })
  @ApiResponse({ status: 200, description: 'Booking payment status updated' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  @ApiResponse({
    status: 409,
    description: 'Booking is not COMPLETED or is already in the requested paymentStatus',
  })
  updatePayment(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBookingPaymentDto,
  ) {
    return this.bookingsService.updateBookingPayment(user.id, id, dto);
  }

  @Get('schedule')
  @ApiOperation({
    summary: 'Daily appointment schedule for any date (Yesterday/Today/Tomorrow/custom) with morning/afternoon/evening filter',
  })
  @ApiResponse({ status: 200, description: 'Chronological daily schedule and summary counters' })
  @ApiResponse({ status: 400, description: 'Invalid date parameter' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  getSchedule(@CurrentUser() user: AuthUser, @Query() query: ScheduleQueryDto) {
    return this.bookingsService.getOwnerSchedule(user.id, query);
  }

  @Get('dashboard')
  @ApiOperation({
    summary: 'Owner Home Dashboard KPIs (unified today revenue, booking counts, pending requests, unread notifications, schedule preview)',
  })
  @ApiResponse({ status: 200, description: 'Owner dashboard payload returned' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  getDashboard(@CurrentUser() user: AuthUser, @Query() query: DashboardQueryDto) {
    return this.bookingsService.getOwnerDashboard(user.id, query);
  }

  @Get('revenue')
  @ApiOperation({
    summary: 'Unified owner revenue analytics merging COMPLETED bookings and COMPLETED walk-in work logs',
  })
  @ApiResponse({ status: 200, description: 'Unified revenue and payment method breakdown' })
  @ApiResponse({ status: 400, description: 'Invalid custom date or date range' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Brand or branch not found' })
  getRevenue(@CurrentUser() user: AuthUser, @Query() query: RevenueQueryDto) {
    return this.bookingsService.getOwnerRevenue(user.id, query);
  }
}
