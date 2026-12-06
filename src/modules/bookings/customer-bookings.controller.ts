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
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { BookingsService } from './bookings.service';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import { ListBookingsQueryDto } from './dto/list-bookings-query.dto';

@ApiTags('Customer Bookings')
@ApiBearerAuth()
@Roles(Role.CUSTOMER)
@Controller('bookings')
export class CustomerBookingsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post()
  @ApiOperation({
    summary: 'Create a customer booking request with PostgreSQL row-locked double-booking prevention',
  })
  @ApiResponse({ status: 201, description: 'Booking created in PENDING status and salon owner notified' })
  @ApiResponse({ status: 400, description: 'Invalid date/time, past slot, outside branch hours, or invalid service/deal' })
  @ApiResponse({ status: 404, description: 'Approved salon branch or requested staff not found' })
  @ApiResponse({ status: 409, description: 'Selected time slot is already booked (SLOT_ALREADY_BOOKED)' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateBookingDto) {
    return this.bookingsService.createCustomerBooking(user.id, dto);
  }

  @Get()
  @ApiOperation({
    summary: 'List authenticated customer bookings with status counters and filters',
  })
  @ApiResponse({ status: 200, description: 'Paginated customer bookings with statusCounts' })
  list(@CurrentUser() user: AuthUser, @Query() query: ListBookingsQueryDto) {
    return this.bookingsService.listCustomerBookings(user.id, query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get detailed receipt and status for a customer booking' })
  @ApiResponse({ status: 200, description: 'Booking details returned' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated customer' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  getOne(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookingsService.getCustomerBooking(user.id, id);
  }

  @Patch(':id/cancel')
  @ApiOperation({ summary: 'Cancel a PENDING or CONFIRMED booking as the customer' })
  @ApiResponse({ status: 200, description: 'Booking cancelled and salon owner notified' })
  @ApiResponse({ status: 403, description: 'Booking does not belong to authenticated customer' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  @ApiResponse({ status: 409, description: 'Booking cannot be cancelled from its current status' })
  cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelBookingDto,
  ) {
    return this.bookingsService.customerCancelBooking(user.id, id, dto);
  }
}
