// foundry-events.ts
// Turns the document broadcasts Foundry sends to the other clients of a world into the
// small events wait_for_events returns.
//
// Two frames carry them (read from Foundry 14.371's server-backend.mjs):
//
//   42["modifyDocument", <response>]
//   42["modifyDocumentBatch", { results: [<response>, ...] }]
//
// v14 uses the batch form for modifyBatch() and also for any single write that had side
// effects, so both must be read or ordinary changes go missing. v13 only has the first form.
// A <response> is { type, action, operation, result, userId }: `result` holds the created
// documents, or only the changed fields of updated ones.
//
// Modules also talk to each other without changing a document. Foundry relays what a module
// emits to every socket in the world (handleCustomSocket in 14.371's sockets.mjs):
//
//   42["module.<id>", <data>, <sender's user id>]

import { htmlToText } from "./summary-fields.js";

export const EVENT_TYPES = ["chat_message", "dice_roll", "token_move", "door_change", "scene_flag_change", "module_message"] as const;

export type EventType = (typeof EVENT_TYPES)[number];

/**
 * What a caller gets without naming types. Module messages are left out: they mean nothing
 * without knowing the module, and some modules send them constantly.
 */
export const DEFAULT_EVENT_TYPES: readonly EventType[] = EVENT_TYPES.filter((type) => type !== "module_message");

/** `type` and `user_id` are always present; the other fields depend on the type. */
export interface FoundryEvent {
  type: EventType;
  /** The user who made the change, or null for one Foundry made itself. */
  user_id: string | null;
  [field: string]: unknown;
}

type Doc = Record<string, unknown>;

/** Longest message text in an event. The whole message is a get_document away. */
const MAX_TEXT_LENGTH = 2000;

/** Longest module data, as JSON, in an event. Modules may relay whole images this way. */
const MAX_MODULE_DATA_LENGTH = 2000;

/** What counts as a move. Foundry also animates size changes as movement; those are not one here. */
const POSITION_FIELDS = ["x", "y", "elevation", "level"];

// Indexes are Foundry's CONST.WALL_DOOR_STATES and CONST.WALL_DOOR_TYPES.
const DOOR_STATES = ["closed", "open", "locked"];
const DOOR_TYPES = ["none", "door", "secret"];

const EVENT_FRAME = /^42\["(?:modifyDocument(?:Batch)?|module\.[^"]+)",/;

/** True for frames that may hold events. Checked on the prefix, so other frames are never parsed. */
export function isEventFrame(frame: string): boolean {
  return EVENT_FRAME.test(frame);
}

/** The events in one frame, in order. Frames and changes that are not events give []. Throws on broken JSON. */
export function eventsFromFrame(frame: string): FoundryEvent[] {
  if (!isEventFrame(frame)) return [];

  const [name, payload, senderId] = JSON.parse(frame.slice(2)) as [string, Doc | null, unknown];
  if (name.startsWith("module.")) return [moduleEvent(name.slice("module.".length), payload, senderId)];

  const responses = name === "modifyDocumentBatch" ? payload?.results : [payload];
  return Array.isArray(responses) ? responses.flatMap(eventsFromResponse) : [];
}

function moduleEvent(module: string, data: unknown, senderId: unknown): FoundryEvent {
  const event: FoundryEvent = {
    type: "module_message",
    user_id: typeof senderId === "string" ? senderId : null,
    module,
    data: data ?? null,
  };
  // Cutting JSON short would leave something unreadable, so it is all or nothing.
  if (JSON.stringify(event.data).length > MAX_MODULE_DATA_LENGTH) {
    event.data = null;
    event.data_omitted = true;
  }
  return event;
}

function eventsFromResponse(response: Doc | null): FoundryEvent[] {
  if (!response || response.error || !Array.isArray(response.result)) return [];

  const operation = (response.operation ?? {}) as Doc;
  // Editing a scene or token stored in a compendium does not change the world being played.
  if (operation.pack) return [];

  const userId = typeof response.userId === "string" ? response.userId : null;
  const docs = response.result as Doc[];

  switch (`${response.action} ${response.type}`) {
    case "create ChatMessage":
      return docs.map((doc) => messageEvent(doc, userId));
    case "update Token":
      return docs.flatMap((doc) => tokenEvent(doc, userId, sceneIdOf(operation)));
    case "update Wall":
      return docs.flatMap((doc) => doorEvent(doc, userId, sceneIdOf(operation)));
    case "update Scene":
      return docs.flatMap((doc) => flagEvent(doc, userId));
    default:
      return [];
  }
}

/** Tokens and walls are embedded: their scene is only named by the operation's "Scene.<id>" parent. */
function sceneIdOf(operation: Doc): string | null {
  const match = /^Scene\.([^.]+)$/.exec(String(operation.parentUuid ?? ""));
  return match ? match[1] : null;
}

/** A message that carries rolls is reported once, as a dice_roll. */
function messageEvent(doc: Doc, userId: string | null): FoundryEvent {
  const rolls = Array.isArray(doc.rolls) ? doc.rolls : [];
  const event: FoundryEvent = {
    type: rolls.length > 0 ? "dice_roll" : "chat_message",
    user_id: userId,
    message_id: doc._id,
  };

  const alias = (doc.speaker as Doc | undefined)?.alias;
  if (alias) event.speaker = alias;
  event.text = plainText(doc.content);
  if (doc.flavor) event.flavor = plainText(doc.flavor);
  if (rolls.length > 0) event.rolls = rolls.map(summarizeRoll);

  // Foundry sends secret messages to every client and hides them in its UI, so they arrive
  // here too. Say so, or the reader could repeat one to the table.
  if (Array.isArray(doc.whisper) && doc.whisper.length > 0) event.whisper = doc.whisper;
  if (doc.blind) event.blind = true;
  return event;
}

function plainText(html: unknown): string {
  const text = typeof html === "string" ? htmlToText(html) : "";
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text;
}

/** Foundry stores each roll as a JSON string. An unreadable one keeps the event, with nulls. */
function summarizeRoll(raw: unknown): Doc {
  let roll: Doc = {};
  try {
    roll = ((typeof raw === "string" ? JSON.parse(raw) : raw) ?? {}) as Doc;
  } catch {
    // Nothing to add: the nulls below are the report.
  }

  return { formula: roll.formula ?? null, total: roll.total ?? null, dice: diceIn(roll) };
}

/**
 * The dice that counted in a roll. Dropped and rerolled dice stay in Foundry's data marked
 * inactive, and are left out. Pools ("{2d6,1d8}kh") and parentheses hold whole rolls of their own.
 */
function diceIn(roll: Doc | undefined): Doc[] {
  const terms = Array.isArray(roll?.terms) ? (roll.terms as Doc[]) : [];
  return terms.flatMap((term) => {
    const results = Array.isArray(term?.results) ? (term.results as Doc[]) : [];
    if (term?.faces !== undefined) {
      return [{ faces: term.faces, results: results.filter((die) => die.active !== false).map((die) => die.result) }];
    }
    if (Array.isArray(term?.rolls)) {
      // A pool's results line up with its rolls and say which of them were kept.
      return (term.rolls as Doc[]).filter((_, i) => results[i]?.active !== false).flatMap(diceIn);
    }
    return diceIn(term?.roll as Doc | undefined);
  });
}

function tokenEvent(doc: Doc, userId: string | null, sceneId: string | null): FoundryEvent[] {
  const moved = POSITION_FIELDS.filter((field) => field in doc);
  if (moved.length === 0) return [];
  return [
    {
      type: "token_move",
      user_id: userId,
      scene_id: sceneId,
      token_id: doc._id,
      ...Object.fromEntries(moved.map((field) => [field, doc[field]])),
    },
  ];
}

function doorEvent(doc: Doc, userId: string | null, sceneId: string | null): FoundryEvent[] {
  if (!("ds" in doc) && !("door" in doc)) return [];
  const event: FoundryEvent = { type: "door_change", user_id: userId, scene_id: sceneId, wall_id: doc._id };
  // A value this code does not know is passed on as the number Foundry sent.
  if ("ds" in doc) event.state = DOOR_STATES[doc.ds as number] ?? doc.ds;
  if ("door" in doc) event.door_type = DOOR_TYPES[doc.door as number] ?? doc.door;
  return [event];
}

function flagEvent(doc: Doc, userId: string | null): FoundryEvent[] {
  if (!isObject(doc.flags) || Object.keys(doc.flags).length === 0) return [];

  const removed: string[] = [];
  const flags = flagsSet(doc.flags, "", removed);
  const event: FoundryEvent = { type: "scene_flag_change", user_id: userId, scene_id: doc._id };
  if (Object.keys(flags).length > 0) event.flags = flags;
  if (removed.length > 0) event.removed_flags = removed;
  return [event];
}

/** Marks an update instruction, rather than a value, in v14's JSON (OPERATOR_IDENTIFIER in its source). */
const OPERATOR_KEY = "__$OPERATOR$__";

/**
 * The flags an update set, with the dotted paths of those it removed added to `removed`.
 * A removal is written as a key to set, so passing it on raw would read as a new value:
 * v13 sends { "-=name": null } and v14 { name: { "__$OPERATOR$__": "ForcedDeletion" } }.
 * Both also have a "replace, don't merge" form, which is unwrapped to the value.
 */
function flagsSet(changes: Doc, path: string, removed: string[]): Doc {
  const set: Doc = {};
  for (const [key, value] of Object.entries(changes)) {
    const name = key.replace(/^[-=]=/, "");
    const operator = isObject(value) ? value[OPERATOR_KEY] : undefined;

    if (key.startsWith("-=") || operator === "ForcedDeletion") {
      removed.push(path + name);
    } else if (operator === "ForcedReplacement") {
      set[name] = (value as Doc).value;
    } else if (isObject(value) && Object.keys(value).length > 0) {
      const inner = flagsSet(value, `${path}${name}.`, removed);
      if (Object.keys(inner).length > 0) set[name] = inner;
    } else {
      set[name] = value;
    }
  }
  return set;
}

function isObject(value: unknown): value is Doc {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
