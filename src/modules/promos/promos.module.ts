import { Module } from '@nestjs/common';
import { OwnerPromosController } from './owner-promos.controller';
import { PromosService } from './promos.service';
import { PublicPromosController } from './public-promos.controller';

@Module({
  controllers: [OwnerPromosController, PublicPromosController],
  providers: [PromosService],
  exports: [PromosService],
})
export class PromosModule {}
