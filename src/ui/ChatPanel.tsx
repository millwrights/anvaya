import { useEffect, useRef, useState } from "react";
import { useApp } from "@/app/store";
import { AI_PRESETS, aiConfigured, loadAiConfig, saveAiConfig, type AiConfig } from "@/ai/config";
import { buildFromMermaid, generateDiagram } from "@/ai/diagram";
import { requestChange } from "@/ai/modify";
import { applyOps, type ApplyResult } from "@/ai/ops";

// Development only: lets the browser test harness run the same change path the chat uses.
if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).anvayaApplyOps = applyOps;
import { looksLikeMermaid } from "@/ai/mermaid";
import {
  loadChat,
  newTurnId,
  saveChat,
  type ChatFile,
  type ChatTurn,
  type LoadedChat,
} from "@/ai/history";
import {
  createDiagram,
  currentDiagram,
  isPreviewing,
  onWorkspaceChange,
} from "@/workspace/backend";
import { applyCaPath, loadCaPath, pickCaFile, saveCaPath } from "@/workspace/tls";

function summarize(res: ApplyResult): string {
  const parts: string[] = [];
  if (res.added) parts.push(`added ${res.added}`);
  if (res.updated) parts.push(`updated ${res.updated}`);
  if (res.removed) parts.push(`removed ${res.removed}`);
  if (res.linked) parts.push(`linked ${res.linked}`);
  return parts.length ? parts.join(", ") : "no changes";
}

const EMPTY: LoadedChat = { chat: { schema: "", turns: [] } };

// Docked chat that changes the open diagram from plain-language requests. Each
// message applies as one undo step; the conversation is saved per diagram.
export function ChatPanel() {
  const open = useApp((s) => s.chatOpen);
  const setOpen = useApp((s) => s.setChatOpen);
  const engine = useApp((s) => s.engine);
  const sidebarOpen = useApp((s) => s.sidebarOpen);

  const [diagram, setDiagram] = useState<string | null>(currentDiagram());
  const [loaded, setLoaded] = useState<LoadedChat>(EMPTY);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [cfg, setCfg] = useState<AiConfig>(loadAiConfig);
  const [showSettings, setShowSettings] = useState(false);
  const [caPath, setCaPath] = useState(loadCaPath);
  const busyRef = useRef(false);
  const diagramRef = useRef<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const turns = loaded.chat.turns;

  // Load the history for whichever diagram is open, and follow switches.
  const sync = async () => {
    const name = currentDiagram();
    diagramRef.current = name;
    setDiagram(name);
    if (!name) return setLoaded(EMPTY);
    setLoaded(await loadChat(name));
  };

  useEffect(() => {
    void applyCaPath();
    void sync();
    return onWorkspaceChange(() => {
      if (!busyRef.current && currentDiagram() !== diagramRef.current) void sync();
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [turns.length, open]);

  if (!open) return null;

  const update = (patch: Partial<AiConfig>) => {
    const next = { ...cfg, ...patch };
    setCfg(next);
    saveAiConfig(next);
  };

  const chooseCa = async () => {
    const path = await pickCaFile().catch(() => null);
    if (path) {
      saveCaPath(path);
      setCaPath(path);
    }
  };

  const clearCa = () => {
    saveCaPath("");
    setCaPath("");
  };

  const assistant = (
    text: string,
    extra: Partial<ChatTurn> = {},
  ): ChatTurn => ({ id: newTurnId(), at: new Date().toISOString(), role: "assistant", text, ...extra });

  const userTurn = (text: string): ChatTurn => ({
    id: newTurnId(),
    at: new Date().toISOString(),
    role: "user",
    text,
  });

  /** Append turns to a diagram's saved history (and to the panel if it's the open one). */
  const commit = async (name: string, base: LoadedChat, add: ChatTurn[]) => {
    const next: ChatFile = { ...base.chat, turns: [...base.chat.turns, ...add] };
    try {
      await saveChat(name, base, next);
      if (diagramRef.current === name) setLoaded({ chat: next });
    } catch (e) {
      // Read-only or unsaved: keep the turns on screen, and say why.
      if (diagramRef.current === name) setLoaded({ ...base, chat: next });
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  const guard = (): string | null => {
    if (!engine || !diagram) return "Open a diagram first.";
    if (isPreviewing()) return "Leave the read-only history view to change the diagram with AI.";
    if (!aiConfigured(cfg)) return "Set up your model in ⚙ settings first.";
    return null;
  };

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    const blocked = guard();
    if (blocked) return setNote(blocked);
    if (!engine || !diagram) return;

    busyRef.current = true;
    setBusy(true);
    setNote(null);
    setInput("");
    const base = loaded;
    const me = userTurn(text);
    try {
      if (looksLikeMermaid(text)) {
        const r = buildFromMermaid(engine, text);
        await commit(diagram, base, [
          me,
          assistant(`Built “${r.title ?? "diagram"}” from Mermaid: ${r.nodeCount} shapes, ${r.edgeCount} links.`),
        ]);
      } else {
        const prior = base.chat.turns
          .filter((t) => !t.error)
          .map((t) => ({ role: t.role, text: t.text }));
        const reply = await requestChange(cfg, prior, text);
        const res = applyOps(engine, reply.ops, { arrange: true });
        const summary = summarize(res);
        const skipped = [...reply.skipped, ...res.skipped];
        await commit(diagram, base, [
          me,
          assistant(reply.reply || (res.added + res.updated + res.removed + res.linked ? "Done." : "No change needed."), {
            ops: reply.ops,
            summary,
            changes: res.changes,
            model: cfg.model,
            ...(skipped.length ? { skipped } : {}),
          }),
        ]);
      }
    } catch (e) {
      await commit(diagram, base, [
        me,
        { id: newTurnId(), at: new Date().toISOString(), role: "assistant", text: "", error: e instanceof Error ? e.message : String(e) },
      ]);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  // Start a new diagram from this message (its own history, sidebar entry).
  const newDiagram = async () => {
    const text = input.trim();
    if (!text || busy) return;
    const blocked = guard();
    if (blocked) return setNote(blocked);
    if (!engine) return;

    busyRef.current = true;
    setBusy(true);
    setNote(null);
    setInput("");
    const title = text.split(/\s+/).slice(0, 6).join(" ");
    try {
      await createDiagram(title);
      const name = currentDiagram();
      if (!name) throw new Error("Could not create the diagram.");
      const me = userTurn(text);
      let reply: ChatTurn;
      try {
        const r = await generateDiagram(cfg, engine, text);
        reply = assistant(`Created “${r.title ?? title}”: ${r.nodeCount} shapes, ${r.edgeCount} links.`, {
          model: cfg.model,
        });
      } catch (e) {
        reply = { id: newTurnId(), at: new Date().toISOString(), role: "assistant", text: "", error: e instanceof Error ? e.message : String(e) };
      }
      const base = await loadChat(name);
      busyRef.current = false;
      await commit(name, base, [me, reply]);
      await sync();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  const configured = aiConfigured(cfg);
  // The preset whose endpoint and model match the current settings (-1 when custom).
  const presetIndex = AI_PRESETS.findIndex(
    (p) => p.cfg.provider === cfg.provider && p.cfg.baseUrl === cfg.baseUrl && p.cfg.model === cfg.model,
  );

  return (
    <div className="chat-panel" style={{ left: sidebarOpen ? 228 : 16 }} onPointerDown={(e) => e.stopPropagation()}>
      <div className="chat-head">
        <strong>✨ Chat</strong>
        <span className="chat-diagram" title={diagram ?? ""}>
          {diagram ? diagram.replace(/\.anvaya$/, "") : "No diagram"}
        </span>
        <button
          className={`chat-icon ${showSettings ? "on" : ""}`}
          title="Model settings"
          onClick={() => setShowSettings((v) => !v)}
        >
          ⚙
        </button>
        <button className="chat-icon" title="Close" onClick={() => setOpen(false)}>
          ✕
        </button>
      </div>

      {showSettings && (
        <div className="ai-settings chat-settings">
          <label className="ai-field">
            <span>Preset</span>
            <select
              value={presetIndex >= 0 ? String(presetIndex) : "custom"}
              onChange={(e) => {
                const p = AI_PRESETS[Number(e.target.value)];
                if (p) update({ ...p.cfg });
              }}
            >
              {AI_PRESETS.map((p, i) => (
                <option key={p.label} value={i}>
                  {p.label}
                </option>
              ))}
              <option value="custom" disabled>
                Custom
              </option>
            </select>
          </label>
          {presetIndex >= 0 && <p className="ai-note">{AI_PRESETS[presetIndex].hint}</p>}
          <label className="ai-field">
            <span>Provider API</span>
            <select value={cfg.provider} onChange={(e) => update({ provider: e.target.value as AiConfig["provider"] })}>
              <option value="openai">OpenAI-compatible</option>
              <option value="anthropic">Anthropic</option>
            </select>
          </label>
          <label className="ai-field">
            <span>Base URL</span>
            <input value={cfg.baseUrl} spellCheck={false} onChange={(e) => update({ baseUrl: e.target.value })} placeholder="https://api.openai.com/v1" />
          </label>
          <label className="ai-field">
            <span>Model</span>
            <input value={cfg.model} spellCheck={false} onChange={(e) => update({ model: e.target.value })} placeholder="gpt-4o-mini" />
          </label>
          <label className="ai-field">
            <span>API key</span>
            <input type="password" value={cfg.apiKey} spellCheck={false} onChange={(e) => update({ apiKey: e.target.value })} placeholder="Blank for local models" />
          </label>
          <div className="ai-field">
            <span>Private CA (optional)</span>
            <div className="ai-ca">
              <input value={caPath} readOnly spellCheck={false} placeholder="None — uses the macOS Keychain" title={caPath} />
              <button type="button" onClick={() => void chooseCa()}>Choose…</button>
              {caPath && (
                <button type="button" onClick={clearCa}>Clear</button>
              )}
            </div>
          </div>
          <p className="ai-note">
            Stored on this machine and sent only to the endpoint above. For “UnknownIssuer” errors, install your CA in Keychain Access (Always Trust) or choose its file here.
          </p>
        </div>
      )}

      <div className="chat-log" ref={logRef}>
        {turns.length === 0 && (
          <div className="chat-empty">
            Describe a change, for example “add a Redis cache between the API and the database”. Every message updates the diagram. ⌘Z undoes the last change.
          </div>
        )}
        {turns.map((t) => (
          <div key={t.id} className={`chat-msg ${t.role} ${t.error ? "error" : ""}`}>
            {t.error ? <span>⚠ {t.error}</span> : <span>{t.text}</span>}
            {t.role === "assistant" && t.summary && <div className="chat-meta">{t.summary}</div>}
            {t.role === "assistant" && Array.isArray(t.changes) && t.changes.length > 0 && (
              <ul className="chat-changes">
                {(t.changes as string[]).map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            )}
            {Array.isArray(t.skipped) && t.skipped.length > 0 && (
              <div className="chat-meta warn">Not applied: {(t.skipped as string[]).join("; ")}</div>
            )}
          </div>
        ))}
        {busy && <div className="chat-msg assistant pending">Working on it…</div>}
      </div>

      {(note || loaded.readOnly || loaded.notice) && (
        <div className="chat-note">{note ?? loaded.readOnly ?? loaded.notice}</div>
      )}

      <div className="chat-compose">
        <textarea
          value={input}
          rows={2}
          placeholder={configured ? "Ask for a change…" : "Set up your model in ⚙ first"}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKey}
          disabled={busy}
        />
        <div className="chat-actions">
          <button className="chat-secondary" onClick={() => void newDiagram()} disabled={busy || !input.trim()} title="Start a new diagram from this message">
            New diagram
          </button>
          <button className="chat-primary" onClick={() => void send()} disabled={busy || !input.trim()}>
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
