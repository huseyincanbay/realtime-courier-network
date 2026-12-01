import { Injectable } from '@nestjs/common';
import { resolve4 } from 'dns/promises';

const REFRESH_MS = 2000;

interface Pool {
  urls: string[];
  turn: number;
  checkedAt: number;
}

@Injectable()
export class Upstreams {
  private readonly pools = new Map<string, Pool>();

  next(base: string): string {
    const pool = this.pool(base);
    if (Date.now() - pool.checkedAt >= REFRESH_MS) {
      pool.checkedAt = Date.now();
      void this.resolve(base).then((urls) => {
        pool.urls = urls;
      });
    }
    pool.turn = (pool.turn + 1) % pool.urls.length;
    return pool.urls[pool.turn];
  }

  drop(base: string, url: string): void {
    const pool = this.pool(base);
    const rest = pool.urls.filter((candidate) => candidate !== url);
    pool.urls = rest.length > 0 ? rest : [base];
  }

  private pool(base: string): Pool {
    let pool = this.pools.get(base);
    if (!pool) {
      pool = { urls: [base], turn: 0, checkedAt: 0 };
      this.pools.set(base, pool);
    }
    return pool;
  }

  private async resolve(base: string): Promise<string[]> {
    const url = new URL(base);
    const addresses = await resolve4(url.hostname).catch(() => [] as string[]);
    if (addresses.length === 0) return [base];
    return addresses.sort().map((address) => {
      const copy = new URL(base);
      copy.hostname = address;
      return copy.origin;
    });
  }
}
