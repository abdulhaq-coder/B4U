import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { CategoriesService } from './categories.service';
import { ListCategoriesQueryDto } from './dto/list-categories-query.dto';

@ApiTags('Service Categories')
@Controller('categories')
export class CategoriesController {
  constructor(private readonly categories: CategoriesService) {}

  @Public()
  @Get()
  @ApiOperation({
    summary: 'List active salon & parlour service categories and subcategories',
    description:
      'Returns active categories in nested tree format by default (or flat list when tree=false or parentId is provided). Supports genderScope, includeUnisex, parentId, and search filters.',
  })
  @ApiResponse({ status: 200, description: 'Active categories list or nested tree' })
  list(@Query() query: ListCategoriesQueryDto) {
    return this.categories.listPublic(query);
  }

  @Public()
  @Get(':id')
  @ApiOperation({ summary: 'Get active service category details with parent summary and active subcategories' })
  @ApiResponse({ status: 200, description: 'Category details' })
  @ApiResponse({ status: 404, description: 'Category not found' })
  getById(@Param('id', ParseUUIDPipe) id: string) {
    return this.categories.getById(id);
  }
}
