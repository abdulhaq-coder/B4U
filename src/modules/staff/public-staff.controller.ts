import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { PublicBranchStaffQueryDto } from './dto/public-branch-staff-query.dto';
import { StaffService } from './staff.service';

@ApiTags('Salons Discovery & Profile')
@Controller('salons')
export class PublicStaffController {
  constructor(private readonly staffService: StaffService) {}

  @Public()
  @Get(':branchId/staff')
  @ApiOperation({
    summary: 'Public staff picker for an approved salon branch (active online staff only, optional serviceId filter, no sensitive pay/contact fields)',
  })
  @ApiResponse({ status: 200, description: 'List of available online staff members for this salon branch' })
  @ApiResponse({ status: 404, description: 'Approved salon branch not found' })
  listPublicBranchStaff(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: PublicBranchStaffQueryDto,
  ) {
    return this.staffService.listPublicBranchStaff(branchId, query);
  }
}
