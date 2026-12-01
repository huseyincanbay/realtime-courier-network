import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard, ThrottlerStorage } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { pinoOptions } from '@rcn/runtime';
import appConfig from './config';
import { AuthGrpcClient } from './auth-grpc.client';
import { RedisService } from './redis.service';
import { RedisRateLimitStorage } from './rate-limit.storage';
import { ProxyService } from './proxy.service';
import { Upstreams } from './upstreams';
import { JwtMiddleware } from './jwt.middleware';
import { IdempotencyMiddleware } from './idempotency.middleware';
import {
  AuthProxyController,
  OrdersProxyController,
  LocationProxyController,
  HealthController,
} from './proxy.controllers';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig],
      envFilePath: ['.env', '../../.env'],
    }),
    LoggerModule.forRoot(pinoOptions('gateway')),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => [
        { ttl: 60000, limit: config.get('app').rateLimitPerMinute },
      ],
    }),
  ],
  controllers: [
    AuthProxyController,
    OrdersProxyController,
    LocationProxyController,
    HealthController,
  ],
  providers: [
    AuthGrpcClient,
    RedisService,
    Upstreams,
    ProxyService,
    { provide: ThrottlerStorage, useClass: RedisRateLimitStorage },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(JwtMiddleware)
      .forRoutes(OrdersProxyController, LocationProxyController);
    consumer
      .apply(IdempotencyMiddleware)
      .forRoutes(OrdersProxyController, LocationProxyController);
  }
}
