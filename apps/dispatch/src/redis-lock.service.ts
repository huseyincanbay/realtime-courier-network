import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

const WAITING = 'dispatch:waiting';

@Injectable()
export class RedisLockService implements OnModuleDestroy {
  private readonly client: Redis;
  readonly ttlSeconds = 3600;
  private readonly releaseScript =
    'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

  constructor(config: ConfigService) {
    const cfg = config.get('app');
    this.client = new Redis({
      host: cfg.redis.host,
      port: cfg.redis.port,
      password: cfg.redis.password,
      maxRetriesPerRequest: null,
    });
  }

  async acquireCourier(courierId: string, orderId: string): Promise<boolean> {
    const res = await this.client.set(
      `lock:courier:${courierId}`,
      orderId,
      'EX',
      this.ttlSeconds,
      'NX',
    );
    return res === 'OK';
  }

  async holdCourier(courierId: string, orderId: string): Promise<void> {
    await this.client.set(`lock:courier:${courierId}`, orderId, 'EX', this.ttlSeconds);
  }

  async releaseCourier(courierId: string, orderId: string): Promise<void> {
    await this.client.eval(this.releaseScript, 1, `lock:courier:${courierId}`, orderId);
  }

  async park(order: object, since: number): Promise<void> {
    await this.client.zadd(WAITING, since, JSON.stringify(order));
  }

  async unpark<T>(): Promise<T | null> {
    const [member] = await this.client.zpopmin(WAITING);
    return member ? (JSON.parse(member) as T) : null;
  }

  async isOnline(courierId: string): Promise<boolean> {
    return (await this.client.exists(`courier:${courierId}:status`)) === 1;
  }

  async ping(): Promise<boolean> {
    return this.client.ping().then((r) => r === 'PONG').catch(() => false);
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }
}
