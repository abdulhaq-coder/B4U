import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { memoryStorage } from 'multer';
import { AllowIncompleteProfile } from '../../common/decorators/allow-incomplete-profile.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { PresignedUploadDto } from './dto/presigned-upload.dto';
import { UploadImageDto } from './dto/upload-image.dto';
import { MediaService } from './media.service';

@ApiTags('Media')
@Controller('media')
export class MediaController {
  constructor(private readonly media: MediaService) {}

  /** multipart/form-data: fields `purpose` aur `file` (max 5 MB) */
  @ApiBearerAuth()
  @AllowIncompleteProfile() // customer profile complete karte waqt avatar upload karta hai
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('images')
  @ApiOperation({
    summary:
      'Upload image (AVATAR, BRAND_LOGO, BRANCH_IMAGE, SERVICE_IMAGE, DEAL_IMAGE, CATEGORY_IMAGE, POST_IMAGE, VIDEO_THUMBNAIL, STAFF_AVATAR, CHAT_IMAGE)',
  })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    }),
  )
  upload(
    @CurrentUser() user: AuthUser,
    @Body() dto: UploadImageDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.media.upload(user, dto.purpose, file);
  }

  @ApiBearerAuth()
  @Roles(Role.OWNER)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('presigned-url')
  @ApiOperation({
    summary: 'Generate a 5-minute direct S3 presigned PUT URL for salon post video uploads (max 50 MB)',
  })
  @ApiResponse({ status: 201, description: 'Presigned upload URL and pending media asset ID returned' })
  @ApiResponse({ status: 400, description: 'Invalid video metadata or size limit exceeded' })
  @ApiResponse({ status: 403, description: 'Owner role required' })
  createPresignedUrl(@CurrentUser() user: AuthUser, @Body() dto: PresignedUploadDto) {
    return this.media.createVideoPresignedUpload(user, dto);
  }

  @ApiBearerAuth()
  @Roles(Role.OWNER)
  @HttpCode(HttpStatus.OK)
  @Post(':id/confirm')
  @ApiOperation({
    summary: 'Verify direct S3 video upload via HeadObject and mark media asset as confirmed',
  })
  @ApiResponse({ status: 200, description: 'Media upload confirmed' })
  @ApiResponse({ status: 400, description: 'File not uploaded to storage yet or invalid media' })
  @ApiResponse({ status: 403, description: 'Not the owner of this media asset' })
  @ApiResponse({ status: 404, description: 'Media asset not found' })
  confirmUpload(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.media.confirmUpload(user, id);
  }
}
