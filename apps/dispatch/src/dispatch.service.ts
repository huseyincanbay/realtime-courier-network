import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { OutboxService } from '@rcn/events';
import {
  EVENT_VERSIONS,
  EXCHANGES,
  OrderAssignedEvent,
  OrderDispatchFailedEvent,
  ROUTING_KEYS,
} from '@rcn/types';
import {
  DispatchLogEntity,
  ONE_OPEN_ORDER_PER_COURIER,
  ONE_OUTCOME_PER_ATTEMPT,
} from './dispatch-log.entity';
import { LocationGrpcClient, NearbyCourier } from './location-grpc.client';
import { RedisLockService } from './redis-lock.service';

export interface OrderPayload {
  orderId: string;
  customerId: string;
  pickupLat: number;
  pickupLng: number;
}

interface ParkedOrder {
  payload: OrderPayload;
  attemptNumber: number;
  since: number;
}

const PARKED_SCAN = 5;
const PARKED_MAX_MS = 120000;

function violates(err: unknown, index: string): boolean {
  return (
    err instanceof QueryFailedError &&
    (err.driverError as { constraint?: string }).constraint === index
  );
}

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly outbox: OutboxService,
    private readonly location: LocationGrpcClient,
    private readonly lock: RedisLockService,
    private readonly config: ConfigService,
  ) {}

  async handleOrderCreated(payload: OrderPayload): Promise<void> {
    await this.attemptDispatch(payload, 1);
  }

  async attemptDispatch(payload: OrderPayload, attemptNumber: number): Promise<void> {
    if (await this.alreadyHandled(payload.orderId, attemptNumber)) {
      this.logger.debug(`Order ${payload.orderId} attempt ${attemptNumber} already handled`);
      return;
    }
    try {
      await this.decide(payload, attemptNumber);
    } catch (err) {
      if (!violates(err, ONE_OUTCOME_PER_ATTEMPT)) throw err;
      this.logger.log(
        `Order ${payload.orderId} attempt ${attemptNumber} was recorded by another worker — dropped`,
      );
    }
  }

  private async decide(payload: OrderPayload, attemptNumber: number): Promise<void> {
    const { assigned, found } = await this.tryAssign(payload, attemptNumber);
    if (assigned) return;
    if (attemptNumber < this.config.get('app').maxAttempts) {
      await this.retryLater(payload, attemptNumber, found);
    } else {
      await this.fail(payload.orderId, attemptNumber, found);
    }
  }

  private async tryAssign(
    payload: OrderPayload,
    attemptNumber: number,
  ): Promise<{ assigned: boolean; found: number }> {
    const cfg = this.config.get('app');
    const radius = Math.min(
      cfg.baseRadiusM * Math.pow(1.5, attemptNumber - 1),
      cfg.maxRadiusM,
    );
    const candidates = await this.location.getNearby(
      payload.pickupLat,
      payload.pickupLng,
      Math.round(radius),
      cfg.candidateLimit,
    );

    for (const c of candidates) {
      if (!(await this.lock.isOnline(c.courierId))) continue;
      if (!(await this.lock.acquireCourier(c.courierId, payload.orderId))) continue;
      try {
        await this.assign(payload.orderId, c, attemptNumber, candidates.length);
      } catch (err) {
        if (violates(err, ONE_OPEN_ORDER_PER_COURIER)) {
          await this.restoreLock(c.courierId, payload.orderId);
          continue;
        }
        await this.lock.releaseCourier(c.courierId, payload.orderId);
        throw err;
      }
      return { assigned: true, found: candidates.length };
    }
    return { assigned: false, found: candidates.length };
  }

  async release(orderId: string, status: 'cancelled' | 'delivered'): Promise<void> {
    const [row] = await this.dataSource.query(
      `SELECT courier_id FROM dispatch.dispatch_logs
       WHERE order_id = $1 AND status = 'assigned'
       ORDER BY created_at DESC LIMIT 1`,
      [orderId],
    );
    await this.dataSource.query(
      `UPDATE dispatch.dispatch_logs SET is_open = false WHERE order_id = $1 AND is_open`,
      [orderId],
    );
    if (row?.courier_id) await this.lock.releaseCourier(row.courier_id, orderId);
    await this.log({ orderId, status, courierId: row?.courier_id ?? null, attemptNumber: 0 });
    this.logger.log(
      `Order ${orderId} ${status} — ${row?.courier_id ? 'courier released' : 'no courier held'}`,
    );
    await this.serveParked();
  }

  private async serveParked(): Promise<void> {
    const kept: ParkedOrder[] = [];
    try {
      for (let tries = 0; tries < PARKED_SCAN; tries++) {
        const next = await this.lock.unpark<ParkedOrder>();
        if (!next) break;
        if (Date.now() - next.since > PARKED_MAX_MS) continue;
        if (await this.alreadyHandled(next.payload.orderId, next.attemptNumber)) continue;
        try {
          if ((await this.tryAssign(next.payload, next.attemptNumber)).assigned) {
            this.logger.log(`Order ${next.payload.orderId} taken from the waiting list`);
            break;
          }
          kept.push(next);
        } catch (err) {
          if (!violates(err, ONE_OUTCOME_PER_ATTEMPT)) throw err;
        }
      }
    } catch (err) {
      this.logger.warn(`Waiting list not served: ${(err as Error).message}`);
    }
    for (const order of kept) await this.lock.park(order, order.since).catch(() => undefined);
  }

  private async restoreLock(courierId: string, orderId: string): Promise<void> {
    const [held] = await this.dataSource.query(
      `SELECT order_id, created_at > now() - make_interval(secs => $2) AS fresh
       FROM dispatch.dispatch_logs
       WHERE courier_id = $1 AND is_open`,
      [courierId, this.lock.ttlSeconds],
    );
    if (held?.fresh) {
      await this.lock.holdCourier(courierId, held.order_id);
      this.logger.warn(
        `Courier ${courierId.slice(0, 8)} still carries order ${held.order_id} — lock restored`,
      );
      return;
    }
    await this.dataSource.query(
      `UPDATE dispatch.dispatch_logs SET is_open = false WHERE courier_id = $1 AND is_open`,
      [courierId],
    );
    await this.lock.releaseCourier(courierId, orderId);
  }

  private async alreadyHandled(orderId: string, attemptNumber: number): Promise<boolean> {
    const rows = await this.dataSource.query(
      `SELECT 1 FROM dispatch.dispatch_logs
       WHERE order_id = $1 AND (status = 'cancelled' OR attempt_number >= $2)
       LIMIT 1`,
      [orderId, attemptNumber],
    );
    return rows.length > 0;
  }

  private async assign(
    orderId: string,
    courier: NearbyCourier,
    attemptNumber: number,
    found: number,
  ): Promise<void> {
    const etaMinutes = Math.max(1, Math.round((courier.distanceM / 1000 / 30) * 60));
    await this.dataSource.transaction(async (manager) => {
      await this.log(
        {
          orderId,
          status: 'assigned',
          courierId: courier.courierId,
          distanceM: courier.distanceM,
          attemptNumber,
          couriersFound: found,
          open: true,
        },
        manager,
      );
      await this.outbox.storeEvent(manager, {
        exchange: EXCHANGES.ORDER_EVENTS,
        routingKey: ROUTING_KEYS.ORDER_ASSIGNED,
        payload: {
          version: EVENT_VERSIONS.ORDER_ASSIGNED,
          type: 'order.assigned',
          timestamp: new Date().toISOString(),
          orderId,
          courierId: courier.courierId,
          etaMinutes,
        } satisfies OrderAssignedEvent,
      });
    });
    this.logger.log(
      `Order ${orderId} → courier ${courier.courierId.slice(0, 8)} ` +
        `(${Math.round(courier.distanceM)}m, eta ${etaMinutes}min)`,
    );
  }

  private async fail(orderId: string, attempts: number, found: number): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.log(
        { orderId, status: 'failed', attemptNumber: attempts, couriersFound: found },
        manager,
      );
      await this.outbox.storeEvent(manager, {
        exchange: EXCHANGES.ORDER_EVENTS,
        routingKey: ROUTING_KEYS.ORDER_DISPATCH_FAILED,
        payload: {
          version: EVENT_VERSIONS.ORDER_DISPATCH_FAILED,
          type: 'order.dispatch.failed',
          timestamp: new Date().toISOString(),
          orderId,
          attempts,
        } satisfies OrderDispatchFailedEvent,
      });
    });
    this.logger.warn(`Order ${orderId} failed after ${attempts} attempts`);
  }

  private async retryLater(
    payload: OrderPayload,
    attemptNumber: number,
    found: number,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.log(
        { orderId: payload.orderId, status: 'no_courier', attemptNumber, couriersFound: found },
        manager,
      );
      await this.outbox.storeEvent(manager, {
        exchange: EXCHANGES.DISPATCH_RETRY,
        routingKey: ROUTING_KEYS.DISPATCH_RETRY,
        payload: { type: 'dispatch.retry', payload, attemptNumber: attemptNumber + 1 },
      });
    });
    this.logger.log(
      `Order ${payload.orderId} no courier — retry ${attemptNumber + 1} scheduled (30s)`,
    );
    const parked: ParkedOrder = { payload, attemptNumber: attemptNumber + 1, since: Date.now() };
    await this.lock.park(parked, parked.since).catch(() => undefined);
  }

  private async log(
    entry: Partial<DispatchLogEntity>,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<void> {
    const repo = manager.getRepository(DispatchLogEntity);
    await repo.save(repo.create(entry));
  }
}
