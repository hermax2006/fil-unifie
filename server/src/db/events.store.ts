import type { UnifiedEvent } from '@fil/shared';
import {
  addEventRow,
  listEvents as repoListEvents,
  markEventRead as repoMarkEventRead,
  countUnread as repoCountUnread,
  countEvents as repoCountEvents,
  countUnreadByConnector as repoCountUnreadByConnector,
  markAllRead as repoMarkAllRead,
  getEventContent as repoGetEventContent,
  getEventForReply as repoGetEventForReply,
  getEventThread as repoGetEventThread,
  type EventFilters,
} from './repos/events.repo.js';

export async function addEvent(e: UnifiedEvent, userId?: string | null): Promise<boolean> {
  return addEventRow({ ...e, userId });
}

export async function listEvents(limit = 100, userId?: string, filters: EventFilters = {}): Promise<UnifiedEvent[]> {
  return repoListEvents(limit, userId, filters);
}

export async function markEventRead(id: string, userId?: string): Promise<boolean> {
  return repoMarkEventRead(id, userId);
}

export async function countUnread(userId?: string): Promise<number> {
  return repoCountUnread(userId);
}

export async function countEvents(userId?: string): Promise<number> {
  return repoCountEvents(userId);
}

export async function countUnreadByConnector(userId?: string): Promise<Record<string, number>> {
  return repoCountUnreadByConnector(userId);
}

export async function markAllRead(userId?: string): Promise<number> {
  return repoMarkAllRead(userId);
}

export async function getEventContent(id: string, userId?: string) {
  return repoGetEventContent(id, userId);
}

export async function getEventForReply(id: string, userId?: string) {
  return repoGetEventForReply(id, userId);
}

export async function getEventThread(id: string, userId?: string) {
  return repoGetEventThread(id, userId);
}
