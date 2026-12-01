import { Injectable } from '@nestjs/common';

interface Client {
  userId: string;
  role: string;
}

@Injectable()
export class RoomManager {
  private readonly clients = new Map<string, Client>();
  private readonly userSockets = new Map<string, Set<string>>();

  add(socketId: string, userId: string, role: string): void {
    this.clients.set(socketId, { userId, role });
    if (!this.userSockets.has(userId)) this.userSockets.set(userId, new Set());
    this.userSockets.get(userId)!.add(socketId);
  }

  remove(socketId: string): void {
    const c = this.clients.get(socketId);
    if (!c) return;
    this.clients.delete(socketId);
    const set = this.userSockets.get(c.userId);
    if (set) {
      set.delete(socketId);
      if (set.size === 0) this.userSockets.delete(c.userId);
    }
  }

  socketsOf(userId: string): string[] {
    const set = this.userSockets.get(userId);
    return set ? Array.from(set) : [];
  }

  count(): number {
    return this.clients.size;
  }
}
