import { EventQueue, MAX_BUFFERED_EVENTS, MAX_RETURNED_EVENTS } from "../src/core/event-queue.js";

const START = 1_000_000;
const all = () => true;

function move(token_id: string, user_id = "u1") {
  return { type: "token_move" as const, user_id, scene_id: "s", token_id, x: 1 };
}

function createQueue() {
  return new EventQueue({ now: () => START });
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

/** Whether `promise` has settled, without waiting for it. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await jest.advanceTimersByTimeAsync(0);
  return done;
}

describe("EventQueue", () => {
  test("returns at once what is already queued, and only newer events after the cursor", async () => {
    const queue = createQueue();
    queue.push([move("a"), move("b")]);

    const first = await queue.wait(undefined, all, 45000);
    expect(first.events.map((e: any) => e.token_id)).toEqual(["a", "b"]);
    expect(first).toMatchObject({ last_event_id: START + 2, missed: false, more: false });

    queue.push([move("c")]);
    const second = await queue.wait(first.last_event_id, all, 45000);
    expect(second.events.map((e: any) => e.token_id)).toEqual(["c"]);
  });

  test("events carry increasing ids and the time they arrived", async () => {
    const queue = createQueue();
    queue.push([move("a"), move("b")]);
    const { events } = await queue.wait(undefined, all, 45000);
    expect(events.map((e) => e.id)).toEqual([START + 1, START + 2]);
    expect(events[0].time).toBe(new Date(START).toISOString());
  });

  test("waits for a matching event, ignoring others", async () => {
    const queue = createQueue();
    const waiting = queue.wait(undefined, (e) => e.user_id === "u2", 45000);

    queue.push([move("a", "u1")]);
    expect(await settled(waiting)).toBe(false);

    queue.push([move("b", "u2"), move("c", "u2")]);
    const batch = await waiting;
    expect(batch.events.map((e: any) => e.token_id)).toEqual(["b", "c"]);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("gives up after the timeout with a cursor past the events it filtered out", async () => {
    const queue = createQueue();
    const waiting = queue.wait(undefined, () => false, 45000);
    queue.push([move("a")]);

    await jest.advanceTimersByTimeAsync(44999);
    expect(await settled(waiting)).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    await expect(waiting).resolves.toEqual({ events: [], last_event_id: START + 1, missed: false, more: false });
  });

  test("one event wakes every waiter", async () => {
    const queue = createQueue();
    const waits = [queue.wait(undefined, all, 45000), queue.wait(undefined, all, 45000)];
    queue.push([move("a")]);
    for (const batch of await Promise.all(waits)) expect(batch.events).toHaveLength(1);
  });

  test("a long backlog is paged without losing events", async () => {
    const queue = createQueue();
    queue.push(Array.from({ length: MAX_RETURNED_EVENTS + 5 }, (_, i) => move(`t${i}`)));

    const first = await queue.wait(undefined, all, 45000);
    expect(first.events).toHaveLength(MAX_RETURNED_EVENTS);
    expect(first.more).toBe(true);

    const second = await queue.wait(first.last_event_id, all, 45000);
    expect(second.events).toHaveLength(5);
    expect(second.more).toBe(false);
  });

  test("a cursor older than the events dropped at capacity reports missed", async () => {
    const queue = createQueue();
    queue.push(Array.from({ length: MAX_BUFFERED_EVENTS + 1 }, (_, i) => move(`t${i}`)));

    await expect(queue.wait(START, all, 45000)).resolves.toMatchObject({ missed: true });
    // Event START + 1 was dropped, but this caller had already seen it.
    await expect(queue.wait(START + 1, all, 45000)).resolves.toMatchObject({ missed: false });
  });

  test("unrelated traffic overflowing the queue during a wait is not reported as missed", async () => {
    const queue = createQueue();
    const waiting = queue.wait(undefined, (e) => e.user_id === "u2", 45000);
    for (let i = 0; i < MAX_BUFFERED_EVENTS + 10; i++) queue.push([move("x", "u1")]);
    queue.push([move("y", "u2")]);
    await expect(waiting).resolves.toMatchObject({ missed: false, events: [{ token_id: "y" }] });
  });

  test("a gap ends a wait with missed, once", async () => {
    const queue = createQueue();
    const waiting = queue.wait(undefined, all, 45000);
    queue.noteGap();

    const batch = await waiting;
    expect(batch).toMatchObject({ events: [], missed: true });
    expect(await settled(queue.wait(batch.last_event_id, all, 45000))).toBe(false);
  });

  test("a gap is still reported after a full queue drops older events", async () => {
    const queue = createQueue();
    queue.push(Array.from({ length: MAX_BUFFERED_EVENTS }, (_, i) => move(`t${i}`)));
    const { last_event_id } = await queue.wait(START + MAX_BUFFERED_EVENTS - 1, all, 45000);

    queue.noteGap();
    queue.push([move("after")]);

    await expect(queue.wait(last_event_id, all, 45000)).resolves.toMatchObject({
      missed: true,
      events: [{ token_id: "after" }],
    });
  });

  test("clear drops the queued events and counts as a gap", async () => {
    const queue = createQueue();
    queue.push([move("a")]);
    queue.clear();
    await expect(queue.wait(START, all, 45000)).resolves.toMatchObject({ events: [], missed: true });
  });

  test("a cursor from an earlier server process reports missed", async () => {
    await expect(createQueue().wait(START - 500, all, 45000)).resolves.toMatchObject({ events: [], missed: true });
  });

  test("a cursor that was never issued is an error, not a wait that can match nothing", async () => {
    await expect(createQueue().wait(START + 99, all, 45000)).rejects.toThrow("since_event_id");
  });
});
