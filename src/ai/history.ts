// Conversation history for the AI chat, one file per diagram in the workspace
// (`chat/<diagram>.chat.json`). Compatibility rules:
//   • Every file carries its schema version ("anvaya/chat@N").
//   • Older versions are upgraded in memory by a migration; the file is only
//     rewritten in the current version, when the user sends a new message.
//   • Unknown fields are never dropped, so a turn written by a newer build keeps
//     its extra data when this build saves the file.
//   • A file from a NEWER version is read-only here and is never overwritten.
//   • A file that is not valid JSON is backed up before a fresh history starts.

import { readAuxFile, writeAuxFile } from "@/workspace/backend";

export const CHAT_VERSION = 1;
export const CHAT_SCHEMA = `anvaya/chat@${CHAT_VERSION}`;

/** File name of a diagram's chat history inside the workspace's chat folder. */
const chatFile = (diagram: string) => `${diagram}.chat.json`;

export interface ChatTurn {
  id: string;
  at: string; // ISO timestamp
  role: "user" | "assistant";
  text: string;
  /** Operations applied for an assistant turn (for review and future undo). */
  ops?: unknown[];
  /** One-line result, e.g. "Added 2 shapes, linked 2." */
  summary?: string;
  model?: string;
  error?: string;
  [extra: string]: unknown;
}

export interface ChatFile {
  schema: string;
  turns: ChatTurn[];
  [extra: string]: unknown;
}

export interface LoadedChat {
  chat: ChatFile;
  /** Set when the file exists but this build must not write to it. */
  readOnly?: string;
  /** Set when a broken file was moved aside before starting fresh. */
  notice?: string;
}

/** Upgrade a file written by an older version to the current shape. */
const MIGRATIONS: Record<number, (raw: ChatFile) => ChatFile> = {
  // Example for a future version: 1: (raw) => ({ ...raw, schema: "anvaya/chat@2" }),
};

function emptyChat(): ChatFile {
  return { schema: CHAT_SCHEMA, turns: [] };
}

function versionOf(schema: unknown): number | null {
  const m = typeof schema === "string" ? /^anvaya\/chat@(\d+)$/.exec(schema) : null;
  return m ? Number(m[1]) : null;
}

/** Read and interpret a chat file's text. Never throws. */
export function parseChat(text: string | null): LoadedChat {
  if (!text) return { chat: emptyChat() };
  let raw: ChatFile;
  try {
    raw = JSON.parse(text) as ChatFile;
  } catch {
    return { chat: emptyChat(), notice: "The chat history file was damaged and has been set aside." };
  }
  const version = versionOf(raw?.schema);
  if (version === null) {
    return { chat: emptyChat(), notice: "The chat history file is in an unknown format; it will be backed up before a new history starts." };
  }
  if (version > CHAT_VERSION) {
    return {
      chat: { ...raw, turns: Array.isArray(raw.turns) ? raw.turns : [] },
      readOnly: `This history was written by a newer version of Anvaya (chat@${version}). It is shown read-only.`,
    };
  }
  let upgraded = raw;
  for (let v = version; v < CHAT_VERSION; v++) {
    const step = MIGRATIONS[v];
    if (step) upgraded = step(upgraded);
  }
  return {
    chat: { ...upgraded, schema: CHAT_SCHEMA, turns: Array.isArray(upgraded.turns) ? upgraded.turns : [] },
  };
}

/** Load the history for one diagram. */
export async function loadChat(diagram: string): Promise<LoadedChat> {
  let text: string | null = null;
  try {
    text = await readAuxFile(chatFile(diagram));
  } catch {
    return { chat: emptyChat(), notice: "Could not read the chat history." };
  }
  return parseChat(text);
}

/**
 * Save the history. Refuses when the file came from a newer version, and moves a
 * damaged file to a `.bak` copy first, so nothing is lost silently.
 */
export async function saveChat(diagram: string, loaded: LoadedChat, next: ChatFile): Promise<void> {
  if (loaded.readOnly) throw new Error(loaded.readOnly);
  if (loaded.notice) {
    const damaged = await readAuxFile(chatFile(diagram)).catch(() => null);
    if (damaged) await writeAuxFile(`${diagram}.chat.${Date.now()}.bak`, damaged);
  }
  await writeAuxFile(chatFile(diagram), JSON.stringify(next, null, 2) + "\n");
}

export function newTurnId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}
