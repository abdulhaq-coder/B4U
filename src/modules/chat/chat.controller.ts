import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { AllowIncompleteProfile } from '../../common/decorators/allow-incomplete-profile.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { ChatService } from './chat.service';
import { ListConversationsQueryDto } from './dto/list-conversations-query.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { StartConversationDto } from './dto/start-conversation.dto';

@ApiTags('Chat')
@ApiBearerAuth()
@AllowIncompleteProfile()
@Roles(Role.CUSTOMER, Role.OWNER)
@Controller('chat')
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('conversations')
  @ApiOperation({
    summary: 'Start or resume a 1-on-1 chat conversation between a customer and a salon branch',
  })
  @ApiResponse({ status: 201, description: 'Conversation created or returned' })
  @ApiResponse({ status: 400, description: 'Missing customerId when called by owner or invalid payload' })
  @ApiResponse({ status: 403, description: 'Blocked by salon or branch not owned by owner' })
  @ApiResponse({ status: 404, description: 'Branch or customer not found' })
  startConversation(@CurrentUser() user: AuthUser, @Body() dto: StartConversationDto) {
    return this.chatService.startConversation(user, dto);
  }

  @Get('conversations')
  @ApiOperation({
    summary: 'List chat inbox conversations ordered by most recent message with unread counters',
  })
  @ApiResponse({ status: 200, description: 'Paginated conversations with totalUnreadMessages and unreadConversationsCount' })
  @ApiResponse({ status: 403, description: 'Branch filter does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Filtered branch not found' })
  listConversations(@CurrentUser() user: AuthUser, @Query() query: ListConversationsQueryDto) {
    return this.chatService.listConversations(user, query);
  }

  @Get('conversations/:id/messages')
  @ApiOperation({
    summary: 'List paginated chat messages for a conversation ordered newest-first',
  })
  @ApiResponse({ status: 200, description: 'Paginated messages returned' })
  @ApiResponse({ status: 404, description: 'Conversation not found or viewer is not a participant' })
  listMessages(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PaginationQueryDto,
  ) {
    return this.chatService.listMessages(user, id, query);
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('conversations/:id/messages')
  @ApiOperation({
    summary: 'Send a text and/or CHAT_IMAGE message in a conversation (emits real-time Socket.IO event + notification)',
  })
  @ApiResponse({ status: 201, description: 'Message sent, unread counter incremented, and recipient notified' })
  @ApiResponse({ status: 400, description: 'Neither text nor imageId provided, or invalid CHAT_IMAGE asset' })
  @ApiResponse({ status: 403, description: 'Customer is blocked by salon' })
  @ApiResponse({ status: 404, description: 'Conversation not found or viewer is not a participant' })
  sendMessage(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendMessageDto,
  ) {
    return this.chatService.sendMessage(user, id, dto);
  }

  @Patch('conversations/:id/read')
  @ApiOperation({
    summary: 'Mark all unread messages from the other party as read and reset unread counter to 0',
  })
  @ApiResponse({ status: 200, description: 'Messages marked read and chat:read emitted to peer' })
  @ApiResponse({ status: 404, description: 'Conversation not found or viewer is not a participant' })
  markRead(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.chatService.markConversationRead(user, id);
  }
}
