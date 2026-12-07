import { MediaPurpose, Prisma } from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';
import { formatSalonAudience } from '../../common/utils/salon-audience.util';

export const POST_INCLUDE = {
  branch: {
    select: {
      id: true,
      name: true,
      type: true,
      status: true,
      latitude: true,
      longitude: true,
      city: { select: { id: true, name: true, province: true } },
      brand: {
        select: {
          id: true,
          ownerId: true,
          name: true,
          verifiedAt: true,
          logo: { select: { key: true } },
        },
      },
    },
  },
  author: {
    select: {
      id: true,
      fullName: true,
      avatar: { select: { key: true } },
    },
  },
  category: {
    select: { id: true, name: true, slug: true, icon: true },
  },
  subcategory: {
    select: { id: true, name: true, slug: true, icon: true },
  },
  service: {
    select: { id: true, name: true, price: true, discountPercent: true },
  },
  deal: {
    select: { id: true, name: true, discountedPrice: true },
  },
  staff: {
    select: {
      id: true,
      fullName: true,
      title: true,
      avatar: { select: { key: true } },
    },
  },
  media: {
    orderBy: { sortOrder: 'asc' as const },
    include: {
      media: {
        select: {
          id: true,
          purpose: true,
          key: true,
          mimeType: true,
          width: true,
          height: true,
          sizeBytes: true,
          durationSec: true,
        },
      },
      thumbnail: {
        select: {
          id: true,
          key: true,
          width: true,
          height: true,
        },
      },
    },
  },
} as const satisfies Prisma.PostInclude;

export type PostWithDetails = Prisma.PostGetPayload<{ include: typeof POST_INCLUDE }>;

export interface PostViewerContext {
  viewerId?: string;
  likedIds?: ReadonlySet<string>;
  savedIds?: ReadonlySet<string>;
  distanceKm?: number | null;
}

export function mapPostResponse(post: PostWithDetails, ctx: PostViewerContext = {}) {
  const brandName = post.branch.brand.name;
  const displayName = post.branch.name ? `${brandName} – ${post.branch.name}` : brandName;
  const viewerId = ctx.viewerId;

  return {
    id: post.id,
    caption: post.caption,
    status: post.status,
    hiddenReason: post.hiddenReason,
    branch: {
      id: post.branch.id,
      name: post.branch.name,
      displayName,
      ...formatSalonAudience(post.branch.type),
      status: post.branch.status,
      distanceKm: ctx.distanceKm ?? null,
      city: post.branch.city,
      brand: {
        id: post.branch.brand.id,
        name: brandName,
        logoUrl: post.branch.brand.logo ? mediaUrl(post.branch.brand.logo.key) : null,
        verifiedAt: post.branch.brand.verifiedAt,
      },
    },
    author: {
      id: post.author.id,
      fullName: post.author.fullName,
      avatarUrl: post.author.avatar ? mediaUrl(post.author.avatar.key) : null,
    },
    category: post.category,
    subcategory: post.subcategory,
    service: post.service,
    deal: post.deal,
    staffId: post.staffId,
    taggedStylistName: post.taggedStylistName,
    taggedStylistRole: post.taggedStylistRole,
    stylist:
      post.staff || post.taggedStylistName || post.taggedStylistRole
        ? {
            id: post.staff?.id ?? post.staffId,
            fullName: post.taggedStylistName ?? post.staff?.fullName ?? null,
            role: post.taggedStylistRole ?? post.staff?.title ?? null,
            avatarUrl: post.staff?.avatar ? mediaUrl(post.staff.avatar.key) : null,
          }
        : null,
    media: post.media.map((item) => ({
      id: item.media.id,
      type: item.media.purpose === MediaPurpose.POST_VIDEO ? ('VIDEO' as const) : ('IMAGE' as const),
      url: mediaUrl(item.media.key),
      mimeType: item.media.mimeType,
      width: item.media.width,
      height: item.media.height,
      sizeBytes: item.media.sizeBytes,
      durationSec: item.media.durationSec,
      sortOrder: item.sortOrder,
      thumbnail: item.thumbnail
        ? {
            id: item.thumbnail.id,
            url: mediaUrl(item.thumbnail.key),
            width: item.thumbnail.width,
            height: item.thumbnail.height,
          }
        : null,
    })),
    likesCount: post.likesCount,
    savesCount: post.savesCount,
    viewsCount: post.viewsCount,
    trendingScore: post.trendingScore,
    viewer: {
      isLiked: viewerId ? (ctx.likedIds?.has(post.id) ?? false) : false,
      isSaved: viewerId ? (ctx.savedIds?.has(post.id) ?? false) : false,
      isMine: viewerId
        ? post.authorId === viewerId || post.branch.brand.ownerId === viewerId
        : false,
    },
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
  };
}
