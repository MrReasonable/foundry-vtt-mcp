import { jest } from "@jest/globals";
import { FoundryClient } from "../src/foundry-client.js";

/** A client whose "world" requests are answered from a list; the last answer repeats. */
function clientAnswering(...answers: Record<string, unknown>[]) {
  const client = new FoundryClient();
  const internals = client as any;
  internals.requireSocket = () => undefined;
  const emit = jest.fn(async (..._args: unknown[]) => [answers.length > 1 ? answers.shift() : answers[0]]);
  internals.emitWithAck = emit;
  return { client, emit };
}

describe("a world request that Foundry puts off", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("is made again after the time Foundry gave", async () => {
    const { client, emit } = clientAnswering({ retryAfter: 4000 }, { world: { id: "w" } });
    const world = client.getWorld([]);
    await jest.advanceTimersByTimeAsync(3900);
    expect(emit).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(200);
    expect(await world).toEqual({ world: { id: "w" } });
  });

  test("fails when Foundry keeps putting it off, and the answer is not kept as the world", async () => {
    const { client, emit } = clientAnswering({ retryAfter: 20000 });
    const failed = expect(client.getWorld([])).rejects.toThrow(/asked for the world too often/);
    await jest.advanceTimersByTimeAsync(60000);
    await failed;

    emit.mockImplementation(async () => [{ world: { id: "w" } }]);
    expect(await client.getWorld([])).toEqual({ world: { id: "w" } });
  });
});
