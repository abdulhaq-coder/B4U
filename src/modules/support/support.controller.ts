import {
  Body,
  Controller,
  Get,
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
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { CreateSupportTicketDto } from './dto/create-support-ticket.dto';
import { ListMyTicketsQueryDto } from './dto/list-my-tickets-query.dto';
import { SupportService } from './support.service';

@ApiTags('Support & Help Center')
@ApiBearerAuth()
@AllowIncompleteProfile()
@Roles(Role.CUSTOMER, Role.OWNER)
@Controller('support')
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('tickets')
  @ApiOperation({ summary: 'Submit a new support ticket (Customer or Salon Owner)' })
  @ApiResponse({ status: 201, description: 'Support ticket created' })
  @ApiResponse({ status: 404, description: 'Referenced branch or booking not found' })
  createTicket(@CurrentUser() user: AuthUser, @Body() dto: CreateSupportTicketDto) {
    return this.support.createTicket(user.id, dto);
  }

  @Get('tickets')
  @ApiOperation({ summary: 'List own submitted support tickets' })
  @ApiResponse({ status: 200, description: 'Paginated list of user support tickets' })
  listMyTickets(@CurrentUser() user: AuthUser, @Query() query: ListMyTicketsQueryDto) {
    return this.support.listMyTickets(user.id, query);
  }

  @Get('tickets/:id')
  @ApiOperation({ summary: 'Get details of a single own support ticket' })
  @ApiResponse({ status: 200, description: 'Support ticket details' })
  @ApiResponse({ status: 404, description: 'Support ticket not found' })
  getMyTicket(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.support.getMyTicket(user.id, id);
  }
}
