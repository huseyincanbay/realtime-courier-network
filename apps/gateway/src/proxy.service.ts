import { Injectable, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { Upstreams } from './upstreams';

const NEVER_CONNECTED = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function neverConnected(err: unknown): boolean {
  const code = (err as { cause?: { code?: string } }).cause?.code;
  return code !== undefined && NEVER_CONNECTED.has(code);
}

@Injectable()
export class ProxyService {
  private readonly logger = new Logger('Proxy');
  private readonly timeoutMs = 5000;

  constructor(private readonly upstreams: Upstreams) {}

  private async send(base: string, path: string, init: RequestInit) {
    const target = this.upstreams.next(base);
    try {
      return await fetch(`${target}${path}`, init);
    } catch (err) {
      if (!neverConnected(err)) throw err;
      this.upstreams.drop(base, target);
      return fetch(`${this.upstreams.next(base)}${path}`, init);
    }
  }

  async forward(req: Request, res: Response, targetBase: string): Promise<void> {
    const headers: Record<string, string> = {
      'content-type': req.headers['content-type'] ?? 'application/json',
      'x-request-id': String(req.id),
    };
    if (req.headers.authorization) headers.authorization = req.headers.authorization;

    const user = (req as Request & { user?: { userId: string; role: string } }).user;
    if (user) {
      headers['x-user-id'] = user.userId;
      headers['x-user-role'] = user.role;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const init: RequestInit = { method: req.method, headers, signal: controller.signal };
      if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body) {
        init.body = JSON.stringify(req.body);
      }
      const upstream = await this.send(targetBase, req.originalUrl, init);
      const body = await upstream.text();
      res.status(upstream.status);
      const ct = upstream.headers.get('content-type');
      if (ct) res.setHeader('content-type', ct);
      res.send(body);
    } catch (err) {
      this.logger.error(`Proxy to ${targetBase} failed: ${(err as Error).message}`);
      res.status(502).json({ success: false, message: 'Upstream service unavailable' });
    } finally {
      clearTimeout(timer);
    }
  }
}
