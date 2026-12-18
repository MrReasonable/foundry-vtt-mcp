import { eventsFromFrame } from "../src/core/foundry-events.js";

const USER = "userAAAAAAAAAAAA";

function response(overrides: Record<string, unknown>) {
  return { action: "update", broadcast: true, userId: USER, operation: { parentUuid: "Scene.s1" }, ...overrides };
}

function single(overrides: Record<string, unknown>) {
  return eventsFromFrame(`42${JSON.stringify(["modifyDocument", response(overrides)])}`);
}

describe("eventsFromFrame", () => {
  test("a new chat message, as plain text", () => {
    const events = single({
      type: "ChatMessage",
      action: "create",
      operation: {},
      result: [{ _id: "m1", author: USER, content: "<p>Hello &amp; welcome</p>", speaker: { alias: "Mara" }, whisper: [], blind: false, rolls: [] }],
    });
    expect(events).toEqual([
      { type: "chat_message", user_id: USER, message_id: "m1", speaker: "Mara", text: "Hello & welcome" },
    ]);
  });

  test("a whispered, blind message says so: Foundry sends it to every client", () => {
    const [event] = single({
      type: "ChatMessage",
      action: "create",
      operation: {},
      result: [{ _id: "m1", content: "psst", whisper: ["gm"], blind: true }],
    });
    expect(event).toMatchObject({ whisper: ["gm"], blind: true });
  });

  test("a very long message is cut", () => {
    const [event] = single({ type: "ChatMessage", action: "create", operation: {}, result: [{ _id: "m", content: "x".repeat(5000) }] });
    expect((event as any).text).toHaveLength(2001);
    expect((event as any).text.endsWith("…")).toBe(true);
  });

  test("a message with rolls is one dice_roll, with the dice that counted", () => {
    const roll = {
      class: "Roll",
      formula: "2d20kh + 3",
      terms: [
        { class: "Die", faces: 20, results: [{ result: 17, active: true }, { result: 4, active: false, discarded: true }] },
        { class: "OperatorTerm", operator: "+" },
        { class: "NumericTerm", number: 3 },
      ],
      total: 20,
    };
    const events = single({
      type: "ChatMessage",
      action: "create",
      operation: {},
      result: [{ _id: "m2", content: "20", flavor: "Stealth", rolls: [JSON.stringify(roll)] }],
    });
    expect(events).toEqual([
      {
        type: "dice_roll",
        user_id: USER,
        message_id: "m2",
        text: "20",
        flavor: "Stealth",
        rolls: [{ formula: "2d20kh + 3", total: 20, dice: [{ faces: 20, results: [17] }] }],
      },
    ]);
  });

  // The roll a real client sent for "/r {2d6, 1d8}kh + (1d4)", trimmed to the fields that matter.
  test("dice inside pools and parentheses are found; a pool's dropped roll is not", () => {
    const die = (faces: number, ...results: number[]) => ({ class: "Die", faces, results: results.map((result) => ({ result, active: true })) });
    const roll = {
      formula: "{2d6,1d8}kh + (1d4)",
      total: 9,
      terms: [
        {
          class: "PoolTerm",
          terms: ["2d6", "1d8"],
          rolls: [{ terms: [die(6, 2, 3)] }, { terms: [die(8, 6)] }],
          results: [{ result: 5, active: false, discarded: true }, { result: 6, active: true }],
        },
        { class: "OperatorTerm", operator: "+" },
        { class: "ParentheticalTerm", term: "1d4", roll: { terms: [die(4, 3)] } },
      ],
    };
    const [event] = single({ type: "ChatMessage", action: "create", operation: {}, result: [{ _id: "m", rolls: [JSON.stringify(roll)] }] });
    expect((event as any).rolls[0].dice).toEqual([{ faces: 8, results: [6] }, { faces: 4, results: [3] }]);
  });

  test("an unreadable roll does not lose the event", () => {
    const [event] = single({ type: "ChatMessage", action: "create", operation: {}, result: [{ _id: "m", rolls: ["{oops"] }] });
    expect(event).toMatchObject({ type: "dice_roll", message_id: "m", rolls: [{ formula: null, total: null, dice: [] }] });
  });

  test("edited and deleted messages are not new messages", () => {
    expect(single({ type: "ChatMessage", operation: {}, result: [{ _id: "m", content: "edit" }] })).toEqual([]);
    expect(single({ type: "ChatMessage", action: "delete", operation: {}, result: ["m"] })).toEqual([]);
  });

  test("token moves carry the changed coordinates, including 0", () => {
    const events = single({
      type: "Token",
      result: [{ _id: "t1", x: 0, y: 200 }, { _id: "t2", elevation: 10 }, { _id: "t3", hidden: true }],
    });
    expect(events).toEqual([
      { type: "token_move", user_id: USER, scene_id: "s1", token_id: "t1", x: 0, y: 200 },
      { type: "token_move", user_id: USER, scene_id: "s1", token_id: "t2", elevation: 10 },
    ]);
  });

  test.each([[0, "closed"], [1, "open"], [2, "locked"]])("door state %i is %s", (ds, state) => {
    expect(single({ type: "Wall", result: [{ _id: "w1", ds }] })).toEqual([
      { type: "door_change", user_id: USER, scene_id: "s1", wall_id: "w1", state },
    ]);
  });

  test("a wall becoming a secret door is a door change; moving a wall is not", () => {
    expect(single({ type: "Wall", result: [{ _id: "w1", door: 2 }] })).toEqual([
      { type: "door_change", user_id: USER, scene_id: "s1", wall_id: "w1", door_type: "secret" },
    ]);
    expect(single({ type: "Wall", result: [{ _id: "w1", c: [0, 0, 1, 1] }] })).toEqual([]);
  });

  test("scene flags are passed through; other scene updates are ignored", () => {
    const flags = { world: { alarm: true } };
    expect(single({ type: "Scene", operation: {}, result: [{ _id: "s9", flags }] })).toEqual([
      { type: "scene_flag_change", user_id: USER, scene_id: "s9", flags },
    ]);
    expect(single({ type: "Scene", operation: {}, result: [{ _id: "s9", active: true }, { _id: "s9", flags: {} }] })).toEqual([]);
  });

  test.each([
    ["v13", { world: { "-=lights": null, keep: 1 } }],
    ["v14", { world: { lights: { "__$OPERATOR$__": "ForcedDeletion" }, keep: 1 } }],
  ])("a removed flag is named as removed, not shown as a value (%s)", (_version, flags) => {
    expect(single({ type: "Scene", operation: {}, result: [{ _id: "s", flags }] })).toEqual([
      { type: "scene_flag_change", user_id: USER, scene_id: "s", flags: { world: { keep: 1 } }, removed_flags: ["world.lights"] },
    ]);
  });

  test("removing the only flag leaves out flags; a replaced flag shows its value", () => {
    const [removal] = single({ type: "Scene", operation: {}, result: [{ _id: "s", flags: { "-=world": null } }] });
    expect(removal).toEqual({ type: "scene_flag_change", user_id: USER, scene_id: "s", removed_flags: ["world"] });

    const replaced = { world: { a: { "__$OPERATOR$__": "ForcedReplacement", value: { b: 1 } }, "==c": [], d: {} } };
    const [event] = single({ type: "Scene", operation: {}, result: [{ _id: "s", flags: replaced }] });
    expect(event).toEqual({ type: "scene_flag_change", user_id: USER, scene_id: "s", flags: { world: { a: { b: 1 }, c: [], d: {} } } });
  });

  test("a v14 batch yields the events of every result, in order", () => {
    const results = [
      response({ type: "Actor", result: [{ _id: "a" }] }),
      response({ type: "Wall", result: [{ _id: "w", ds: 1 }] }),
      response({ type: "Token", result: [{ _id: "t", x: 5 }], sideEffect: true }),
    ];
    const events = eventsFromFrame(`42${JSON.stringify(["modifyDocumentBatch", { results }])}`);
    expect(events.map((event) => event.type)).toEqual(["door_change", "token_move"]);
  });

  test("compendium edits are not world events", () => {
    expect(single({ type: "Scene", operation: { pack: "world.maps" }, result: [{ _id: "s", flags: { a: { b: 1 } } }] })).toEqual([]);
  });

  test("other frames, failed operations and empty payloads yield nothing", () => {
    expect(eventsFromFrame('42["userActivity","u",{}]')).toEqual([]);
    expect(eventsFromFrame('4312[{"type":"Token","result":[{"_id":"t","x":1}]}]')).toEqual([]);
    expect(eventsFromFrame('42["modifyDocument",{}]')).toEqual([]);
    expect(eventsFromFrame('42["modifyDocument",null]')).toEqual([]);
    expect(eventsFromFrame('42["modifyDocumentBatch",{}]')).toEqual([]);
    expect(single({ type: "Token", error: { message: "no" } })).toEqual([]);
  });
});

describe("module messages", () => {
  // Foundry relays these as [channel, data, sender's user id] (handleCustomSocket, 14.371).
  const relay = (...args: unknown[]) => eventsFromFrame(`42${JSON.stringify(args)}`);

  test("a module's socket message says which module sent it, what, and who", () => {
    expect(relay("module.XCard", { event: "XCard" }, USER)).toEqual([
      { type: "module_message", user_id: USER, module: "XCard", data: { event: "XCard" } },
    ]);
  });

  test("a message without data still arrives", () => {
    expect(relay("module.bell", null, USER)).toEqual([{ type: "module_message", user_id: USER, module: "bell", data: null }]);
  });

  test("large data is left out, and says so", () => {
    expect(relay("module.maps", { blob: "x".repeat(5000) }, USER)).toEqual([
      { type: "module_message", user_id: USER, module: "maps", data: null, data_omitted: true },
    ]);
  });

  test("other socket traffic is not a module message", () => {
    expect(relay("userActivity", USER, {})).toEqual([]);
    expect(relay("system.liminal-horror", { a: 1 }, USER)).toEqual([]);
  });
});
