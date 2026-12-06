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
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { ListNotificationsQueryDto } from './dto/list-notifications-query.dto';
import { RegisterDeviceTokenDto } from './dto/register-device-token.dto';
import { RemoveDeviceTokenDto } from './dto/remove-device-token.dto';
import { NotificationsService } from './notifications.service';

@ApiTags('Notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get()
  @ApiOperation({
    summary: 'List in-app notifications for the authenticated user with unread counter',
  })
  @ApiResponse({ status: 200, description: 'Paginated notifications list with unreadCount' })
  list(@CurrentUser() user: AuthUser, @Query() query: ListNotificationsQueryDto) {
    return this.notificationsService.listForUser(user.id, query);
  }

  @Patch('read-all')
  @ApiOperation({ summary: 'Mark all unread notifications as read' })
  @ApiResponse({ status: 200, description: 'Unread notifications marked as read' })
  markAllRead(@CurrentUser() user: AuthUser) {
    return this.notificationsService.markAllRead(user.id);
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark a single notification as read' })
  @ApiResponse({ status: 200, description: 'Notification marked as read' })
  @ApiResponse({ status: 403, description: 'Notification does not belong to user' })
  @ApiResponse({ status: 404, description: 'Notification not found' })
  markRead(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.notificationsService.markRead(user.id, id);
  }

  @Post('device-token')
  @ApiOperation({ summary: 'Register or reassign a push notification device token' })
  @ApiResponse({ status: 201, description: 'Device token registered' })
  registerDeviceToken(@CurrentUser() user: AuthUser, @Body() dto: RegisterDeviceTokenDto) {
    return this.notificationsService.registerDeviceToken(user.id, dto);
  }

  @Delete('device-token')
  @ApiOperation({ summary: 'Unregister a push notification device token for the current user' })
  @ApiResponse({ status: 200, description: 'Device token removed if present' })
  removeDeviceToken(@CurrentUser() user: AuthUser, @Body() dto: RemoveDeviceTokenDto) {
    return this.notificationsService.removeDeviceToken(user.id, dto.token);
  }
}
