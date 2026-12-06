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
import { ClientsService } from './clients.service';
import { CreateClientDto } from './dto/create-client.dto';
import { ListClientsQueryDto } from './dto/list-clients-query.dto';
import { UpdateClientDto } from './dto/update-client.dto';

@ApiTags('Owner Private Client CRM')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner/clients')
export class OwnerClientsController {
  constructor(private readonly clientsService: ClientsService) {}

  @Get()
  @ApiOperation({
    summary: 'List private salon CRM clients with search, tag/blocklist filters, sorting, and summary counts',
  })
  @ApiResponse({ status: 200, description: 'Paginated brand-isolated CRM client directory' })
  listClients(@CurrentUser() user: AuthUser, @Query() query: ListClientsQueryDto) {
    return this.clientsService.listClients(user.id, query);
  }

  @Post()
  @ApiOperation({
    summary: 'Create a private salon CRM client profile (notes, formulas, allergies, tags, preferred stylist)',
  })
  @ApiResponse({ status: 201, description: 'Client profile created' })
  @ApiResponse({ status: 400, description: 'Validation error or invalid preferredStaffId' })
  @ApiResponse({ status: 404, description: 'Owner brand not found' })
  @ApiResponse({ status: 409, description: 'Client with this phone already exists in this brand' })
  createClient(@CurrentUser() user: AuthUser, @Body() dto: CreateClientDto) {
    return this.clientsService.createClient(user.id, dto);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get full private client profile including notes, formulas, allergies, stats, and last 20 bookings',
  })
  @ApiResponse({ status: 200, description: 'Private client CRM profile with recent booking history' })
  @ApiResponse({ status: 404, description: 'Client not found in owner brand' })
  getClient(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.clientsService.getClient(user.id, id);
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Update private client profile, formulas, tags, preferred stylist, or blocklist status',
  })
  @ApiResponse({ status: 200, description: 'Client profile updated' })
  @ApiResponse({ status: 400, description: 'Invalid input or preferredStaffId' })
  @ApiResponse({ status: 404, description: 'Client not found in owner brand' })
  @ApiResponse({ status: 409, description: 'Duplicate phone number in owner brand' })
  updateClient(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateClientDto,
  ) {
    return this.clientsService.updateClient(user.id, id, dto);
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Delete a private client profile (historical bookings remain intact via SetNull)',
  })
  @ApiResponse({ status: 200, description: 'Client profile deleted' })
  @ApiResponse({ status: 404, description: 'Client not found in owner brand' })
  deleteClient(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.clientsService.deleteClient(user.id, id);
  }
}
