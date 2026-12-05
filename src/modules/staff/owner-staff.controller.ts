import {
  Body,
  Controller,
  Delete,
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
import { CreateStaffDto } from './dto/create-staff.dto';
import { CreateWorkLogDto } from './dto/create-work-log.dto';
import { DailySummaryQueryDto } from './dto/daily-summary-query.dto';
import { ListStaffQueryDto } from './dto/list-staff-query.dto';
import { StaffEarningsQueryDto } from './dto/staff-earnings-query.dto';
import { UpdateStaffStatusDto } from './dto/update-staff-status.dto';
import { UpdateStaffDto } from './dto/update-staff.dto';
import { VoidWorkLogDto } from './dto/void-work-log.dto';
import { StaffService } from './staff.service';

@ApiTags('Owner Staff & Earnings Management')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner')
export class OwnerStaffController {
  constructor(private readonly staffService: StaffService) {}

  @Post('staff')
  @ApiOperation({
    summary: 'Add a staff member with compensation model (SALARY, COMMISSION, HYBRID) and assigned services',
  })
  @ApiResponse({ status: 201, description: 'Staff member created successfully' })
  @ApiResponse({ status: 400, description: 'Invalid earning configuration, duplicate/invalid services, or invalid avatar' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateStaffDto) {
    return this.staffService.createStaff(user.id, dto);
  }

  @Get('staff')
  @ApiOperation({
    summary: 'List owner staff members with online/offline summary counters and filters',
  })
  @ApiResponse({ status: 200, description: 'Paginated staff list with team status summary' })
  @ApiResponse({ status: 403, description: 'Filtered branchId does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Filtered branchId not found' })
  list(@CurrentUser() user: AuthUser, @Query() query: ListStaffQueryDto) {
    return this.staffService.listStaff(user.id, query);
  }

  @Get('staff/:id')
  @ApiOperation({ summary: 'Get detailed profile, compensation, and assigned services for a staff member' })
  @ApiResponse({ status: 200, description: 'Staff profile returned' })
  @ApiResponse({ status: 403, description: 'Not the owner of this staff member' })
  @ApiResponse({ status: 404, description: 'Staff member not found' })
  getOne(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.staffService.getStaff(user.id, id);
  }

  @Patch('staff/:id')
  @ApiOperation({
    summary: 'Update staff profile, compensation model, assigned services, or apply commission to all services',
  })
  @ApiResponse({ status: 200, description: 'Staff member updated successfully' })
  @ApiResponse({ status: 400, description: 'Invalid earning configuration, services, or avatar' })
  @ApiResponse({ status: 403, description: 'Not the owner of this staff member or target branch' })
  @ApiResponse({ status: 404, description: 'Staff member or target branch not found' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStaffDto,
  ) {
    return this.staffService.updateStaff(user.id, id, dto);
  }

  @Patch('staff/:id/status')
  @ApiOperation({ summary: '1-tap toggle for staff online/offline availability' })
  @ApiResponse({ status: 200, description: 'Staff online status updated' })
  @ApiResponse({ status: 403, description: 'Not the owner of this staff member' })
  @ApiResponse({ status: 404, description: 'Staff member not found' })
  updateStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStaffStatusDto,
  ) {
    return this.staffService.updateStatus(user.id, id, dto);
  }

  @Delete('staff/:id')
  @ApiOperation({
    summary: 'Safely delete a staff member (archives via soft-delete if work log history exists, hard-deletes otherwise)',
  })
  @ApiResponse({ status: 200, description: 'Staff member deleted or archived safely' })
  @ApiResponse({ status: 403, description: 'Not the owner of this staff member' })
  @ApiResponse({ status: 404, description: 'Staff member not found' })
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.staffService.deleteStaff(user.id, id);
  }

  @Get('staff/:id/earnings')
  @ApiOperation({
    summary: 'Get timezone-aware staff earnings summary and paginated work log history',
  })
  @ApiResponse({ status: 200, description: 'Earnings breakdown and paginated work log records' })
  @ApiResponse({ status: 400, description: 'Invalid custom date or date range' })
  @ApiResponse({ status: 403, description: 'Not the owner of this staff member' })
  @ApiResponse({ status: 404, description: 'Staff member not found' })
  getEarnings(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: StaffEarningsQueryDto,
  ) {
    return this.staffService.getStaffEarnings(user.id, id, query);
  }

  @Post('staff/:id/work-logs')
  @ApiOperation({
    summary: 'Record a completed walk-in work log with immutable commission snapshot',
  })
  @ApiResponse({ status: 201, description: 'Walk-in work log created with commission snapshot' })
  @ApiResponse({ status: 400, description: 'Invalid service/deal, missing amount, or invalid commission override' })
  @ApiResponse({ status: 403, description: 'Not the owner of this staff member' })
  @ApiResponse({ status: 404, description: 'Staff member not found' })
  createWorkLog(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateWorkLogDto,
  ) {
    return this.staffService.createWorkLog(user.id, id, dto);
  }

  @Patch('work-logs/:logId/void')
  @ApiOperation({ summary: 'Void a previously recorded work log with an audit reason' })
  @ApiResponse({ status: 200, description: 'Work log voided successfully' })
  @ApiResponse({ status: 400, description: 'Work log is already voided or invalid reason' })
  @ApiResponse({ status: 403, description: 'Not the owner of this work log' })
  @ApiResponse({ status: 404, description: 'Work log not found' })
  voidWorkLog(
    @CurrentUser() user: AuthUser,
    @Param('logId', ParseUUIDPipe) logId: string,
    @Body() dto: VoidWorkLogDto,
  ) {
    return this.staffService.voidWorkLog(user.id, logId, dto);
  }

  @Get('branches/:branchId/daily-summary')
  @ApiOperation({
    summary: 'Timezone-aware Shop Close Daily Summary (payment method totals, commission payable, net owner revenue, per-staff breakdown)',
  })
  @ApiResponse({ status: 200, description: 'Branch daily summary and per-staff breakdown returned' })
  @ApiResponse({ status: 400, description: 'Invalid date parameter' })
  @ApiResponse({ status: 403, description: 'Not the owner of this branch' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  getBranchDailySummary(
    @CurrentUser() user: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: DailySummaryQueryDto,
  ) {
    return this.staffService.getBranchDailySummary(user.id, branchId, query);
  }
}
