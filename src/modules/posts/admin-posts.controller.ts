import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { PostsPaginationDto } from './dto/list-posts-query.dto';
import { ModeratePostDto } from './dto/moderate-post.dto';
import { PostsService } from './posts.service';

@ApiTags('Admin Posts Moderation')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/posts')
export class AdminPostsController {
  constructor(private readonly posts: PostsService) {}

  @Get('reported')
  @ApiOperation({ summary: 'List reported posts along with reporter details for moderation review' })
  @ApiResponse({ status: 200, description: 'Paginated list of reported posts' })
  listReported(@Query() query: PostsPaginationDto) {
    return this.posts.listReported(query.page, query.limit);
  }

  @Patch(':id/moderate')
  @ApiOperation({ summary: 'Moderate a post (HIDE, RESTORE, REMOVE, or DISMISS_REPORTS)' })
  @ApiResponse({ status: 200, description: 'Moderation action applied' })
  @ApiResponse({ status: 404, description: 'Post not found' })
  moderate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() admin: AuthUser,
    @Body() dto: ModeratePostDto,
  ) {
    return this.posts.moderatePost(id, admin.id, dto);
  }
}
