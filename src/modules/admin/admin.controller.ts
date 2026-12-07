import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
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
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { AdminService } from './admin.service';
import { CreateCityDto } from './dto/create-city.dto';
import { FeatureBranchDto } from './dto/feature-branch.dto';
import { ListAdminBranchesQueryDto } from './dto/list-admin-branches-query.dto';
import { ListAdminUsersQueryDto } from './dto/list-admin-users-query.dto';
import { ListAuditLogsQueryDto } from './dto/list-audit-logs-query.dto';
import { ReactivateBranchDto } from './dto/reactivate-branch.dto';
import { RejectBranchDto } from './dto/reject-branch.dto';
import { SuspendBranchDto } from './dto/suspend-branch.dto';
import { SuspendUserDto } from './dto/suspend-user.dto';
import { TrustBrandDto } from './dto/trust-brand.dto';
import { UpdateCityDto } from './dto/update-city.dto';

@ApiTags('Admin Platform Panel')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin')
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('dashboard')
  @ApiOperation({ summary: 'Get platform-wide KPIs for the Admin Dashboard' })
  @ApiResponse({ status: 200, description: 'Aggregated platform metrics' })
  getDashboard() {
    return this.adminService.getDashboard();
  }

  @Get('branches')
  @ApiOperation({ summary: 'List all salon branches across the platform with admin filters' })
  @ApiResponse({ status: 200, description: 'Paginated branches list' })
  listBranches(@Query() query: ListAdminBranchesQueryDto) {
    return this.adminService.listBranches(query);
  }

  @Get('branches/pending')
  @ApiOperation({ summary: 'List all branches awaiting admin review and verification' })
  listPending(@Query() pagination: PaginationQueryDto) {
    return this.adminService.listPendingBranches(pagination.page, pagination.limit);
  }

  @Post('branches/:branchId/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve a submitted branch (and verify Brand if first approval)' })
  @ApiResponse({ status: 200, description: 'Branch approved' })
  approveBranch(
    @CurrentUser() admin: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
  ) {
    return this.adminService.approveBranch(branchId, admin.id);
  }

  @Post('branches/:branchId/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject a submitted branch with actionable feedback' })
  @ApiResponse({ status: 200, description: 'Branch rejected with feedback' })
  rejectBranch(
    @CurrentUser() admin: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: RejectBranchDto,
  ) {
    return this.adminService.rejectBranch(branchId, admin.id, dto.reason);
  }

  @Patch('branches/:branchId/suspend')
  @ApiOperation({ summary: 'Suspend an approved salon branch and notify its owner' })
  @ApiResponse({ status: 200, description: 'Branch suspended' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  @ApiResponse({ status: 409, description: 'Branch already suspended or not approved' })
  suspendBranch(
    @CurrentUser() admin: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: SuspendBranchDto,
  ) {
    return this.adminService.suspendBranch(branchId, admin.id, dto.reason);
  }

  @Patch('branches/:branchId/reactivate')
  @ApiOperation({ summary: 'Reactivate a suspended salon branch and notify its owner' })
  @ApiResponse({ status: 200, description: 'Branch reactivated' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  @ApiResponse({ status: 409, description: 'Branch is not suspended' })
  reactivateBranch(
    @CurrentUser() admin: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: ReactivateBranchDto,
  ) {
    return this.adminService.reactivateBranch(branchId, admin.id, dto.reason);
  }

  @Patch('branches/:branchId/featured')
  @ApiOperation({ summary: 'Mark or unmark a salon branch as Featured in discovery feeds' })
  @ApiResponse({ status: 200, description: 'Branch featured status updated' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  setBranchFeatured(
    @CurrentUser() admin: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: FeatureBranchDto,
  ) {
    return this.adminService.setBranchFeatured(branchId, dto.isFeatured, admin.id);
  }

  @Patch('brands/:brandId/trust')
  @ApiOperation({ summary: 'Mark brand as trusted (auto-approves future branches) & set branch limit' })
  setBrandTrust(
    @CurrentUser() admin: AuthUser,
    @Param('brandId', ParseUUIDPipe) brandId: string,
    @Body() dto: TrustBrandDto,
  ) {
    return this.adminService.setBrandTrust(brandId, dto.isTrusted, dto.branchLimit, admin.id);
  }

  @Get('users')
  @ApiOperation({ summary: 'List platform users with role, status, and search filters' })
  @ApiResponse({ status: 200, description: 'Safe paginated user list' })
  listUsers(@Query() query: ListAdminUsersQueryDto) {
    return this.adminService.listUsers(query);
  }

  @Patch('users/:id/suspend')
  @ApiOperation({
    summary: 'Suspend a user account, revoke all active sessions, and evict session caches immediately',
  })
  @ApiResponse({ status: 200, description: 'User suspended and sessions revoked' })
  @ApiResponse({ status: 403, description: 'Cannot suspend self or another admin' })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({ status: 409, description: 'User is already suspended' })
  suspendUser(
    @CurrentUser() admin: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SuspendUserDto,
  ) {
    return this.adminService.suspendUser(id, admin.id, dto.reason);
  }

  @Patch('users/:id/reactivate')
  @ApiOperation({ summary: 'Reactivate a suspended user account and clear login lockouts' })
  @ApiResponse({ status: 200, description: 'User reactivated' })
  @ApiResponse({ status: 404, description: 'User not found' })
  @ApiResponse({ status: 409, description: 'User is not suspended' })
  reactivateUser(
    @CurrentUser() admin: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.adminService.reactivateUser(id, admin.id);
  }

  @Post('cities')
  @ApiOperation({ summary: 'Create a new city for salon and user locations' })
  @ApiResponse({ status: 201, description: 'City created' })
  @ApiResponse({ status: 409, description: 'City already exists in country' })
  createCity(@CurrentUser() admin: AuthUser, @Body() dto: CreateCityDto) {
    return this.adminService.createCity(admin.id, dto);
  }

  @Patch('cities/:id')
  @ApiOperation({ summary: 'Update city details or active status' })
  @ApiResponse({ status: 200, description: 'City updated' })
  @ApiResponse({ status: 404, description: 'City not found' })
  @ApiResponse({ status: 409, description: 'Duplicate city name in country' })
  updateCity(
    @CurrentUser() admin: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCityDto,
  ) {
    return this.adminService.updateCity(id, admin.id, dto);
  }

  @Get('audit-logs')
  @ApiOperation({ summary: 'List immutable admin audit logs ordered newest first' })
  @ApiResponse({ status: 200, description: 'Paginated admin audit logs' })
  listAuditLogs(@Query() query: ListAuditLogsQueryDto) {
    return this.adminService.listAuditLogs(query);
  }
}
