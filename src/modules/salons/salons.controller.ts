import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { AllowIncompleteProfile } from '../../common/decorators/allow-incomplete-profile.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OptionalAuth } from '../../common/decorators/optional-auth.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { CreateReviewDto } from './dto/create-review.dto';
import { AvailableNowSalonsQueryDto } from './dto/available-now-salons-query.dto';
import { ExploreSalonsQueryDto } from './dto/explore-salons-query.dto';
import { ListBranchCatalogQueryDto } from './dto/list-branch-catalog-query.dto';
import { ListBranchDealsQueryDto } from './dto/list-branch-deals-query.dto';
import { ListBranchReviewsQueryDto } from './dto/list-branch-reviews-query.dto';
import { ListBranchServicesQueryDto } from './dto/list-branch-services-query.dto';
import { ListSavedSalonsQueryDto } from './dto/list-saved-salons-query.dto';
import { ReviewsService } from './reviews.service';
import { SalonsService } from './salons.service';

@ApiTags('Salons Discovery & Profile')
@Controller('salons')
export class SalonsController {
  constructor(
    private readonly salons: SalonsService,
    private readonly reviews: ReviewsService,
  ) {}

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('explore')
  @ApiOperation({
    summary: 'Explore nearby salons with geo-distance filtering, rich cards, and Market Insights',
    description:
      'Supports optional Bearer authentication (e.g. excludeOwn for salon owner competitor view). Filter by lat/lng/radiusKm, cityId, categoryId, hasDeals, type, search, and sort (nearest|rating|popular).',
  })
  @ApiResponse({ status: 200, description: 'Paginated salon cards with area Market Insights' })
  @ApiResponse({ status: 400, description: 'Invalid coordinates or query parameters' })
  explore(@Query() query: ExploreSalonsQueryDto, @CurrentUser() viewer?: AuthUser) {
    return this.salons.exploreSalons(query, viewer);
  }

  @ApiBearerAuth()
  @Roles(Role.CUSTOMER)
  @AllowIncompleteProfile()
  @Get('saved')
  @ApiOperation({
    summary: 'List authenticated user saved (favorite) salons ordered by most recently saved',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of saved approved salons' })
  @ApiResponse({ status: 400, description: 'Invalid coordinates or pagination parameters' })
  @ApiResponse({ status: 403, description: 'Customer role required' })
  listSaved(@CurrentUser() user: AuthUser, @Query() query: ListSavedSalonsQueryDto) {
    return this.salons.listSavedSalons(user.id, query);
  }

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('available-now')
  @ApiOperation({
    summary: 'INSTANT Book Now — list approved salons with a real free slot starting soon',
    description:
      'Returns approved salon branches that have at least one online stylist free for a 30-min-aligned slot within `withinMinutes` (default 120m) fitting `durationMin` (default 30m), respecting operating hours, holidays, time-offs, active bookings, and per-branch booking buffers.',
  })
  @ApiResponse({ status: 200, description: 'Paginated available-now salon cards with nextAvailableSlot' })
  @ApiResponse({ status: 400, description: 'Invalid coordinates or query parameters' })
  availableNow(@Query() query: AvailableNowSalonsQueryDto, @CurrentUser() viewer?: AuthUser) {
    return this.salons.listAvailableNowSalons(query, viewer);
  }

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Get(':branchId')
  @ApiOperation({
    summary: 'Get complete salon branch profile (gallery, services, deals, posts, hours, client stories)',
  })
  @ApiResponse({ status: 200, description: 'Full salon branch profile payload' })
  @ApiResponse({ status: 404, description: 'Salon branch not found' })
  getProfile(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @CurrentUser() viewer?: AuthUser,
  ) {
    return this.salons.getSalonProfile(branchId, viewer);
  }

  @ApiBearerAuth()
  @Roles(Role.CUSTOMER)
  @AllowIncompleteProfile()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post(':branchId/save')
  @ApiOperation({
    summary: 'Toggle save (favorite) status on an approved salon branch',
  })
  @ApiResponse({ status: 200, description: 'Salon save status toggled' })
  @ApiResponse({ status: 403, description: 'Customer role required' })
  @ApiResponse({ status: 404, description: 'Approved salon branch not found' })
  toggleSave(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.salons.toggleSaveSalon(branchId, user.id);
  }

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Get(':branchId/catalog')
  @ApiOperation({
    summary: 'Unified Services & Deals catalog for an approved salon branch with category counts and stylist previews',
  })
  @ApiResponse({ status: 200, description: 'Unified branch services & deals catalog with category counts' })
  @ApiResponse({ status: 404, description: 'Approved salon branch not found' })
  getCatalog(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: ListBranchCatalogQueryDto,
  ) {
    return this.salons.getBranchCatalog(branchId, query);
  }

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Get(':branchId/services')
  @ApiOperation({
    summary: 'List active services for a salon branch with per-branch overrides and related post previews',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of branch services' })
  @ApiResponse({ status: 404, description: 'Salon branch not found' })
  listServices(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: ListBranchServicesQueryDto,
    @CurrentUser() viewer?: AuthUser,
  ) {
    return this.salons.listBranchServices(branchId, query, viewer);
  }

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Get(':branchId/deals')
  @ApiOperation({
    summary: 'List active non-expired deals / packages for a salon branch with related post previews',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of branch deals' })
  @ApiResponse({ status: 404, description: 'Salon branch not found' })
  listDeals(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: ListBranchDealsQueryDto,
    @CurrentUser() viewer?: AuthUser,
  ) {
    return this.salons.listBranchDeals(branchId, query, viewer);
  }

  @Public()
  @Get(':branchId/reviews')
  @ApiOperation({
    summary: 'List published Client Stories (reviews) for a salon branch with rating breakdown summary',
  })
  @ApiResponse({ status: 200, description: 'Paginated reviews with rating breakdown summary' })
  @ApiResponse({ status: 404, description: 'Salon branch not found' })
  listReviews(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: ListBranchReviewsQueryDto,
  ) {
    return this.reviews.listBranchReviews(branchId, query);
  }

  @ApiBearerAuth()
  @Roles(Role.CUSTOMER)
  @Post(':branchId/reviews')
  @ApiOperation({
    summary: 'Submit a Client Story (review) for an approved salon branch (1 review per customer per branch)',
  })
  @ApiResponse({ status: 201, description: 'Review created and branch rating summary updated' })
  @ApiResponse({ status: 400, description: 'Invalid rating, comment, serviceId, or dealId' })
  @ApiResponse({ status: 403, description: 'Customer role required' })
  @ApiResponse({ status: 404, description: 'Approved salon branch not found' })
  @ApiResponse({ status: 409, description: 'Customer has already reviewed this branch' })
  createReview(
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateReviewDto,
  ) {
    return this.reviews.createReview(branchId, user.id, dto);
  }
}
