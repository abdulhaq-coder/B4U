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
import { CreateDealDto } from './dto/create-deal.dto';
import { ListOwnerDealsQueryDto } from './dto/list-owner-deals-query.dto';
import { UpdateDealDto } from './dto/update-deal.dto';

@ApiTags('Owner Deals & Packages')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner/deals')
export class OwnerDealsController {
  constructor(private readonly catalog: CatalogService) {}

  @Post()
  @ApiOperation({ summary: 'Create a bundled deal / package across brand services' })
  @ApiResponse({ status: 201, description: 'Deal created successfully' })
  @ApiResponse({ status: 400, description: 'Invalid deal price, dates, services, branches, or image' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateDealDto) {
    return this.catalog.createDeal(user.id, dto);
  }

  @Get()
  @ApiOperation({ summary: 'List deals / packages belonging to the authenticated owner brand' })
  @ApiResponse({ status: 200, description: 'Paginated list of brand deals' })
  list(@CurrentUser() user: AuthUser, @Query() query: ListOwnerDealsQueryDto) {
    return this.catalog.listOwnerDeals(user.id, query);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a deal / package' })
  @ApiResponse({ status: 200, description: 'Deal updated successfully' })
  @ApiResponse({ status: 400, description: 'Invalid deal price, dates, services, or branches' })
  @ApiResponse({ status: 403, description: 'Not the owner of this deal' })
  @ApiResponse({ status: 404, description: 'Deal not found' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDealDto,
  ) {
    return this.catalog.updateDeal(user.id, id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a deal / package and release its image' })
  @ApiResponse({ status: 200, description: 'Deal deleted successfully' })
  @ApiResponse({ status: 403, description: 'Not the owner of this deal' })
  @ApiResponse({ status: 404, description: 'Deal not found' })
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.catalog.deleteDeal(user.id, id);
  }
}
