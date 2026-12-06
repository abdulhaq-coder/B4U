import { Module } from '@nestjs/common';
import { ClientsService } from './clients.service';
import { OwnerClientsController } from './owner-clients.controller';

@Module({
  controllers: [OwnerClientsController],
  providers: [ClientsService],
  exports: [ClientsService],
})
export class ClientsModule {}
