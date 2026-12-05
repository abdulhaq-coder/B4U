import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { AdminPostsController } from './admin-posts.controller';
import { OwnerPostsController } from './owner-posts.controller';
import { PostsController } from './posts.controller';
import { PostsService } from './posts.service';

@Module({
  imports: [MediaModule],
  controllers: [OwnerPostsController, PostsController, AdminPostsController],
  providers: [PostsService],
  exports: [PostsService],
})
export class PostsModule {}
