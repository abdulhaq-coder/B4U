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
import { CreatePromoDto } from './dto/create-promo.dto';
import { ListPromosQueryDto } from './dto/list-promos-query.dto';
import { UpdatePromoDto } from './dto/update-promo.dto';
import { PromosService } from './promos.service';

@ApiTags('Owner Promo Codes & Vouchers')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner/promos')
export class OwnerPromosController {
  constructor(private readonly promosService: PromosService) {}

  @Post()
  @ApiOperation({ summary: 'Create a percentage or fixed-amount promo code for your brand or a specific branch' })
  @ApiResponse({ status: 201, description: 'Promo code created' })
  @ApiResponse({ status: 400, description: 'Invalid discount configuration or date window' })
  @ApiResponse({ status: 403, description: 'Target branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Brand or branch not found' })
  @ApiResponse({ status: 409, description: 'Promo code already exists for this brand' })
  createPromo(@CurrentUser() user: AuthUser, @Body() dto: CreatePromoDto) {
    return this.promosService.createPromo(user.id, dto);
  }

  @Get()
  @ApiOperation({ summary: 'List owner promo codes with optional branchId and activeOnly filters' })
  @ApiResponse({ status: 200, description: 'Paginated promo codes list' })
  @ApiResponse({ status: 403, description: 'Filtered branchId does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Filtered branchId not found' })
  listPromos(@CurrentUser() user: AuthUser, @Query() query: ListPromosQueryDto) {
    return this.promosService.listPromos(user.id, query);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a promo code (discount rules, dates, branch scope, active status)' })
  @ApiResponse({ status: 200, description: 'Promo code updated' })
  @ApiResponse({ status: 400, description: 'Invalid discount configuration or date window' })
  @ApiResponse({ status: 403, description: 'Promo code or target branch not owned by user' })
  @ApiResponse({ status: 404, description: 'Promo code or branch not found' })
  @ApiResponse({ status: 409, description: 'Duplicate promo code in brand' })
  updatePromo(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePromoDto,
  ) {
    return this.promosService.updatePromo(user.id, id, dto);
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Delete an unused promo code, or soft-deactivate if it already has redemptions',
  })
  @ApiResponse({ status: 200, description: 'Promo code deleted or deactivated' })
  @ApiResponse({ status: 403, description: 'Promo code does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Promo code not found' })
  deletePromo(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.promosService.deletePromo(user.id, id);
  }
}
