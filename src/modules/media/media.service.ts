import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MediaAsset, MediaPurpose, Prisma, Role } from '@prisma/client';
import { randomUUID } from 'crypto';
import sharp from 'sharp';

// Prevent libvips native cache growth and multi-threaded RAM spikes in constrained containers
sharp.cache(false);
sharp.concurrency(1);
import { mediaUrl } from '../../common/utils/media-url.util';
import { Env } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import {
  ALLOWED_VIDEO_CONTENT_TYPES,
  MAX_VIDEO_SIZE_BYTES,
  PresignedUploadDto,
  VideoContentType,
} from './dto/presigned-upload.dto';

const MAX_PENDING_UPLOADS = 30; // abhi tak kahin na lagi hui images ki had
const MAX_INPUT_PIXELS = 16_000_000; // bohot bari image (decompression bomb) se bachao (~4000x4000)
const S3_DELETE_BATCH_SIZE = 1000;
const ALLOWED_FORMATS = ['jpeg', 'png', 'webp'];
const PRESIGNED_UPLOAD_EXPIRES_SECONDS = 300;
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

type ImageMediaPurpose = Exclude<MediaPurpose, typeof MediaPurpose.POST_VIDEO>;

const PROFILES: Record<ImageMediaPurpose, { size: number; fit: 'cover' | 'inside' }> = {
  AVATAR: { size: 512, fit: 'cover' },
  BRAND_LOGO: { size: 512, fit: 'inside' },
  BRANCH_IMAGE: { size: 1600, fit: 'inside' },
  SERVICE_IMAGE: { size: 1200, fit: 'inside' },
  DEAL_IMAGE: { size: 1200, fit: 'inside' },
  CATEGORY_IMAGE: { size: 512, fit: 'cover' },
  POST_IMAGE: { size: 1600, fit: 'inside' },
  VIDEO_THUMBNAIL: { size: 1200, fit: 'inside' },
  STAFF_AVATAR: { size: 512, fit: 'cover' },
  CHAT_IMAGE: { size: 1200, fit: 'inside' },
};

const OWNER_PURPOSES: MediaPurpose[] = [
  MediaPurpose.BRAND_LOGO,
  MediaPurpose.BRANCH_IMAGE,
  MediaPurpose.SERVICE_IMAGE,
  MediaPurpose.DEAL_IMAGE,
  MediaPurpose.POST_IMAGE,
  MediaPurpose.VIDEO_THUMBNAIL,
  MediaPurpose.STAFF_AVATAR,
];

const VIDEO_EXT_BY_MIME: Record<VideoContentType, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private readonly s3: S3Client;
  private readonly bucket: string;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
  ) {
    this.bucket = config.get('S3_BUCKET', { infer: true });
    this.s3 = new S3Client({
      region: config.get('S3_REGION', { infer: true }),
      endpoint: config.get('S3_ENDPOINT', { infer: true }) || undefined,
      forcePathStyle: config.get('S3_FORCE_PATH_STYLE', { infer: true }),
      credentials: {
        accessKeyId: config.get('S3_ACCESS_KEY_ID', { infer: true }),
        secretAccessKey: config.get('S3_SECRET_ACCESS_KEY', { infer: true }),
      },
    });
  }

  async upload(user: AuthUser, purpose: MediaPurpose, file?: Express.Multer.File) {
    if (purpose === MediaPurpose.POST_VIDEO) {
      throw new BadRequestException('Use POST /api/v1/media/presigned-url for videos');
    }
    if (!file?.buffer?.length) {
      throw new BadRequestException('Image file is required (field name: file)');
    }
    if (OWNER_PURPOSES.includes(purpose) && user.role !== Role.OWNER) {
      throw new ForbiddenException('Not allowed for this account');
    }
    if (purpose === MediaPurpose.CATEGORY_IMAGE && user.role !== Role.ADMIN) {
      throw new ForbiddenException('Not allowed for this account');
    }

    const pending = await this.prisma.mediaAsset.count({ where: { ownerId: user.id, usedBy: null } });
    if (pending >= MAX_PENDING_UPLOADS) {
      throw new HttpException(
        'Too many unused uploads. Use or remove some first.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const processed = await this.process(file.buffer, purpose);
    const key = `${purpose.toLowerCase()}/${user.id}/${randomUUID()}.webp`;

    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: processed.data,
        ContentType: 'image/webp',
        CacheControl: IMMUTABLE_CACHE_CONTROL,
      }),
    );

    const asset = await this.prisma.mediaAsset.create({
      data: {
        ownerId: user.id,
        purpose,
        key,
        mimeType: 'image/webp',
        width: processed.width,
        height: processed.height,
        sizeBytes: processed.data.length,
        confirmedAt: new Date(),
      },
    });

    return { id: asset.id, url: mediaUrl(asset.key), width: asset.width, height: asset.height };
  }

  async createVideoPresignedUpload(user: AuthUser, dto: PresignedUploadDto) {
    if (user.role !== Role.OWNER) {
      throw new ForbiddenException('Not allowed for this account');
    }

    const pending = await this.prisma.mediaAsset.count({ where: { ownerId: user.id, usedBy: null } });
    if (pending >= MAX_PENDING_UPLOADS) {
      throw new HttpException(
        'Too many unused uploads. Use or remove some first.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const ext = VIDEO_EXT_BY_MIME[dto.contentType];
    const key = `post_video/${user.id}/${randomUUID()}.${ext}`;

    const cmd = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: dto.contentType,
      ContentLength: dto.sizeBytes,
      CacheControl: IMMUTABLE_CACHE_CONTROL,
    });

    const uploadUrl = await getSignedUrl(this.s3, cmd, {
      expiresIn: PRESIGNED_UPLOAD_EXPIRES_SECONDS,
    });

    const asset = await this.prisma.mediaAsset.create({
      data: {
        ownerId: user.id,
        purpose: MediaPurpose.POST_VIDEO,
        key,
        mimeType: dto.contentType,
        width: dto.width ?? 0,
        height: dto.height ?? 0,
        sizeBytes: dto.sizeBytes,
        durationSec: dto.durationSec ?? null,
        confirmedAt: null,
      },
    });

    return {
      id: asset.id,
      uploadUrl,
      method: 'PUT' as const,
      expiresInSeconds: PRESIGNED_UPLOAD_EXPIRES_SECONDS,
      requiredHeaders: {
        'Content-Type': dto.contentType,
        'Cache-Control': IMMUTABLE_CACHE_CONTROL,
      },
      publicUrl: mediaUrl(asset.key),
    };
  }

  async confirmUpload(user: AuthUser, mediaId: string) {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id: mediaId } });
    if (!asset) {
      throw new NotFoundException({
        code: 'MEDIA_NOT_FOUND',
        message: 'Media asset not found',
      });
    }
    if (asset.ownerId !== user.id) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this media asset',
      });
    }

    if (asset.confirmedAt) {
      return {
        id: asset.id,
        confirmed: true,
        url: mediaUrl(asset.key),
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        durationSec: asset.durationSec,
      };
    }

    let head;
    try {
      head = await this.s3.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: asset.key,
        }),
      );
    } catch {
      throw new BadRequestException({
        code: 'MEDIA_NOT_UPLOADED',
        message: 'File has not been uploaded to storage yet',
      });
    }

    const actualSize = head.ContentLength ?? asset.sizeBytes;
    if (actualSize <= 0 || actualSize > MAX_VIDEO_SIZE_BYTES) {
      await this.deleteKeys([asset.key]);
      throw new BadRequestException({
        code: 'INVALID_MEDIA_SIZE',
        message: 'Uploaded video exceeds the maximum allowed size of 50 MB',
      });
    }

    const normalizedContentType = (head.ContentType ?? asset.mimeType)
      .split(';')[0]
      .trim()
      .toLowerCase();

    if (
      asset.purpose === MediaPurpose.POST_VIDEO &&
      !ALLOWED_VIDEO_CONTENT_TYPES.includes(normalizedContentType as VideoContentType)
    ) {
      await this.deleteKeys([asset.key]);
      throw new BadRequestException({
        code: 'INVALID_MEDIA_TYPE',
        message: 'Uploaded file does not have a valid video content type',
      });
    }

    if (asset.purpose === MediaPurpose.POST_VIDEO) {
      let headerBytes: Buffer;
      try {
        const obj = await this.s3.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: asset.key,
            Range: 'bytes=0-31',
          }),
        );
        headerBytes = await this.readS3BodyBytes(obj.Body);
      } catch {
        await this.deleteKeys([asset.key]);
        throw new BadRequestException({
          code: 'INVALID_MEDIA_CONTENT',
          message: 'Uploaded file content does not match the declared video format',
        });
      }

      if (!this.hasValidVideoMagicBytes(headerBytes, normalizedContentType as VideoContentType)) {
        await this.deleteKeys([asset.key]);
        throw new BadRequestException({
          code: 'INVALID_MEDIA_CONTENT',
          message: 'Uploaded file content does not match the declared video format',
        });
      }
    }

    const updated = await this.prisma.mediaAsset.update({
      where: { id: asset.id },
      data: {
        confirmedAt: new Date(),
        sizeBytes: actualSize,
        mimeType: normalizedContentType,
      },
    });

    return {
      id: updated.id,
      confirmed: true,
      url: mediaUrl(updated.key),
      mimeType: updated.mimeType,
      sizeBytes: updated.sizeBytes,
      durationSec: updated.durationSec,
    };
  }

  /**
   * Images ko kisi cheez (avatar, branch...) se jodta hai. Sirf apni, sahi purpose ki,
   * aur kisi aur jagah na lagi hui image allow hoti hai. Transaction ke andar chalao.
   */
  async claim(
    tx: Prisma.TransactionClient,
    p: { ids: string[]; ownerId: string; purpose: MediaPurpose | MediaPurpose[]; usedBy: string },
  ): Promise<MediaAsset[]> {
    const ids = [...new Set(p.ids)];
    if (!ids.length) return [];

    const allowedPurposes = Array.isArray(p.purpose) ? p.purpose : [p.purpose];
    const assets = await tx.mediaAsset.findMany({ where: { id: { in: ids } } });

    if (assets.length !== ids.length) throw new BadRequestException('One or more images were not found');
    for (const a of assets) {
      if (a.ownerId !== p.ownerId || !allowedPurposes.includes(a.purpose)) {
        throw new BadRequestException('Invalid image');
      }
      if (!a.confirmedAt) {
        throw new BadRequestException({
          code: 'MEDIA_NOT_CONFIRMED',
          message: 'Media upload must be confirmed before use',
        });
      }
      if (a.usedBy && a.usedBy !== p.usedBy) {
        throw new BadRequestException('Image is already in use');
      }
    }

    await tx.mediaAsset.updateMany({ where: { id: { in: ids } }, data: { usedBy: p.usedBy } });
    return assets;
  }

  /** Hata di gayi images ko "unused" kar deta hai (cleanup job baad me inhe delete karega). */
  async release(tx: Prisma.TransactionClient, ids: string[]): Promise<void> {
    if (!ids.length) return;
    await tx.mediaAsset.updateMany({ where: { id: { in: ids } }, data: { usedBy: null } });
  }

  async setAvatar(userId: string, assetId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.user.findUnique({ where: { id: userId }, select: { avatarId: true } });

      await this.claim(tx, {
        ids: [assetId],
        ownerId: userId,
        purpose: MediaPurpose.AVATAR,
        usedBy: `USER:${userId}`,
      });
      await tx.user.update({ where: { id: userId }, data: { avatarId: assetId } });

      if (current?.avatarId && current.avatarId !== assetId) {
        await this.release(tx, [current.avatarId]);
      }
    });
  }

  async removeAvatar(userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.user.findUnique({ where: { id: userId }, select: { avatarId: true } });
      await tx.user.update({ where: { id: userId }, data: { avatarId: null } });
      if (current?.avatarId) {
        await this.release(tx, [current.avatarId]);
      }
    });
  }

  /** Best-effort S3 object deletion (used when deleting accounts or cleaning up unused media). */
  async deleteKeys(keys: string[]): Promise<void> {
    if (!keys.length) return;
    for (let i = 0; i < keys.length; i += S3_DELETE_BATCH_SIZE) {
      const batch = keys.slice(i, i + S3_DELETE_BATCH_SIZE);
      try {
        await this.s3.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Best-effort S3 cleanup failed for ${batch.length} object(s): ${msg}`);
      }
    }
  }

  private async readS3BodyBytes(body: unknown): Promise<Buffer> {
    if (!body) return Buffer.alloc(0);
    if (Buffer.isBuffer(body)) return body;
    if (body instanceof Uint8Array) return Buffer.from(body);

    const streamable = body as {
      transformToByteArray?: () => Promise<Uint8Array>;
      [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | Buffer | string>;
    };

    if (typeof streamable.transformToByteArray === 'function') {
      const bytes = await streamable.transformToByteArray();
      return Buffer.from(bytes);
    }

    if (typeof streamable[Symbol.asyncIterator] === 'function') {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of streamable as AsyncIterable<Uint8Array | Buffer | string>) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(buf);
        total += buf.length;
        if (total >= 32) break;
      }
      return Buffer.concat(chunks);
    }

    return Buffer.alloc(0);
  }

  private hasValidVideoMagicBytes(bytes: Buffer, contentType: VideoContentType): boolean {
    if (contentType === 'video/webm') {
      return (
        bytes.length >= 4 &&
        bytes[0] === 0x1a &&
        bytes[1] === 0x45 &&
        bytes[2] === 0xdf &&
        bytes[3] === 0xa3
      );
    }

    if (bytes.length < 8) {
      return false;
    }

    const boxType = bytes.subarray(4, 8).toString('ascii');
    if (contentType === 'video/mp4') {
      return boxType === 'ftyp';
    }
    if (contentType === 'video/quicktime') {
      return ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(boxType);
    }

    return false;
  }

  /** Image ko asli check karke WebP me convert karta hai (EXIF/GPS wagera hat jata hai). */
  private async process(buffer: Buffer, purpose: ImageMediaPurpose) {
    const profile = PROFILES[purpose];
    try {
      const input = sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' });
      const meta = await input.metadata();
      if (!meta.format || !ALLOWED_FORMATS.includes(meta.format)) throw new Error('unsupported format');

      const { data, info } = await input
        .rotate() // EXIF orientation lagao, phir metadata hata do
        .resize({ width: profile.size, height: profile.size, fit: profile.fit, withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer({ resolveWithObject: true });

      return { data, width: info.width, height: info.height };
    } catch {
      throw new BadRequestException('Invalid or unsupported image (use JPEG, PNG or WebP)');
    }
  }
}
