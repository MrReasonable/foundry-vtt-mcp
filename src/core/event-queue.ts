import { EVENT_TYPES, type EventType, type FoundryEvent } from "./foundry-events.js";

/**
 * Events kept for callers that are not waiting right now; beyond this the oldest are dropped.
 * Module messages are counted apart from all other events, with the same limit: some modules
 * send them constantly, and would otherwise push out the chat, rolls and moves.
 */
export const MAX_BUFFERED_EVENTS = 1000;

/** Most events one read returns, so a busy backlog cannot flood the caller's context. */
export const MAX_RETURNED_EVENTS = 100;

export type QueuedEvent = FoundryEvent & {
  id: number;
  /** When it arrived here, ISO 8601 UTC. */
  time: string;
};

export interface EventBatch {
  events: QueuedEvent[];
  /** The cursor for the next read. It is past everything looked at, including filtered-out events. */
  last_event_id: number;
  /** Events after the given cursor may have been lost, so state should be read again. */
  missed: boolean;
  /** More matching events are queued after last_event_id. */
  more: boolean;
}

export type EventFilter = (event: FoundryEvent) => boolean;

const isModuleMessage: EventFilter = (event) => event.type === "module_message";

/**
 * A bounded queue of events that callers read with a cursor, waiting when there is nothing new.
 * Reading does not consume: several callers can each follow the queue with their own cursor.
 *
 * Ids start at the current time in ms, not at 1. A cursor from an earlier server process is
 * then always older than this queue's first id, so it is reported as `missed`. Ids from 1
 * would make an old cursor look valid and silently skip events.
 */
export class EventQueue {
  private events: QueuedEvent[] = [];
  private lastId: number;
  /** A cursor below this id may have lost events: dropped, or never received. */
  private lostThrough: number;
  /** The same for dropped module messages, which only matter to callers who want them. */
  private moduleMessagesLostThrough = 0;
  private waiters = new Set<() => void>();
  private now: () => number;
  private setTimeoutFn: typeof setTimeout;
  private clearTimeoutFn: typeof clearTimeout;

  constructor(
    deps: { now?: () => number; setTimeoutFn?: typeof setTimeout; clearTimeoutFn?: typeof clearTimeout } = {}
  ) {
    this.now = deps.now ?? (() => Date.now());
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
    this.lastId = this.now();
    this.lostThrough = this.lastId;
  }

  /** Queue the events of one frame together, so a waiter woken by the first also gets the rest. */
  push(events: FoundryEvent[]): void {
    if (events.length === 0) return;
    const time = new Date(this.now()).toISOString();
    for (const event of events) {
      this.events.push({ id: ++this.lastId, time, ...event });
    }
    // Never move back: what is dropped can be older than a gap that callers must still hear about.
    this.lostThrough = Math.max(this.lostThrough, this.dropOldest((event) => !isModuleMessage(event)));
    this.moduleMessagesLostThrough = Math.max(this.moduleMessagesLostThrough, this.dropOldest(isModuleMessage));
    this.wake();
  }

  /** Cut the events of one kind down to the limit. Returns the id of the last one dropped, or 0. */
  private dropOldest(isOfKind: EventFilter): number {
    const ofKind = this.events.filter(isOfKind);
    const excess = ofKind.length - MAX_BUFFERED_EVENTS;
    if (excess <= 0) return 0;
    const lastDropped = ofKind[excess - 1].id;
    this.events = this.events.filter((event) => event.id > lastDropped || !isOfKind(event));
    return lastDropped;
  }

  /**
   * Record that events may have been missed, as while the socket was down. It takes an id of
   * its own, so each caller is told once: the cursor it gets back is past the gap.
   */
  noteGap(): void {
    this.lostThrough = ++this.lastId;
    this.wake();
  }

  /** Forget everything, for a switch to another world. Waiters end and report the gap. */
  clear(): void {
    this.events = [];
    this.noteGap();
  }

  /**
   * The matching events after `since` (everything queued when undefined). When there are none,
   * wait for one, for a gap, or for `timeoutMs` to pass, which gives an empty batch.
   * `types` is apart from `matches` because it also decides which dropped events count as missed.
   */
  async wait(
    since: number | undefined,
    matches: EventFilter,
    timeoutMs: number,
    types: readonly EventType[] = EVENT_TYPES
  ): Promise<EventBatch> {
    if (since !== undefined && since > this.lastId) {
      // Waiting on it would ignore every event until the ids caught up.
      throw new Error(`since_event_id ${since} was never issued (the latest is ${this.lastId}); omit it to start over`);
    }

    let batch = this.read(since, matches, types);
    if (batch.events.length > 0 || batch.missed) return batch;

    return new Promise((resolve) => {
      const finish = () => {
        this.clearTimeoutFn(timer);
        this.waiters.delete(onChange);
        resolve(batch);
      };
      const onChange = () => {
        // Continue from what was already looked at: events this waiter filtered out may be
        // dropped from the queue while it waits, and that is not a loss.
        batch = this.read(batch.last_event_id, matches, types);
        if (batch.events.length > 0 || batch.missed) finish();
      };
      const timer = this.setTimeoutFn(finish, timeoutMs);
      this.waiters.add(onChange);
    });
  }

  private read(since: number | undefined, matches: EventFilter, types: readonly EventType[]): EventBatch {
    const found = this.events.filter(
      (event) => (since === undefined || event.id > since) && types.includes(event.type) && matches(event)
    );
    const lostThrough = types.includes("module_message")
      ? Math.max(this.lostThrough, this.moduleMessagesLostThrough)
      : this.lostThrough;
    const events = found.slice(0, MAX_RETURNED_EVENTS);
    const more = found.length > events.length;
    return {
      events,
      last_event_id: more ? events[events.length - 1].id : this.lastId,
      // Without a cursor the caller has no earlier position to have missed anything since.
      missed: since !== undefined && since < lostThrough,
      more,
    };
  }

  private wake(): void {
    // A copy: waiters remove themselves as they finish.
    for (const waiter of [...this.waiters]) waiter();
  }
}
