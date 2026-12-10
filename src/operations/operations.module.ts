import { Module } from '@nestjs/common';
import {
  RiderController,
  MerchantSettlementsController,
  InternalRiderController,
} from './operations.controller';
import { OperationsService } from './operations.service';
import { InternalSecretGuard } from '../internal-events/internal-secret.guard';

@Module({
  controllers: [
    RiderController,
    MerchantSettlementsController,
    InternalRiderController,
  ],
  providers: [OperationsService, InternalSecretGuard],
})
export class OperationsModule {}
