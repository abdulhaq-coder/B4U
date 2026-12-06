import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MediaPurpose, Prisma, SalonType } from '@prisma/client';
import { randomUUID } from 'crypto';
import { mediaUrl } from '../../common/utils/media-url.util';
import { PrismaService } from '../../prisma/prisma.service';
import { MediaService } from '../media/media.service';
import { CreateCategoryDto } from './dto/create-category.dto';
import {
  AdminListCategoriesQueryDto,
  ListCategoriesQueryDto,
} from './dto/list-categories-query.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';

type CategoryWithImage = Prisma.ServiceCategoryGetPayload<{
  include: { image: { select: { key: true } } };
}>;

function slugify(value: string): string {
  const base = value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90);
  return base || 'category';
}

function resolveGenderFilter(
  genderScope?: SalonType,
  includeUnisex?: boolean,
): SalonType[] | undefined {
  if (!genderScope) return undefined;
  if (genderScope === SalonType.UNISEX) return [SalonType.UNISEX];
  if (includeUnisex === false) return [genderScope];
  return [genderScope, SalonType.UNISEX];
}

function mapCategory(cat: CategoryWithImage, includeAdminFields: boolean) {
  const base = {
    id: cat.id,
    name: cat.name,
    slug: cat.slug,
    description: cat.description,
    icon: cat.icon,
    imageUrl: cat.image ? mediaUrl(cat.image.key) : null,
    genderScope: cat.genderScope,
    parentId: cat.parentId,
    sortOrder: cat.sortOrder,
  };

  if (!includeAdminFields) return base;

  return {
    ...base,
    imageId: cat.imageId,
    isActive: cat.isActive,
    createdAt: cat.createdAt,
    updatedAt: cat.updatedAt,
  };
}

@Injectable()
export class CategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
  ) {}

  async listPublic(query: ListCategoriesQueryDto) {
    return this.listCategories(query, false);
  }

  async listAdmin(query: AdminListCategoriesQueryDto) {
    return this.listCategories(query, true);
  }

  async getById(id: string) {
    const category = await this.prisma.serviceCategory.findFirst({
      where: { id, isActive: true },
      include: {
        image: { select: { key: true } },
        parent: { include: { image: { select: { key: true } } } },
        children: {
          where: { isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          include: { image: { select: { key: true } } },
        },
      },
    });

    if (!category || !category.isActive || (category.parent && !category.parent.isActive)) {
      throw new NotFoundException({
        code: 'CATEGORY_NOT_FOUND',
        message: 'Category not found',
      });
    }

    return {
      ...mapCategory(category, false),
      parent:
        category.parent && category.parent.isActive
          ? {
              id: category.parent.id,
              name: category.parent.name,
              slug: category.parent.slug,
              icon: category.parent.icon,
              imageUrl: category.parent.image ? mediaUrl(category.parent.image.key) : null,
              genderScope: category.parent.genderScope,
            }
          : null,
      children: category.children.map((child) => mapCategory(child, false)),
    };
  }

  async create(adminId: string, dto: CreateCategoryDto) {
    let parent: { id: string; slug: string; parentId: string | null; genderScope: SalonType } | null =
      null;

    if (dto.parentId) {
      parent = await this.prisma.serviceCategory.findUnique({
        where: { id: dto.parentId },
        select: { id: true, slug: true, parentId: true, genderScope: true },
      });

      if (!parent) {
        throw new NotFoundException({
          code: 'PARENT_CATEGORY_NOT_FOUND',
          message: 'Parent category not found',
        });
      }

      if (parent.parentId !== null) {
        throw new BadRequestException({
          code: 'MAX_CATEGORY_DEPTH',
          message: 'Subcategories cannot have nested children (maximum depth is 2 levels)',
        });
      }
    }

    await this.ensureUniqueName(dto.name, dto.parentId ?? null);

    const slug = dto.slug
      ? await this.ensureUniqueCustomSlug(dto.slug)
      : await this.generateUniqueSlug(dto.name, parent?.slug);

    const genderScope = dto.genderScope ?? parent?.genderScope ?? SalonType.UNISEX;
    const categoryId = randomUUID();

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        if (dto.imageId) {
          await this.media.claim(tx, {
            ids: [dto.imageId],
            ownerId: adminId,
            purpose: MediaPurpose.CATEGORY_IMAGE,
            usedBy: `CATEGORY:${categoryId}`,
          });
        }

        return tx.serviceCategory.create({
          data: {
            id: categoryId,
            name: dto.name,
            slug,
            description: dto.description || null,
            icon: dto.icon || null,
            genderScope,
            parentId: dto.parentId ?? null,
            imageId: dto.imageId ?? null,
            sortOrder: dto.sortOrder ?? 0,
            isActive: dto.isActive ?? true,
          },
          include: { image: { select: { key: true } } },
        });
      });

      return mapCategory(created, true);
    } catch (err) {
      this.rethrowUniqueSlugError(err);
      throw err;
    }
  }

  async update(adminId: string, id: string, dto: UpdateCategoryDto) {
    const existing = await this.prisma.serviceCategory.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            children: true,
            postsAsCategory: true,
            postsAsSubcategory: true,
            servicesAsCategory: true,
            servicesAsSubcategory: true,
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'CATEGORY_NOT_FOUND',
        message: 'Category not found',
      });
    }

    const nextParentId = dto.parentId !== undefined ? dto.parentId : existing.parentId;

    if (dto.parentId !== undefined && dto.parentId !== existing.parentId) {
      if (dto.parentId === id) {
        throw new BadRequestException({
          code: 'INVALID_PARENT',
          message: 'A category cannot be its own parent',
        });
      }

      if (
        existing.parentId === null &&
        dto.parentId !== null &&
        (existing._count.postsAsCategory > 0 || existing._count.servicesAsCategory > 0)
      ) {
        throw new ConflictException({
          code: 'CATEGORY_IN_USE',
          message: 'Cannot convert a root category referenced by posts or services into a subcategory',
        });
      }

      if (
        existing.parentId !== null &&
        (existing._count.postsAsSubcategory > 0 || existing._count.servicesAsSubcategory > 0)
      ) {
        throw new ConflictException({
          code: 'CATEGORY_IN_USE',
          message: 'Cannot move a subcategory referenced by posts or services to a different parent',
        });
      }

      if (dto.parentId !== null) {
        if (existing._count.children > 0) {
          throw new BadRequestException({
            code: 'MAX_CATEGORY_DEPTH',
            message: 'Cannot move a category that has subcategories under another parent',
          });
        }

        const newParent = await this.prisma.serviceCategory.findUnique({
          where: { id: dto.parentId },
          select: { id: true, parentId: true },
        });

        if (!newParent) {
          throw new NotFoundException({
            code: 'PARENT_CATEGORY_NOT_FOUND',
            message: 'Parent category not found',
          });
        }

        if (newParent.parentId !== null) {
          throw new BadRequestException({
            code: 'MAX_CATEGORY_DEPTH',
            message: 'Subcategories cannot have nested children (maximum depth is 2 levels)',
          });
        }
      }
    }

    const nextName = dto.name ?? existing.name;
    if (dto.name !== undefined || dto.parentId !== undefined) {
      await this.ensureUniqueName(nextName, nextParentId, id);
    }

    if (dto.slug !== undefined && dto.slug !== existing.slug) {
      await this.ensureUniqueCustomSlug(dto.slug, id);
    }

    const data: Prisma.ServiceCategoryUncheckedUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.slug !== undefined) data.slug = dto.slug;
    if (dto.description !== undefined) {
      data.description = dto.description === '' ? null : dto.description;
    }
    if (dto.icon !== undefined) {
      data.icon = dto.icon === '' ? null : dto.icon;
    }
    if (dto.genderScope !== undefined) data.genderScope = dto.genderScope;
    if (dto.parentId !== undefined) data.parentId = dto.parentId;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;

    const imageChanged = dto.imageId !== undefined && dto.imageId !== existing.imageId;
    if (imageChanged) {
      data.imageId = dto.imageId;
    }

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        if (imageChanged && dto.imageId) {
          await this.media.claim(tx, {
            ids: [dto.imageId],
            ownerId: adminId,
            purpose: MediaPurpose.CATEGORY_IMAGE,
            usedBy: `CATEGORY:${id}`,
          });
        }

        const saved = await tx.serviceCategory.update({
          where: { id },
          data,
          include: { image: { select: { key: true } } },
        });

        if (imageChanged && existing.imageId) {
          await this.media.release(tx, [existing.imageId]);
        }

        return saved;
      });

      return mapCategory(updated, true);
    } catch (err) {
      this.rethrowUniqueSlugError(err);
      throw err;
    }
  }

  async remove(id: string) {
    const existing = await this.prisma.serviceCategory.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            children: true,
            postsAsCategory: true,
            postsAsSubcategory: true,
            servicesAsCategory: true,
            servicesAsSubcategory: true,
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'CATEGORY_NOT_FOUND',
        message: 'Category not found',
      });
    }

    if (existing._count.children > 0) {
      throw new ConflictException({
        code: 'CATEGORY_HAS_CHILDREN',
        message:
          'Cannot delete a category that has subcategories. Delete or reassign subcategories first, or deactivate it with isActive: false.',
      });
    }

    if (
      existing._count.postsAsCategory > 0 ||
      existing._count.postsAsSubcategory > 0 ||
      existing._count.servicesAsCategory > 0 ||
      existing._count.servicesAsSubcategory > 0
    ) {
      throw new ConflictException({
        code: 'CATEGORY_IN_USE',
        message:
          'Cannot delete a category that is referenced by existing posts or services. Deactivate it with isActive: false instead.',
      });
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.serviceCategory.delete({ where: { id } });
        if (existing.imageId) {
          await this.media.release(tx, [existing.imageId]);
        }
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
        throw new ConflictException({
          code: 'CATEGORY_IN_USE',
          message:
            'Cannot delete a category that is referenced by existing posts or services. Deactivate it with isActive: false instead.',
        });
      }
      throw err;
    }

    return {
      message: 'Category deleted successfully',
      id,
    };
  }

  private async listCategories(query: AdminListCategoriesQueryDto, isAdmin: boolean) {
    const onlyActive = isAdmin ? query.includeInactive === false : true;
    const allowedGenders = resolveGenderFilter(query.genderScope, query.includeUnisex);
    const search = query.search?.trim() || undefined;
    const useTree = query.parentId ? false : query.tree !== false;

    if (!useTree) {
      const rows = await this.prisma.serviceCategory.findMany({
        where: {
          ...(onlyActive
            ? {
                isActive: true,
                AND: [{ OR: [{ parentId: null }, { parent: { isActive: true } }] }],
              }
            : {}),
          ...(allowedGenders ? { genderScope: { in: allowedGenders } } : {}),
          ...(query.parentId ? { parentId: query.parentId } : {}),
          ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        include: { image: { select: { key: true } } },
      });

      return {
        total: rows.length,
        data: rows.map((row) => mapCategory(row, isAdmin)),
      };
    }

    const parents = await this.prisma.serviceCategory.findMany({
      where: {
        parentId: null,
        ...(onlyActive ? { isActive: true } : {}),
        ...(allowedGenders ? { genderScope: { in: allowedGenders } } : {}),
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        image: { select: { key: true } },
        children: {
          where: {
            ...(onlyActive ? { isActive: true } : {}),
            ...(allowedGenders ? { genderScope: { in: allowedGenders } } : {}),
          },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          include: { image: { select: { key: true } } },
        },
      },
    });

    const filteredParents = search
      ? parents
          .map((parent) => {
            const term = search.toLowerCase();
            const parentMatches = parent.name.toLowerCase().includes(term);
            if (parentMatches) return parent;

            const matchingChildren = parent.children.filter((child) =>
              child.name.toLowerCase().includes(term),
            );
            if (matchingChildren.length > 0) {
              return { ...parent, children: matchingChildren };
            }
            return null;
          })
          .filter((item): item is NonNullable<typeof item> => item !== null)
      : parents;

    const totalSubcategories = filteredParents.reduce(
      (sum, parent) => sum + parent.children.length,
      0,
    );

    return {
      totalParents: filteredParents.length,
      totalSubcategories,
      data: filteredParents.map((parent) => ({
        ...mapCategory(parent, isAdmin),
        children: parent.children.map((child) => mapCategory(child, isAdmin)),
      })),
    };
  }

  private async ensureUniqueName(name: string, parentId: string | null, excludeId?: string) {
    const duplicate = await this.prisma.serviceCategory.findFirst({
      where: {
        parentId,
        name: { equals: name, mode: 'insensitive' },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    });

    if (duplicate) {
      throw new ConflictException({
        code: 'CATEGORY_ALREADY_EXISTS',
        message: 'A category with this name already exists at this level',
      });
    }
  }

  private async ensureUniqueCustomSlug(slug: string, excludeId?: string): Promise<string> {
    const existing = await this.prisma.serviceCategory.findUnique({
      where: { slug },
      select: { id: true },
    });

    if (existing && existing.id !== excludeId) {
      throw new ConflictException({
        code: 'CATEGORY_SLUG_EXISTS',
        message: 'Category slug already exists',
      });
    }

    return slug;
  }

  private async generateUniqueSlug(name: string, parentSlug?: string): Promise<string> {
    const base = slugify(name);
    const candidates = [base];
    if (parentSlug) {
      candidates.push(`${parentSlug}-${base}`.slice(0, 100).replace(/-+$/g, ''));
    }

    for (const candidate of candidates) {
      const taken = await this.prisma.serviceCategory.findUnique({
        where: { slug: candidate },
        select: { id: true },
      });
      if (!taken) return candidate;
    }

    const prefix = (parentSlug ? `${parentSlug}-${base}` : base).slice(0, 90).replace(/-+$/g, '');
    for (let suffix = 2; suffix < 1000; suffix++) {
      const candidate = `${prefix}-${suffix}`;
      const taken = await this.prisma.serviceCategory.findUnique({
        where: { slug: candidate },
        select: { id: true },
      });
      if (!taken) return candidate;
    }

    return `${prefix.slice(0, 80)}-${randomUUID().slice(0, 8)}`;
  }

  private rethrowUniqueSlugError(err: unknown): void {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const target = Array.isArray(err.meta?.target) ? err.meta.target : [];
      if (target.includes('slug')) {
        throw new ConflictException({
          code: 'CATEGORY_SLUG_EXISTS',
          message: 'Category slug already exists',
        });
      }
    }
  }
}
