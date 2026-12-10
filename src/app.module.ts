import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { AddressesModule } from './addresses/addresses.module';
import { StoresModule } from './stores/stores.module';
import { CartsModule } from './carts/carts.module';
import { OrdersModule } from './orders/orders.module';
import { FavoritesModule } from './favorites/favorites.module';
import { LoyaltyModule } from './loyalty/loyalty.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { EventsModule } from './events/events.module';
import { InternalEventsModule } from './internal-events/internal-events.module';
import { PaymentsModule } from './payments/payments.module';
import { OperationsModule } from './operations/operations.module';
import { GeolocationModule } from './geolocation/geolocation.module';
import { NotificationsModule } from './notifications/notifications.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot(),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }]),
    PrismaModule,
    AuthModule,
    UsersModule,
    AddressesModule,
    StoresModule,
    CartsModule,
    OrdersModule,
    FavoritesModule,
    LoyaltyModule,
    NotificationsModule,
    EventsModule,
    InternalEventsModule,
    PaymentsModule,
    OperationsModule,
    GeolocationModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
  ],
})
export class AppModule {}
