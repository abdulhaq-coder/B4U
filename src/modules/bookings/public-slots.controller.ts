import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { BookingsService } from './bookings.service';
import { GetSlotsQueryDto } from './dto/get-slots-query.dto';

@ApiTags('Bookings & Availability')
@Controller('salons')
export class PublicSlotsController {
  constructor(private readonly bookingsService: BookingsService) {}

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
