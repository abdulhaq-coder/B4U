import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { LegalDocumentType } from '@prisma/client';
import { Public } from '../../common/decorators/public.decorator';
import { LegalService } from './legal.service';

@ApiTags('Legal & Support')
@Public()
@Controller('legal')
export class LegalController {
  constructor(private readonly legalService: LegalService) {}

  @Get()
  @ApiOperation({ summary: 'List all published legal documents metadata' })
  @ApiResponse({ status: 200, description: 'Published legal documents metadata list returned' })
  list() {
    return this.legalService.listPublic();
  }

  @Get('privacy-policy')
  @ApiOperation({ summary: 'Get the published Privacy Policy (Markdown)' })
  @ApiResponse({ status: 200, description: 'Full Privacy Policy returned' })
  @ApiResponse({ status: 404, description: 'Privacy Policy not found' })
  getPrivacyPolicy() {
    return this.legalService.getByType(LegalDocumentType.PRIVACY_POLICY);
  }

  @Get('terms-of-service')
  @ApiOperation({ summary: 'Get the published Terms of Service (Markdown)' })
  @ApiResponse({ status: 200, description: 'Full Terms of Service returned' })
  @ApiResponse({ status: 404, description: 'Terms of Service not found' })
  getTermsOfService() {
    return this.legalService.getByType(LegalDocumentType.TERMS_OF_SERVICE);
  }
}
