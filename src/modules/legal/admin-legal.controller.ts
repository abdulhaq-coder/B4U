import { Body, Controller, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { UpdateLegalDocumentDto } from './dto/update-legal-document.dto';
import { LegalService } from './legal.service';

@ApiTags('Admin — Legal')
@ApiBearerAuth()
@Roles(Role.ADMIN)
@Controller('admin/legal')
export class AdminLegalController {
  constructor(private readonly legalService: LegalService) {}

  @Put(':slug')
  @ApiOperation({ summary: 'Create or update a published legal document (Privacy Policy or Terms of Service)' })
  @ApiParam({
    name: 'slug',
    enum: ['privacy-policy', 'terms-of-service'],
    description: 'Legal document slug',
  })
  @ApiResponse({ status: 200, description: 'Legal document updated successfully' })
  @ApiResponse({ status: 400, description: 'Invalid legal document slug or validation error' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Forbidden — Admin role required' })
  upsertDocument(
    @CurrentUser() admin: AuthUser,
    @Param('slug') slug: string,
    @Body() dto: UpdateLegalDocumentDto,
  ) {
    return this.legalService.upsertBySlug(slug, dto, admin.id);
  }
}
