import { EventEmitter } from "events";
import { MAX_BUFFERED_EVENTS } from "../src/core/event-queue.js";
import { FoundryClient } from "../src/foundry-client.js";
import { createToolDefinitions, createToolHandler } from "../src/server-tools.js";

class TestWebSocket extends EventEmitter {
  static OPEN = 1;
  readyState = TestWebSocket.OPEN;
  send = jest.fn();
  close = jest.fn();
}

const ME = "mcpUserAAAAAAAAA";
const USERS = [
  { _id: "gmUserAAAAAAAAAA", name: "Gamemaster" },
  { _id: "maraAAAAAAAAAAAA", name: "Mara" },
  { _id: ME, name: "MCP" },
];
const [GM, MARA] = USERS.map((user) => user._id);

function connected() {
  const logger = { error: jest.fn() };
  const client = new FoundryClient("/tmp/creds.json", {
    logger,
    wsLogger: { logInbound: jest.fn(), logOutbound: jest.fn(), close: jest.fn() },
    WebSocketCtor: TestWebSocket,
  } as any) as any;
  const ws = new TestWebSocket();
  client.connection = { ws, hostname: "h", sessionId: "s", credential: { _id: "c", hostname: "h" }, generation: 14 };
  client.setupWebSocketHandlers(ws);
  ws.emit("message", `42["session",{"sessionId":"s","userId":"${ME}"}]`);
  const users = jest.spyOn(client, "queryWorldDocuments").mockResolvedValue(USERS);
  const call = async (args?: Record<string, unknown>) => {
    const result = await createToolHandler(client)({ params: { name: "wait_for_events", arguments: args } });
    const text = result.content[0].text;
    return (result as any).isError ? { error: text } : JSON.parse(text);
  };
  return { client, ws, logger, users, call };
}

function moveToken(ws: TestWebSocket, userId: string, tokenId = "t") {
  const response = { type: "Token", action: "update", userId, operation: { parentUuid: "Scene.s1" }, result: [{ _id: tokenId, x: 100 }] };
  ws.emit("message", `42${JSON.stringify(["modifyDocument", response])}`);
}

function say(ws: TestWebSocket, userId: string, content: string) {
  const response = { type: "ChatMessage", action: "create", userId, operation: {}, result: [{ _id: "m", author: userId, content }] };
  ws.emit("message", `42${JSON.stringify(["modifyDocument", response])}`);
}

describe("wait_for_events", () => {
  test("is listed, with every argument optional", () => {
    const tool = createToolDefinitions().find((t) => t.name === "wait_for_events") as any;
    expect(tool.inputSchema.required).toEqual([]);
    expect(tool.inputSchema.properties.event_types.items.enum).toEqual([
      "chat_message", "dice_roll", "token_move", "door_change", "scene_flag_change", "module_message",
    ]);
  });

  test("returns queued events with the user's name, then only newer ones", async () => {
    const { ws, call } = connected();
    moveToken(ws, MARA);
    const first = await call();
    expect(first.events).toEqual([
      expect.objectContaining({ type: "token_move", user: "Mara", user_id: MARA, scene_id: "s1", token_id: "t", x: 100 }),
    ]);

    say(ws, GM, "Roll for it");
    const second = await call({ since_event_id: first.last_event_id });
    expect(second.events).toEqual([expect.objectContaining({ type: "chat_message", user: "Gamemaster", text: "Roll for it" })]);
  });

  test("a waiting call answers when something happens", async () => {
    const { ws, call } = connected();
    const waiting = call();
    await new Promise((resolve) => setImmediate(resolve));
    say(ws, MARA, "hi");
    await expect(waiting).resolves.toMatchObject({ events: [{ text: "hi" }] });
  });

  test("the MCP user's own changes are ignored", async () => {
    const { ws, call } = connected();
    moveToken(ws, ME, "mine");
    moveToken(ws, MARA, "hers");
    expect((await call()).events.map((e: any) => e.token_id)).toEqual(["hers"]);
  });

  test("filters by type and by user, given as a name in any case or an id", async () => {
    const { ws, call } = connected();
    moveToken(ws, GM);
    moveToken(ws, MARA);
    say(ws, MARA, "hi");

    for (const user of ["mara", MARA]) {
      const { events } = await call({ user, event_types: ["token_move"] });
      expect(events.map((e: any) => [e.type, e.user])).toEqual([["token_move", "Mara"]]);
    }
  });

  test("an unknown user is looked up again before it is an error", async () => {
    const { ws, call, users } = connected();
    moveToken(ws, "newUserAAAAAAAAA");
    users.mockResolvedValueOnce(USERS).mockResolvedValue([...USERS, { _id: "newUserAAAAAAAAA", name: "Ines" }]);
    expect((await call({ user: "Ines" })).events).toHaveLength(1);
    expect((await call({ user: "Nobody" })).error).toContain('No Foundry user matches "Nobody"');
  });

  test("bad arguments are errors, not waits that match nothing", async () => {
    const { call } = connected();
    expect((await call({ event_types: ["token_moves"] })).error).toContain("token_move");
    expect((await call({ event_types: "token_move" })).error).toContain("'event_types' must be an array");
    expect((await call({ since_event_id: "12" })).error).toContain("must be an integer");
    expect((await call({ user: 5 })).error).toContain("'user' must be");
  });

  test("module messages come only when asked for, because some modules send them constantly", async () => {
    const { ws, call } = connected();
    ws.emit("message", `42["module.XCard",{"event":"XCard"},"${MARA}"]`);
    say(ws, MARA, "hi");
    expect((await call()).events.map((e: any) => e.type)).toEqual(["chat_message"]);
    expect((await call({ event_types: ["module_message"] })).events).toEqual([
      expect.objectContaining({ module: "XCard", data: { event: "XCard" }, user: "Mara", user_id: MARA }),
    ]);
  });

  /** One module sending more than the queue holds. */
  function floodFromModule(ws: TestWebSocket) {
    for (let i = 0; i <= MAX_BUFFERED_EVENTS; i++) ws.emit("message", `42["module.cursors",{"i":${i}},"${MARA}"]`);
  }

  test("a module that sends constantly does not push out other events", async () => {
    const { ws, call } = connected();
    say(ws, MARA, "first");
    const { last_event_id } = await call();

    say(ws, MARA, "second");
    floodFromModule(ws);

    const batch = await call({ since_event_id: last_event_id });
    expect(batch.events.map((e: any) => e.text)).toEqual(["second"]);
    // Module messages were dropped, but this caller did not ask for them and lost nothing.
    expect(batch.missed).toBe(false);
  });

  test("a caller who asks for module messages is told when some were dropped", async () => {
    const { ws, call } = connected();
    say(ws, MARA, "first");
    const { last_event_id } = await call();

    floodFromModule(ws);

    const batch = await call({ since_event_id: last_event_id, event_types: ["module_message"] });
    expect(batch.missed).toBe(true);
    expect(batch.events[0].data).toEqual({ i: 1 });
  });

  test("a reconnect ends the wait and reports missed", async () => {
    const { client, call } = connected();
    const waiting = call();
    await new Promise((resolve) => setImmediate(resolve));
    client.adoptSocket(client.connection, new TestWebSocket(), "s2", 14);
    await expect(waiting).resolves.toMatchObject({ events: [], missed: true });
  });

  test("a socket that is no longer the connection's is not listened to", async () => {
    const { client, ws, call } = connected();
    const current = new TestWebSocket();
    client.connection.ws = current;
    client.setupWebSocketHandlers(current);
    moveToken(ws, MARA, "old-world");
    moveToken(current, MARA, "new-world");
    expect((await call()).events.map((e: any) => e.token_id)).toEqual(["new-world"]);
  });

  test("switching instance drops the old world's events", async () => {
    const { client, ws, call } = connected();
    moveToken(ws, MARA);
    const { last_event_id } = await call();
    moveToken(ws, MARA);
    client.credentials = [{ _id: "other", hostname: "other", password: "p" }];
    jest.spyOn(client, "login").mockResolvedValue({ credential: {}, sessionId: "s2", ws: new TestWebSocket(), generation: 14 });
    await client.chooseFoundryInstance({ _id: "other" });
    await expect(call({ since_event_id: last_event_id })).resolves.toMatchObject({ events: [], missed: true });
  });

  test("a broken broadcast is logged and reported as missed", async () => {
    const { ws, logger, call } = connected();
    const waiting = call();
    await new Promise((resolve) => setImmediate(resolve));
    ws.emit("message", '42["modifyDocument",{');
    await expect(waiting).resolves.toMatchObject({ missed: true });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Could not read an event broadcast"));
  });
});
