import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { AnalyticsService } from './analytics.service';
import { AnalyticsQueryDto } from './dto/analytics-query.dto';
import { PayrollQueryDto } from './dto/payroll-query.dto';

@ApiTags('Owner Business Analytics & Payroll')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner')
export class OwnerAnalyticsController {
  constructor(private readonly analyticsService: AnalyticsService) {}

  @Get('analytics')
  @ApiOperation({
    summary:
      'Unified salon business analytics (revenue, discounts, expenses, net profit, top services, peak hours, weekday breakdown, client retention, staff leaderboard)',
  })
  @ApiResponse({ status: 200, description: 'Owner business analytics payload returned' })
  @ApiResponse({ status: 400, description: 'Invalid period or custom date range' })
  @ApiResponse({ status: 403, description: 'Filtered branchId does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Brand or branch not found' })
  getAnalytics(@CurrentUser() user: AuthUser, @Query() query: AnalyticsQueryDto) {
    return this.analyticsService.getOwnerAnalytics(user.id, query);
  }

  @Get('payroll')
  @ApiOperation({
    summary:
      'Monthly or custom-range staff payroll combining base salary + booking & manual work log commissions (JSON or CSV download)',
  })
  @ApiResponse({ status: 200, description: 'Payroll report returned as JSON or text/csv download' })
  @ApiResponse({ status: 400, description: 'Invalid month or date range' })
  @ApiResponse({ status: 403, description: 'Filtered branchId does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Brand or branch not found' })
  async getPayroll(
    @CurrentUser() user: AuthUser,
    @Query() query: PayrollQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const payroll = await this.analyticsService.getOwnerPayroll(user.id, query);

    if (query.format === 'csv') {
      const csv = this.analyticsService.buildPayrollCsv(payroll);
      const safeFilename = payroll.periodLabel.replace(/[^a-zA-Z0-9_-]/g, '');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="payroll-${safeFilename}.csv"`);
      return csv;
    }

    return payroll;
  }
}
