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
import { CreatePostDto } from './dto/create-post.dto';
import { ListPostsQueryDto } from './dto/list-posts-query.dto';
import { UpdatePostDto } from './dto/update-post.dto';
import { PostsService } from './posts.service';

@ApiTags('Owner Posts')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner/posts')
export class OwnerPostsController {
  constructor(private readonly posts: PostsService) {}

  @Get()
  @ApiOperation({ summary: 'List all non-removed posts created by the authenticated salon owner' })
  @ApiResponse({ status: 200, description: 'Paginated list of owner posts' })
  listMine(@CurrentUser() user: AuthUser, @Query() query: ListPostsQueryDto) {
    return this.posts.listOwnerPosts(user.id, query);
  }

  @Post()
  @ApiOperation({ summary: 'Create a new salon post with 1–5 images and/or confirmed videos' })
  @ApiResponse({ status: 201, description: 'Post published successfully' })
  @ApiResponse({ status: 400, description: 'Invalid category, media, or unconfirmed video' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to this owner' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreatePostDto) {
    return this.posts.createPost(user.id, dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update caption, category/subcategory, stylist tags, or media of own post' })
  @ApiResponse({ status: 200, description: 'Post updated successfully' })
  @ApiResponse({ status: 400, description: 'Invalid input or post was removed' })
  @ApiResponse({ status: 403, description: 'Not the owner of this post' })
  @ApiResponse({ status: 404, description: 'Post not found' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePostDto,
  ) {
    return this.posts.updatePost(user.id, id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete own salon post and release attached media assets' })
  @ApiResponse({ status: 200, description: 'Post deleted successfully' })
  @ApiResponse({ status: 403, description: 'Not the owner of this post' })
  @ApiResponse({ status: 404, description: 'Post not found' })
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.posts.deletePost(user.id, id);
  }
}
