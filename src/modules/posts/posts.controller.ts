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
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AllowIncompleteProfile } from '../../common/decorators/allow-incomplete-profile.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OptionalAuth } from '../../common/decorators/optional-auth.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { ListPostsQueryDto, PostsPaginationDto } from './dto/list-posts-query.dto';
import { ReportPostDto } from './dto/report-post.dto';
import { PostsService } from './posts.service';

@ApiTags('Posts & Explore')
@Controller('posts')
export class PostsController {
  constructor(private readonly posts: PostsService) {}

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Get()
  @ApiOperation({
    summary: 'Explore salon posts feed (all, trending, or my)',
    description:
      'Supports optional Bearer authentication to enrich viewer flags (isLiked, isSaved, isMine) and access tab=my for salon owners. Filter by categoryId, subcategoryId, branchId, cityId, and search.',
  })
  @ApiResponse({ status: 200, description: 'Paginated Explore posts feed' })
  @ApiResponse({ status: 401, description: 'Authentication required when tab=my' })
  @ApiResponse({ status: 403, description: 'Owner role required when tab=my' })
  listExplore(@Query() query: ListPostsQueryDto, @CurrentUser() viewer?: AuthUser) {
    return this.posts.listExplore(query, viewer);
  }

  @ApiBearerAuth()
  @Get('saved')
  @ApiOperation({ summary: 'List posts bookmarked (saved) by the current user' })
  @ApiResponse({ status: 200, description: 'Paginated list of saved posts' })
  listSaved(@CurrentUser() user: AuthUser, @Query() query: PostsPaginationDto) {
    return this.posts.listSaved(user.id, query.page, query.limit);
  }

  @ApiBearerAuth()
  @Get('liked')
  @ApiOperation({ summary: 'List posts liked by the current user' })
  @ApiResponse({ status: 200, description: 'Paginated list of liked posts' })
  listLiked(@CurrentUser() user: AuthUser, @Query() query: PostsPaginationDto) {
    return this.posts.listLiked(user.id, query.page, query.limit);
  }

  @OptionalAuth()
  @AllowIncompleteProfile()
  @Get(':id')
  @ApiOperation({ summary: 'Get single post details and track deduplicated view count' })
  @ApiResponse({ status: 200, description: 'Post details' })
  @ApiResponse({ status: 404, description: 'Post not found' })
  getPost(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() viewer: AuthUser | undefined,
    @Req() req: Request,
  ) {
    const viewerIp = req.ip ?? req.socket?.remoteAddress;
    return this.posts.getPost(id, viewer, viewerIp);
  }

  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Post(':id/like')
  @ApiOperation({ summary: 'Toggle like on a post (atomic counter + trending score update)' })
  @ApiResponse({ status: 200, description: 'Like status toggled' })
  @ApiResponse({ status: 404, description: 'Post not found' })
  toggleLike(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.posts.toggleLike(id, user.id);
  }

  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Post(':id/save')
  @ApiOperation({ summary: 'Toggle bookmark (save) on a post (atomic counter + trending score update)' })
  @ApiResponse({ status: 200, description: 'Save status toggled' })
  @ApiResponse({ status: 404, description: 'Post not found' })
  toggleSave(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.posts.toggleSave(id, user.id);
  }

  @ApiBearerAuth()
  @Post(':id/report')
  @ApiOperation({ summary: 'Report an inappropriate or misleading post for admin moderation' })
  @ApiResponse({ status: 201, description: 'Report submitted successfully' })
  @ApiResponse({ status: 400, description: 'Cannot report own post' })
  @ApiResponse({ status: 404, description: 'Post not found' })
  @ApiResponse({ status: 409, description: 'You have already reported this post' })
  reportPost(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: ReportPostDto,
  ) {
    return this.posts.reportPost(id, user.id, dto);
  }
}
