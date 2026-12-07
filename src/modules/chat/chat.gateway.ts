import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Role, UserStatus } from '@prisma/client';
import { Server, Socket } from 'socket.io';
import { Env } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

interface SocketAuthUser {
  id: string;
  role: Role;
  sessionId: string;
}

@WebSocketGateway({
  namespace: '/chat',
  cors: { origin: true, credentials: true },
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(ChatGateway.name);
  private readonly jwtAccessSecret: string;

  @WebSocketServer()
  server?: Server;

  constructor(
    config: ConfigService<Env, true>,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {
    this.jwtAccessSecret = config.get('JWT_ACCESS_SECRET', { infer: true });
  }

  async handleConnection(client: Socket) {
    try {
      const token = this.extractBearerToken(client);
      if (!token) {
        client.disconnect(true);
        return;
      }

      const payload = await this.jwt.verifyAsync<JwtPayload>(token, {
        secret: this.jwtAccessSecret,
        algorithms: ['HS256'],
      });

      if (
        !payload?.sub ||
        !payload?.sid ||
        (payload.role !== Role.CUSTOMER && payload.role !== Role.OWNER)
      ) {
        client.disconnect(true);
        return;
      }

      const session = await this.prisma.session.findUnique({
        where: { id: payload.sid },
        select: {
          userId: true,
          revokedAt: true,
          expiresAt: true,
          user: { select: { status: true, role: true } },
        },
      });

      if (
        !session ||
        session.userId !== payload.sub ||
        session.revokedAt !== null ||
        session.expiresAt < new Date() ||
        session.user.status !== UserStatus.ACTIVE ||
        session.user.role !== payload.role
      ) {
        client.disconnect(true);
        return;
      }

      const user: SocketAuthUser = {
        id: payload.sub,
        role: payload.role,
        sessionId: payload.sid,
      };
      client.data.user = user;
      await client.join(`user:${user.id}`);
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    const user = client.data?.user as SocketAuthUser | undefined;
    if (user) {
      this.logger.debug(`Chat socket disconnected for user ${user.id}`);
    }
  }

  @SubscribeMessage('chat:typing')
  async handleTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { conversationId?: string; isTyping?: boolean },
  ) {
    const user = client.data?.user as SocketAuthUser | undefined;
    if (!user || !payload || typeof payload.conversationId !== 'string') {
      return;
    }

    const isTyping = Boolean(payload.isTyping);
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: payload.conversationId },
      select: {
        id: true,
        customerId: true,
        brand: { select: { ownerId: true } },
      },
    });

    if (!conversation) return;

    const isCustomer = conversation.customerId === user.id;
    const isOwner = conversation.brand.ownerId === user.id;
    if (!isCustomer && !isOwner) return;

    const peerId = isCustomer ? conversation.brand.ownerId : conversation.customerId;
    this.emitToUser(peerId, 'chat:typing', {
      conversationId: conversation.id,
      userId: user.id,
      isTyping,
    });
  }

  emitToUser(userId: string, event: string, payload: unknown): void {
    if (!this.server) return;
    try {
      this.server.to(`user:${userId}`).emit(event, payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to emit socket event ${event} to user ${userId}: ${msg}`);
    }
  }

  private extractBearerToken(client: Socket): string | null {
    const authToken = client.handshake.auth?.token;
    if (typeof authToken === 'string' && authToken.trim()) {
      return authToken.replace(/^Bearer\s+/i, '').trim() || null;
    }

    const headerAuth = client.handshake.headers?.authorization;
    if (typeof headerAuth === 'string' && headerAuth.trim()) {
      return headerAuth.replace(/^Bearer\s+/i, '').trim() || null;
    }

    return null;
  }
}
