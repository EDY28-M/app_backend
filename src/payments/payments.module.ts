import { Module } from '@nestjs/common';
import {
  PaymentsController,
  InternalPaymentsController,
} from './payments.controller';
import { PaymentsService } from './payments.service';
import { InternalSecretGuard } from '../internal-events/internal-secret.guard';

@Module({
  controllers: [PaymentsController, InternalPaymentsController],
  providers: [PaymentsService, InternalSecretGuard],
})
export class PaymentsModule {}
