import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BranchStatus,
  MediaPurpose,
  NotificationType,
  Prisma,
  Role,
  UserStatus,
} from '@prisma/client';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { mediaUrl } from '../../common/utils/media-url.util';
import { formatSalonAudience } from '../../common/utils/salon-audience.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { ClientsService } from '../clients/clients.service';
import { NotificationsService } from '../notifications/notifications.service';
import { formatBranchDisplayName } from '../staff/staff.mapper';
import { ChatGateway } from './chat.gateway';
import { ListConversationsQueryDto } from './dto/list-conversations-query.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { StartConversationDto } from './dto/start-conversation.dto';

const CONVERSATION_INCLUDE = {
  branch: {
    select: {
      id: true,
      name: true,
      type: true,
      addressLine: true,
      brand: {
        select: {
          id: true,
          name: true,
          ownerId: true,
          logo: { select: { key: true } },
          owner: {
            select: {
              id: true,
              fullName: true,
              role: true,
              avatar: { select: { key: true } },
            },
          },
        },
      },
      images: {
        orderBy: { sortOrder: 'asc' as const },
        take: 1,
        include: { media: { select: { key: true } } },
      },
    },
  },
  customer: {
    select: {
      id: true,
      fullName: true,
      role: true,
      avatar: { select: { key: true } },
    },
  },
} as const satisfies Prisma.ConversationInclude;

type ConversationRow = Prisma.ConversationGetPayload<{ include: typeof CONVERSATION_INCLUDE }>;

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clientsService: ClientsService,
    private readonly notifications: NotificationsService,
    private readonly chatGateway: ChatGateway,
  ) {}

  async startConversation(user: AuthUser, dto: StartConversationDto) {
    let branchId = dto.branchId;
    let brandId: string;
    let customerId: string;

    if (user.role === Role.CUSTOMER) {
      const [branch, customer] = await Promise.all([
        this.prisma.branch.findUnique({
          where: { id: dto.branchId },
          select: { id: true, brandId: true, status: true },
        }),
        this.prisma.user.findUnique({
          where: { id: user.id },
          select: { id: true, phone: true },
        }),
      ]);

      if (!branch || branch.status !== BranchStatus.APPROVED) {
        throw new NotFoundException({
          code: 'SALON_NOT_FOUND',
          message: 'Salon branch not found',
        });
      }

      const isBlocked = await this.clientsService.isCustomerBlockedAtBrand(this.prisma, {
        brandId: branch.brandId,
        customerId: user.id,
        phone: customer?.phone ?? null,
      });
      if (isBlocked) {
        throw new ForbiddenException({
          code: 'CLIENT_BLOCKED_BY_SALON',
          message: 'You are unable to message this salon',
        });
      }

      branchId = branch.id;
      brandId = branch.brandId;
      customerId = user.id;
    } else if (user.role === Role.OWNER) {
      if (!dto.customerId) {
        throw new BadRequestException({
          code: 'CUSTOMER_ID_REQUIRED',
          message: 'customerId is required when starting a conversation as a salon owner',
        });
      }

      const [branch, customer] = await Promise.all([
        this.prisma.branch.findUnique({
          where: { id: dto.branchId },
          select: {
            id: true,
            brandId: true,
            brand: { select: { ownerId: true } },
          },
        }),
        this.prisma.user.findUnique({
          where: { id: dto.customerId },
          select: { id: true, role: true, status: true },
        }),
      ]);

      if (!branch) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch not found',
        });
      }
      if (branch.brand.ownerId !== user.id) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You do not own this branch',
        });
      }
      if (!customer || customer.role !== Role.CUSTOMER || customer.status !== UserStatus.ACTIVE) {
        throw new NotFoundException({
          code: 'CUSTOMER_NOT_FOUND',
          message: 'Active customer account not found',
        });
      }

      branchId = branch.id;
      brandId = branch.brandId;
      customerId = customer.id;
    } else {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Only customers and salon owners can use chat',
      });
    }

    const conversation = await this.prisma.conversation.upsert({
      where: {
        branchId_customerId: {
          branchId,
          customerId,
        },
      },
      create: {
        brandId,
        branchId,
        customerId,
      },
      update: {},
      include: CONVERSATION_INCLUDE,
    });

    return this.mapConversation(conversation, user);
  }

  async listConversations(user: AuthUser, query: ListConversationsQueryDto) {
    let where: Prisma.ConversationWhereInput;

    if (user.role === Role.CUSTOMER) {
      where = {
        customerId: user.id,
        ...(query.branchId ? { branchId: query.branchId } : {}),
      };
    } else if (user.role === Role.OWNER) {
      const brand = await this.prisma.brand.findUnique({
        where: { ownerId: user.id },
        select: { id: true },
      });

      if (!brand) {
        return {
          items: [],
          totalUnreadMessages: 0,
          unreadConversationsCount: 0,
          meta: {
            total: 0,
            page: query.page,
            limit: query.limit,
            totalPages: 0,
          },
        };
      }

      if (query.branchId) {
        const branch = await this.prisma.branch.findUnique({
          where: { id: query.branchId },
          select: { id: true, brandId: true },
        });
        if (!branch) {
          throw new NotFoundException({
            code: 'BRANCH_NOT_FOUND',
            message: 'Branch not found',
          });
        }
        if (branch.brandId !== brand.id) {
          throw new ForbiddenException({
            code: 'FORBIDDEN',
            message: 'You do not own this branch',
          });
        }
      }

      where = {
        brandId: brand.id,
        ...(query.branchId ? { branchId: query.branchId } : {}),
      };
    } else {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Only customers and salon owners can access chat',
      });
    }

    const isCustomer = user.role === Role.CUSTOMER;

    const [total, rows, unreadAgg, unreadConversationsCount] = await Promise.all([
      this.prisma.conversation.count({ where }),
      this.prisma.conversation.findMany({
        where,
        orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { updatedAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: CONVERSATION_INCLUDE,
      }),
      isCustomer
        ? this.prisma.conversation.aggregate({
            where,
            _sum: { customerUnreadCount: true },
          })
        : this.prisma.conversation.aggregate({
            where,
            _sum: { ownerUnreadCount: true },
          }),
      this.prisma.conversation.count({
        where: {
          ...where,
          ...(isCustomer ? { customerUnreadCount: { gt: 0 } } : { ownerUnreadCount: { gt: 0 } }),
        },
      }),
    ]);

    const totalUnreadMessages = isCustomer
      ? ((unreadAgg as { _sum: { customerUnreadCount: number | null } })._sum.customerUnreadCount ?? 0)
      : ((unreadAgg as { _sum: { ownerUnreadCount: number | null } })._sum.ownerUnreadCount ?? 0);

    return {
      items: rows.map((row) => this.mapConversation(row, user)),
      totalUnreadMessages,
      unreadConversationsCount,
      meta: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  async listMessages(user: AuthUser, conversationId: string, query: PaginationQueryDto) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        customerId: true,
        brand: { select: { ownerId: true } },
      },
    });

    if (
      !conversation ||
      (conversation.customerId !== user.id && conversation.brand.ownerId !== user.id)
    ) {
      throw new NotFoundException({
        code: 'CONVERSATION_NOT_FOUND',
        message: 'Conversation not found',
      });
    }

    const where: Prisma.ChatMessageWhereInput = { conversationId: conversation.id };

    const [total, rows] = await this.prisma.$transaction([
      this.prisma.chatMessage.count({ where }),
      this.prisma.chatMessage.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: {
          image: { select: { key: true } },
        },
      }),
    ]);

    return {
      items: rows.map((row) => ({
        id: row.id,
        conversationId: row.conversationId,
        senderId: row.senderId,
        senderRole: row.senderRole,
        text: row.text,
        imageUrl: row.image ? mediaUrl(row.image.key) : null,
        readAt: row.readAt,
        createdAt: row.createdAt,
      })),
      meta: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  async sendMessage(user: AuthUser, conversationId: string, dto: SendMessageDto) {
    const trimmedText = dto.text?.trim() || null;
    if (!trimmedText && !dto.imageId) {
      throw new BadRequestException({
        code: 'MESSAGE_CONTENT_REQUIRED',
        message: 'Provide message text or an imageId',
      });
    }

    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        brandId: true,
        branchId: true,
        customerId: true,
        customer: { select: { id: true, fullName: true, phone: true } },
        branch: {
          select: {
            id: true,
            name: true,
            brand: { select: { id: true, name: true, ownerId: true } },
          },
        },
      },
    });

    const isCustomerSender = conversation?.customerId === user.id;
    const isOwnerSender = conversation?.branch.brand.ownerId === user.id;

    if (!conversation || (!isCustomerSender && !isOwnerSender)) {
      throw new NotFoundException({
        code: 'CONVERSATION_NOT_FOUND',
        message: 'Conversation not found',
      });
    }

    if (isCustomerSender) {
      const isBlocked = await this.clientsService.isCustomerBlockedAtBrand(this.prisma, {
        brandId: conversation.brandId,
        customerId: user.id,
        phone: conversation.customer.phone,
      });
      if (isBlocked) {
        throw new ForbiddenException({
          code: 'CLIENT_BLOCKED_BY_SALON',
          message: 'You are unable to message this salon',
        });
      }
    }

    const now = new Date();
    const preview = trimmedText ? trimmedText.slice(0, 180) : '[Photo]';

    const created = await this.prisma.$transaction(async (tx) => {
      if (dto.imageId) {
        const asset = await tx.mediaAsset.findUnique({
          where: { id: dto.imageId },
          select: {
            id: true,
            ownerId: true,
            purpose: true,
            usedBy: true,
            confirmedAt: true,
          },
        });

        if (
          !asset ||
          asset.ownerId !== user.id ||
          asset.purpose !== MediaPurpose.CHAT_IMAGE ||
          asset.usedBy !== null ||
          !asset.confirmedAt
        ) {
          throw new BadRequestException({
            code: 'INVALID_MEDIA_ASSET',
            message: 'Invalid, already-used, or unconfirmed CHAT_IMAGE media asset',
          });
        }
      }

      const message = await tx.chatMessage.create({
        data: {
          conversationId: conversation.id,
          senderId: user.id,
          senderRole: isCustomerSender ? Role.CUSTOMER : Role.OWNER,
          text: trimmedText,
          imageId: dto.imageId ?? null,
        },
        include: {
          image: { select: { key: true } },
        },
      });

      if (dto.imageId) {
        const claimed = await tx.mediaAsset.updateMany({
          where: {
            id: dto.imageId,
            ownerId: user.id,
            purpose: MediaPurpose.CHAT_IMAGE,
            usedBy: null,
          },
          data: { usedBy: `CHAT:${message.id}` },
        });
        if (claimed.count !== 1) {
          throw new BadRequestException({
            code: 'INVALID_MEDIA_ASSET',
            message: 'Chat image media asset is already in use',
          });
        }
      }

      await tx.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: now,
          lastMessagePreview: preview,
          ...(isCustomerSender
            ? { ownerUnreadCount: { increment: 1 } }
            : { customerUnreadCount: { increment: 1 } }),
        },
      });

      return message;
    });

    const mappedMessage = {
      id: created.id,
      conversationId: created.conversationId,
      senderId: created.senderId,
      senderRole: created.senderRole,
      text: created.text,
      imageUrl: created.image ? mediaUrl(created.image.key) : null,
      readAt: created.readAt,
      createdAt: created.createdAt,
    };

    const recipientId = isCustomerSender
      ? conversation.branch.brand.ownerId
      : conversation.customerId;

    this.chatGateway.emitToUser(recipientId, 'chat:message', {
      conversationId: conversation.id,
      message: mappedMessage,
    });

    const salonDisplayName = formatBranchDisplayName(
      conversation.branch.brand.name,
      conversation.branch.name,
    );
    const senderLabel = isCustomerSender ? conversation.customer.fullName : salonDisplayName;

    await this.notifications.notify({
      userId: recipientId,
      type: NotificationType.CHAT_MESSAGE,
      title: `New message from ${senderLabel}`,
      body: trimmedText ? trimmedText.slice(0, 140) : 'Sent you a photo',
      data: {
        conversationId: conversation.id,
        messageId: created.id,
        branchId: conversation.branchId,
        senderId: user.id,
      },
    });

    return mappedMessage;
  }

  async markConversationRead(user: AuthUser, conversationId: string) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        customerId: true,
        brand: { select: { ownerId: true } },
      },
    });

    const isCustomer = conversation?.customerId === user.id;
    const isOwner = conversation?.brand.ownerId === user.id;

    if (!conversation || (!isCustomer && !isOwner)) {
      throw new NotFoundException({
        code: 'CONVERSATION_NOT_FOUND',
        message: 'Conversation not found',
      });
    }

    const now = new Date();
    const [marked] = await this.prisma.$transaction([
      this.prisma.chatMessage.updateMany({
        where: {
          conversationId: conversation.id,
          senderId: { not: user.id },
          readAt: null,
        },
        data: { readAt: now },
      }),
      this.prisma.conversation.update({
        where: { id: conversation.id },
        data: isCustomer ? { customerUnreadCount: 0 } : { ownerUnreadCount: 0 },
      }),
    ]);

    const peerId = isCustomer ? conversation.brand.ownerId : conversation.customerId;
    this.chatGateway.emitToUser(peerId, 'chat:read', {
      conversationId: conversation.id,
      readByUserId: user.id,
      readAt: now.toISOString(),
      markedCount: marked.count,
    });

    return {
      conversationId: conversation.id,
      markedCount: marked.count,
      readAt: now,
    };
  }

  private mapConversation(row: ConversationRow, viewer: AuthUser) {
    const isCustomer = viewer.id === row.customerId;
    const peer = isCustomer
      ? {
          id: row.branch.brand.owner.id,
          fullName: row.branch.brand.owner.fullName,
          avatarUrl: row.branch.brand.owner.avatar
            ? mediaUrl(row.branch.brand.owner.avatar.key)
            : null,
          role: row.branch.brand.owner.role,
        }
      : {
          id: row.customer.id,
          fullName: row.customer.fullName,
          avatarUrl: row.customer.avatar ? mediaUrl(row.customer.avatar.key) : null,
          role: row.customer.role,
        };

    return {
      id: row.id,
      branch: {
        id: row.branch.id,
        brandId: row.branch.brand.id,
        brandName: row.branch.brand.name,
        branchName: row.branch.name,
        displayName: formatBranchDisplayName(row.branch.brand.name, row.branch.name),
        ...formatSalonAudience(row.branch.type),
        address: row.branch.addressLine,
        logoUrl: row.branch.brand.logo ? mediaUrl(row.branch.brand.logo.key) : null,
        coverUrl: row.branch.images[0] ? mediaUrl(row.branch.images[0].media.key) : null,
      },
      peer,
      lastMessagePreview: row.lastMessagePreview,
      lastMessageAt: row.lastMessageAt,
      unreadCount: isCustomer ? row.customerUnreadCount : row.ownerUnreadCount,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
