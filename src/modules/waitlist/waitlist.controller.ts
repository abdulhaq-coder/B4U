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
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { JoinWaitlistDto } from './dto/join-waitlist.dto';
import { ListMyWaitlistQueryDto } from './dto/list-my-waitlist-query.dto';
import { ListOwnerWaitlistQueryDto } from './dto/list-owner-waitlist-query.dto';
import { WaitlistService } from './waitlist.service';

@ApiTags('Waitlist')
@ApiBearerAuth()
@Controller()
export class WaitlistController {
  constructor(private readonly waitlistService: WaitlistService) {}

  @Roles(Role.CUSTOMER)
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @Post('salons/:branchId/waitlist')
  @ApiOperation({
    summary: 'Join the digital waitlist for an approved salon branch on a specific date',
  })
  @ApiResponse({ status: 201, description: 'Customer added to salon waitlist (WAITING)' })
  @ApiResponse({ status: 400, description: 'Invalid date, past date, or invalid time range/service/deal' })
  @ApiResponse({ status: 403, description: 'Customer role required or blocked by salon' })
  @ApiResponse({ status: 404, description: 'Approved salon branch or requested staff not found' })
  @ApiResponse({ status: 409, description: 'Already on waitlist for this date or max 5 active waitlist limit reached' })
  join(
    @CurrentUser() user: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: JoinWaitlistDto,
  ) {
    return this.waitlistService.joinWaitlist(user.id, branchId, dto);
  }

  @Roles(Role.CUSTOMER)
  @Get('waitlist/my')
  @ApiOperation({
    summary: 'List authenticated customer waitlist entries ordered by date ASC, createdAt DESC',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of customer waitlist entries' })
  @ApiResponse({ status: 403, description: 'Customer role required' })
  listMine(@CurrentUser() user: AuthUser, @Query() query: ListMyWaitlistQueryDto) {
    return this.waitlistService.listMyWaitlist(user.id, query);
  }

  @Roles(Role.CUSTOMER)
  @Delete('waitlist/:id')
  @ApiOperation({
    summary: 'Cancel / leave a waitlist entry owned by the authenticated customer',
  })
  @ApiResponse({ status: 200, description: 'Waitlist entry cancelled' })
  @ApiResponse({ status: 403, description: 'Customer role required' })
  @ApiResponse({ status: 404, description: 'Waitlist entry not found' })
  cancelMine(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.waitlistService.cancelMyWaitlist(user.id, id);
  }

  @Roles(Role.OWNER)
  @Get('owner/waitlist')
  @ApiOperation({
    summary: 'List waitlist entries across the authenticated owner brand with optional branchId, date, and status filters',
  })
  @ApiResponse({ status: 200, description: 'Paginated owner waitlist entries' })
  @ApiResponse({ status: 400, description: 'Invalid date filter' })
  @ApiResponse({ status: 403, description: 'Owner role required or branch not owned' })
  @ApiResponse({ status: 404, description: 'Filtered branch not found' })
  listForOwner(@CurrentUser() user: AuthUser, @Query() query: ListOwnerWaitlistQueryDto) {
    return this.waitlistService.listOwnerWaitlist(user.id, query);
  }
}
