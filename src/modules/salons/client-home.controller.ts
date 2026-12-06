import { Controller, ForbiddenException, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { AllowIncompleteProfile } from '../../common/decorators/allow-incomplete-profile.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OptionalAuth } from '../../common/decorators/optional-auth.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { ClientHomeService } from './client-home.service';
import { ClientHomeQueryDto } from './dto/client-home-query.dto';

@ApiTags('Client Home')
@Controller('client')
export class ClientHomeController {
  constructor(private readonly clientHome: ClientHomeService) {}

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('home')
  @ApiOperation({
    summary:
      '1-call Client Home aggregator returning featured, nearby, popular salons, upcoming customer bookings, unread notifications, and saved salons count',
  })
  @ApiResponse({ status: 200, description: 'Aggregated Client Home screen payload' })
  @ApiResponse({ status: 400, description: 'Invalid coordinates or query parameters' })
  @ApiResponse({ status: 403, description: 'Only customers or guests may access Client Home' })
  getHome(@Query() query: ClientHomeQueryDto, @CurrentUser() viewer?: AuthUser) {
    if (viewer && viewer.role !== Role.CUSTOMER) {
      throw new ForbiddenException('Client Home is only accessible to customer accounts');
    }
    return this.clientHome.getHome(query, viewer);
  }
}
