import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { LegalDocumentType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateLegalDocumentDto } from './dto/update-legal-document.dto';

const SLUG_TO_TYPE: Record<string, LegalDocumentType> = {
  'privacy-policy': LegalDocumentType.PRIVACY_POLICY,
  'terms-of-service': LegalDocumentType.TERMS_OF_SERVICE,
};

@Injectable()
export class LegalService {
  constructor(private readonly prisma: PrismaService) {}

  async listPublic() {
    const documents = await this.prisma.legalDocument.findMany({
      select: {
        type: true,
        slug: true,
        title: true,
        version: true,
        effectiveDate: true,
        updatedAt: true,
      },
      orderBy: { type: 'asc' },
    });

    return { documents };
  }

  async getByType(type: LegalDocumentType) {
    const document = await this.prisma.legalDocument.findUnique({
      where: { type },
      select: {
        id: true,
        type: true,
        slug: true,
        title: true,
        version: true,
        effectiveDate: true,
        updatedAt: true,
        content: true,
      },
    });

    if (!document) {
      throw new NotFoundException({
        code: 'LEGAL_DOCUMENT_NOT_FOUND',
        message: 'Legal document not found',
      });
    }

    return document;
  }

  async upsertBySlug(slug: string, dto: UpdateLegalDocumentDto, adminId: string) {
    const normalizedSlug = slug.trim().toLowerCase();
    const type = SLUG_TO_TYPE[normalizedSlug];

    if (!type) {
      throw new BadRequestException({
        code: 'INVALID_LEGAL_DOCUMENT',
        message: 'Invalid legal document slug. Allowed values: privacy-policy, terms-of-service',
      });
    }

    let parsedEffectiveDate: Date | undefined;
    if (dto.effectiveDate !== undefined) {
      parsedEffectiveDate = new Date(dto.effectiveDate);
      if (Number.isNaN(parsedEffectiveDate.getTime())) {
        throw new BadRequestException({
          code: 'INVALID_EFFECTIVE_DATE',
          message: 'effectiveDate must be a valid ISO-8601 date string',
        });
      }
    }

    return this.prisma.legalDocument.upsert({
      where: { type },
      create: {
        type,
        slug: normalizedSlug,
        title: dto.title,
        version: dto.version,
        content: dto.content,
        effectiveDate: parsedEffectiveDate ?? new Date(),
        updatedById: adminId,
      },
      update: {
        title: dto.title,
        version: dto.version,
        content: dto.content,
        ...(parsedEffectiveDate ? { effectiveDate: parsedEffectiveDate } : {}),
        updatedById: adminId,
      },
      select: {
        id: true,
        type: true,
        slug: true,
        title: true,
        version: true,
        effectiveDate: true,
        updatedById: true,
        createdAt: true,
        updatedAt: true,
        content: true,
      },
    });
  }
}
