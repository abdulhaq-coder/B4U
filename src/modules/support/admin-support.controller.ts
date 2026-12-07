import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { ListAdminTicketsQueryDto } from './dto/list-admin-tickets-query.dto';
import { UpdateSupportTicketDto } from './dto/update-support-ticket.dto';
import { SupportService } from './support.service';

@ApiTags('Admin Support Tickets')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/support')
export class AdminSupportController {
  constructor(private readonly support: SupportService) {}

  @Get('tickets')
  @ApiOperation({ summary: 'List all platform support tickets with status counts and filters' })
  @ApiResponse({ status: 200, description: 'Paginated support tickets with status breakdown' })
  listTickets(@Query() query: ListAdminTicketsQueryDto) {
    return this.support.listAdminTickets(query);
  }

  @Patch('tickets/:id')
  @ApiOperation({
    summary: 'Update ticket status, priority, or admin response (notifies ticket author & logs audit)',
  })
  @ApiResponse({ status: 200, description: 'Support ticket updated' })
  @ApiResponse({ status: 404, description: 'Support ticket not found' })
  updateTicket(
    @CurrentUser() admin: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSupportTicketDto,
  ) {
    return this.support.updateTicketAsAdmin(id, admin.id, dto);
  }
}
