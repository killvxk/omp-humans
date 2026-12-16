import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  BEHUMANS_CUSTOM_TYPE,
  listPersonaCompletions,
  loadPersonaFile,
  personaFromBranch,
  readSharedPersona,
  writeSharedPersona,
  type Persona,
  type PersonaEntryData,
} from "./lib/persona.ts";

const STATUS_KEY = "behumans";
const USAGE = [
  "/behumans <人设文件>  载入或替换当前人设（追加到主会话与子代理 system prompt 末尾）",
  "/behumans            查看当前人设",
  "/behumans --clear    卸下人设",
].join("\n");

type AnyContext = ExtensionContext | ExtensionCommandContext;
type NotifyLevel = "info" | "warning" | "error";

interface ContextLike {
  cwd?: string;
  agent?: { kind?: string };
  ui?: {
    notify?: (message: string, type?: NotifyLevel) => void;
    setStatus?: (key: string, text: string | undefined) => void;
  };
  sessionManager?: {
    getBranch?: () => unknown;
    getEntries?: () => unknown;
  };
}

// Extension contexts carry runtime-only agent/ui fields beyond the static library types.
function asContextLike(ctx: AnyContext): ContextLike {
  return ctx as unknown as ContextLike;
}

export default function behumansExtension(pi: ExtensionAPI) {
  let persona: Persona | null = null;
  let restored = false;
  let lastCwd = process.cwd();

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function notify(ctx: AnyContext, message: string, type: NotifyLevel = "info"): void {
    try {
      asContextLike(ctx).ui?.notify?.(message, type);
    } catch {
      // UI notifications are best-effort.
    }
  }

  function setStatus(ctx: AnyContext, text: string | undefined): void {
    try {
      asContextLike(ctx).ui?.setStatus?.(STATUS_KEY, text);
    } catch {
      // Status bar updates are best-effort.
    }
  }

  function applyStatus(ctx: AnyContext): void {
    setStatus(ctx, persona ? `人设：${path.basename(persona.path)}` : undefined);
  }

  function readBranch(ctx: AnyContext): unknown {
    try {
      const sm = asContextLike(ctx).sessionManager;
      if (typeof sm?.getBranch === "function") return sm.getBranch();
      if (typeof sm?.getEntries === "function") return sm.getEntries();
    } catch {
      // Fall through to an empty branch.
    }
    return [];
  }

  function syncFromSession(ctx: AnyContext): void {
    const context = asContextLike(ctx);
    if (context.agent?.kind === "sub") return;
    lastCwd = context.cwd || lastCwd;
    persona = personaFromBranch(readBranch(ctx) as readonly unknown[] | null | undefined);
    restored = true;
    writeSharedPersona(persona);
    applyStatus(ctx);
  }

  function ensureRestored(ctx: AnyContext): void {
    if (!restored) {
      syncFromSession(ctx);
    } else {
      lastCwd = asContextLike(ctx).cwd || lastCwd;
    }
  }

  function appendPersonaEntry(ctx: AnyContext, data: PersonaEntryData): boolean {
    try {
      pi.appendEntry(BEHUMANS_CUSTOM_TYPE, data);
      return true;
    } catch (error) {
      notify(ctx, "会话持久化失败：" + errorText(error), "warning");
      return false;
    }
  }

  pi.setLabel("behumans");

  pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
    try {
      syncFromSession(ctx);
    } catch {
      // Keep the extension alive even if session state is unavailable.
    }
  });

  pi.on("session_switch", async (_event: unknown, ctx: ExtensionContext) => {
    try {
      syncFromSession(ctx);
    } catch {
      // Keep the extension alive even if session state is unavailable.
    }
  });

  pi.on("session_branch", async (_event: unknown, ctx: ExtensionContext) => {
    try {
      syncFromSession(ctx);
    } catch {
      // Keep the extension alive even if session state is unavailable.
    }
  });

  pi.on("session_tree", async (_event: unknown, ctx: ExtensionContext) => {
    try {
      syncFromSession(ctx);
    } catch {
      // Keep the extension alive even if session state is unavailable.
    }
  });

  pi.on("before_agent_start", async (event: unknown, ctx: ExtensionContext) => {
    const eventRecord = (event && typeof event === "object" ? event : {}) as { systemPrompt?: unknown };
    const current = Array.isArray(eventRecord.systemPrompt) ? (eventRecord.systemPrompt as string[]) : [];
    if (asContextLike(ctx).agent?.kind === "sub") {
      const inherited = readSharedPersona();
      if (!inherited) return undefined;
      if (current.includes(inherited.content)) return undefined;
      return { systemPrompt: [...current, inherited.content] };
    }
    try {
      ensureRestored(ctx);
    } catch {
      // Lazy restoration is best-effort.
    }
    if (!persona) return undefined;
    if (current.includes(persona.content)) return undefined;
    return { systemPrompt: [...current, persona.content] };
  });

  pi.registerCommand("behumans", {
    description: "载入人设文件并追加到主会话与子代理 system prompt（/behumans <人设文件>）",
    getArgumentCompletions: (argumentPrefix: string) => {
      try {
        return listPersonaCompletions(argumentPrefix, lastCwd);
      } catch {
        return null;
      }
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      try {
        const context = asContextLike(ctx);
        if (context.agent?.kind !== "sub") ensureRestored(ctx);
        const raw = String(args ?? "").trim();

        if (raw === "") {
          if (persona) {
            notify(ctx, `当前人设：${persona.path}（${persona.content.length} 字符）`, "info");
          } else {
            notify(ctx, `未载入人设。\n${USAGE}`, "info");
          }
          return;
        }

        if (raw === "--help" || raw === "-h") {
          notify(ctx, USAGE, "info");
          return;
        }

        if (raw === "--clear" || raw === "--off" || raw === "off") {
          persona = null;
          restored = true;
          if (context.agent?.kind !== "sub") writeSharedPersona(null);
          appendPersonaEntry(ctx, { version: 1, path: null });
          setStatus(ctx, undefined);
          notify(ctx, "已卸下人设，恢复 omp 默认 system prompt", "info");
          return;
        }

        const result = loadPersonaFile(raw, context.cwd || lastCwd);
        if (!result.ok) {
          notify(ctx, result.error, "error");
          return;
        }

        persona = result.persona;
        restored = true;
        lastCwd = context.cwd || lastCwd;
        if (context.agent?.kind !== "sub") writeSharedPersona(persona);
        appendPersonaEntry(ctx, { version: 1, path: persona.path, content: persona.content });
        applyStatus(ctx);
        notify(ctx, `已载入人设：${persona.path}（${persona.content.length} 字符）`, "info");
      } catch (error) {
        notify(ctx, "操作失败：" + errorText(error), "error");
      }
    },
  });
}
