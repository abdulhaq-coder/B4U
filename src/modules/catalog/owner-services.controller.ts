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
import { CatalogService } from './catalog.service';
import { CreateServiceDto } from './dto/create-service.dto';
import { ListOwnerServicesQueryDto } from './dto/list-owner-services-query.dto';
import { UpdateBranchServiceDto } from './dto/update-branch-service.dto';
import { UpdateServiceDto } from './dto/update-service.dto';

@ApiTags('Owner Services & Catalog')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner/services')
export class OwnerServicesController {
  constructor(private readonly catalog: CatalogService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new brand service' })
  @ApiResponse({ status: 201, description: 'Service created successfully' })
  @ApiResponse({ status: 400, description: 'Validation error, missing brand, or invalid category/image' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateServiceDto) {
    return this.catalog.createService(user.id, dto);
  }

  @Get()
  @ApiOperation({ summary: 'List services belonging to the authenticated owner brand' })
  @ApiResponse({ status: 200, description: 'Paginated list of brand services' })
  list(@CurrentUser() user: AuthUser, @Query() query: ListOwnerServicesQueryDto) {
    return this.catalog.listOwnerServices(user.id, query);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a brand service' })
  @ApiResponse({ status: 200, description: 'Service updated successfully' })
  @ApiResponse({ status: 403, description: 'Not the owner of this service' })
  @ApiResponse({ status: 404, description: 'Service not found' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateServiceDto,
  ) {
    return this.catalog.updateService(user.id, id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a brand service (blocked if included in an active deal)' })
  @ApiResponse({ status: 200, description: 'Service deleted successfully' })
  @ApiResponse({ status: 403, description: 'Not the owner of this service' })
  @ApiResponse({ status: 404, description: 'Service not found' })
  @ApiResponse({ status: 409, description: 'Service is currently used in an active deal' })
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.catalog.deleteService(user.id, id);
  }

  @Patch(':serviceId/branches/:branchId')
  @ApiOperation({ summary: 'Set or update per-branch price, discount, duration, or availability override' })
  @ApiResponse({ status: 200, description: 'Branch service override saved' })
  @ApiResponse({ status: 403, description: 'Service or branch does not belong to owner brand' })
  @ApiResponse({ status: 404, description: 'Service or branch not found' })
  upsertBranchOverride(
    @CurrentUser() user: AuthUser,
    @Param('serviceId', ParseUUIDPipe) serviceId: string,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: UpdateBranchServiceDto,
  ) {
    return this.catalog.upsertBranchServiceOverride(user.id, serviceId, branchId, dto);
  }
}
