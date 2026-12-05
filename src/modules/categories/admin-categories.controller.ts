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
import { CategoriesService } from './categories.service';
import { CreateCategoryDto } from './dto/create-category.dto';
import { AdminListCategoriesQueryDto } from './dto/list-categories-query.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';

@ApiTags('Admin Service Categories')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/categories')
export class AdminCategoriesController {
  constructor(private readonly categories: CategoriesService) {}

  @Get()
  @ApiOperation({
    summary: 'List all service categories and subcategories for admin management',
    description: 'Includes inactive categories by default (set includeInactive=false to exclude them).',
  })
  @ApiResponse({ status: 200, description: 'Admin categories list or nested tree' })
  list(@Query() query: AdminListCategoriesQueryDto) {
    return this.categories.listAdmin(query);
  }

  @Post()
  @ApiOperation({ summary: 'Create a new top-level service category or subcategory (max 2 levels)' })
  @ApiResponse({ status: 201, description: 'Category created successfully' })
  @ApiResponse({ status: 400, description: 'Invalid input or max category depth exceeded' })
  @ApiResponse({ status: 404, description: 'Parent category not found' })
  @ApiResponse({ status: 409, description: 'Duplicate category name or slug' })
  create(@CurrentUser() admin: AuthUser, @Body() dto: CreateCategoryDto) {
    return this.categories.create(admin.id, dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a service category or subcategory (including image, parent, status)' })
  @ApiResponse({ status: 200, description: 'Category updated successfully' })
  @ApiResponse({ status: 400, description: 'Invalid parent or max category depth exceeded' })
  @ApiResponse({ status: 404, description: 'Category or parent category not found' })
  @ApiResponse({ status: 409, description: 'Duplicate category name or slug' })
  update(
    @CurrentUser() admin: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCategoryDto,
  ) {
    return this.categories.update(admin.id, id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a service category (only allowed when it has no subcategories)' })
  @ApiResponse({ status: 200, description: 'Category deleted successfully' })
  @ApiResponse({ status: 404, description: 'Category not found' })
  @ApiResponse({ status: 409, description: 'Category still has subcategories' })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.categories.remove(id);
  }
}
