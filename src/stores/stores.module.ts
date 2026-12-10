import { Module } from '@nestjs/common';
import { StoresController } from './stores.controller';
import { StoresService } from './stores.service';
import { ProductsController } from './products.controller';

@Module({
  controllers: [StoresController, ProductsController],
  providers: [StoresService],
  exports: [StoresService],
})
export class StoresModule {}
