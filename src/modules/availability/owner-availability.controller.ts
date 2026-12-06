import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { AvailabilityService } from './availability.service';
import { CreateBranchHolidayDto } from './dto/create-branch-holiday.dto';
import { CreateStaffTimeOffDto } from './dto/create-staff-time-off.dto';
import { ListHolidaysQueryDto } from './dto/list-holidays-query.dto';
import { ListTimeOffQueryDto } from './dto/list-time-off-query.dto';

@ApiTags('Owner Availability (Holidays & Staff Time-Off)')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner')
export class OwnerAvailabilityController {
  constructor(private readonly availabilityService: AvailabilityService) {}

  @Post('branches/:branchId/holidays')
  @ApiOperation({ summary: 'Add a full-day or partial-day holiday closure for a branch' })
  @ApiResponse({ status: 201, description: 'Branch holiday created' })
  @ApiResponse({ status: 400, description: 'Invalid date or partial closure time range' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  @ApiResponse({ status: 409, description: 'Overlapping holiday already exists on this date' })
  createBranchHoliday(
    @CurrentUser() user: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: CreateBranchHolidayDto,
  ) {
    return this.availabilityService.createBranchHoliday(user.id, branchId, dto);
  }

  @Get('branches/:branchId/holidays')
  @ApiOperation({ summary: 'List scheduled holidays and partial closures for a branch' })
  @ApiResponse({ status: 200, description: 'Ordered list of branch holidays' })
  @ApiResponse({ status: 400, description: 'Invalid date filter' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  listBranchHolidays(
    @CurrentUser() user: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: ListHolidaysQueryDto,
  ) {
    return this.availabilityService.listBranchHolidays(user.id, branchId, query);
  }

  @Delete('branches/:branchId/holidays/:holidayId')
  @ApiOperation({ summary: 'Delete a branch holiday closure' })
  @ApiResponse({ status: 200, description: 'Branch holiday deleted' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Branch or holiday not found' })
  deleteBranchHoliday(
    @CurrentUser() user: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Param('holidayId', ParseUUIDPipe) holidayId: string,
  ) {
    return this.availabilityService.deleteBranchHoliday(user.id, branchId, holidayId);
  }

  @Post('staff/:staffId/time-off')
  @ApiOperation({ summary: 'Schedule leave, break, or personal time-off for a staff member' })
  @ApiResponse({ status: 201, description: 'Staff time-off scheduled' })
  @ApiResponse({ status: 400, description: 'Invalid time range or date' })
  @ApiResponse({ status: 403, description: 'Staff member does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Staff member not found' })
  @ApiResponse({
    status: 409,
    description: 'Conflicting active bookings or overlapping time-off exists',
  })
  createStaffTimeOff(
    @CurrentUser() user: AuthUser,
    @Param('staffId', ParseUUIDPipe) staffId: string,
    @Body() dto: CreateStaffTimeOffDto,
  ) {
    return this.availabilityService.createStaffTimeOff(user.id, staffId, dto);
  }

  @Get('staff/:staffId/time-off')
  @ApiOperation({ summary: 'List scheduled time-off blocks for a staff member' })
  @ApiResponse({ status: 200, description: 'Ordered list of staff time-off intervals' })
  @ApiResponse({ status: 400, description: 'Invalid date filter' })
  @ApiResponse({ status: 403, description: 'Staff member does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Staff member not found' })
  listStaffTimeOff(
    @CurrentUser() user: AuthUser,
    @Param('staffId', ParseUUIDPipe) staffId: string,
    @Query() query: ListTimeOffQueryDto,
  ) {
    return this.availabilityService.listStaffTimeOff(user.id, staffId, query);
  }

  @Delete('staff/:staffId/time-off/:timeOffId')
  @ApiOperation({ summary: 'Delete a staff member time-off block' })
  @ApiResponse({ status: 200, description: 'Staff time-off deleted' })
  @ApiResponse({ status: 403, description: 'Staff member does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Staff member or time-off entry not found' })
  deleteStaffTimeOff(
    @CurrentUser() user: AuthUser,
    @Param('staffId', ParseUUIDPipe) staffId: string,
    @Param('timeOffId', ParseUUIDPipe) timeOffId: string,
  ) {
    return this.availabilityService.deleteStaffTimeOff(user.id, staffId, timeOffId);
  }
}
