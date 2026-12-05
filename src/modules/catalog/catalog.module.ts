import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { CatalogService } from './catalog.service';
import { OwnerDealsController } from './owner-deals.controller';
import { OwnerServicesController } from './owner-services.controller';

@Module({
  imports: [MediaModule],
  controllers: [OwnerServicesController, OwnerDealsController],
  providers: [CatalogService],
  exports: [CatalogService],
})
export class CatalogModule {}
