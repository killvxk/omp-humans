import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BEHUMANS_CUSTOM_TYPE = "behumans";

export interface Persona {
  path: string;
  content: string;
}

export interface PersonaEntryData {
  version: 1;
  path: string | null;
  content?: string;
}

export interface CompletionItem {
  value: string;
  label: string;
  description?: string;
}

function resolveSharedStatePath(): string {
  const fromEnv = process.env.BEHUMANS_SHARED_STATE;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const fallback = path.join(os.tmpdir(), `omp-behumans-${process.pid}.json`);
  process.env.BEHUMANS_SHARED_STATE = fallback;
  return fallback;
}

export const BEHUMANS_SHARED_STATE_PATH: string = resolveSharedStatePath();

export function parsePersonaArg(raw: string): string {
  let text = String(raw ?? "").trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      text = text.slice(1, -1);
    }
  }
  if (text === "~") return os.homedir();
  if (text.startsWith("~/") || text.startsWith("~\\")) {
    return path.join(os.homedir(), text.slice(2));
  }
  return text;
}

export function resolvePersonaPath(raw: string, cwd: string): string {
  return path.resolve(cwd || process.cwd(), parsePersonaArg(raw));
}

export function loadPersonaFile(
  raw: string,
  cwd: string,
): { ok: true; persona: Persona } | { ok: false; error: string } {
  const abs = resolvePersonaPath(raw, cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    if (code === "ENOENT") return { ok: false, error: `找不到人设文件：${abs}` };
    return { ok: false, error: `无法访问人设文件：${abs}（${message}）` };
  }
  if (!stat.isFile()) return { ok: false, error: `不是文件：${abs}` };
  let text: string;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `读取失败：${abs}（${message}）` };
  }
  const content = text.replace(/^\uFEFF/, "").trim();
  if (content.length === 0) return { ok: false, error: `人设文件为空：${abs}` };
  return { ok: true, persona: { path: abs, content } };
}

export function personaFromBranch(entries: readonly unknown[] | null | undefined): Persona | null {
  if (!Array.isArray(entries)) return null;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.type !== "custom" || record.customType !== BEHUMANS_CUSTOM_TYPE) continue;
    const data = record.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const dataRecord = data as Record<string, unknown>;
    if (dataRecord.path === null) return null;
    if (
      typeof dataRecord.path === "string" &&
      dataRecord.path.length > 0 &&
      typeof dataRecord.content === "string" &&
      dataRecord.content.trim().length > 0
    ) {
      return { path: dataRecord.path, content: dataRecord.content };
    }
    return null;
  }
  return null;
}

const PERSONA_COMPLETION_EXTS: Record<string, true> = {
  ".md": true,
  ".markdown": true,
  ".txt": true,
};

export function listPersonaCompletions(prefix: string, cwd: string): CompletionItem[] | null {
  const text = String(prefix ?? "");
  if (text.length === 0) return null;
  if (/\s/.test(text)) return null;
  if (text.includes('"') || text.includes("'")) return null;

  const slashIndex = text.lastIndexOf("/");
  const backslashIndex = text.lastIndexOf("\\");
  const idx = Math.max(slashIndex, backslashIndex);
  const dirPart = idx >= 0 ? text.slice(0, idx) : "";
  const sep = idx >= 0 ? text[idx] : "/";
  const base = idx >= 0 ? text.slice(idx + 1) : text;
  if (base.length === 0) return null;

  let targetInput: string;
  if (idx < 0) {
    targetInput = ".";
  } else if (dirPart === "") {
    targetInput = sep;
  } else if (/^[A-Za-z]:$/.test(dirPart)) {
    targetInput = dirPart + sep;
  } else {
    targetInput = parsePersonaArg(dirPart);
  }

  const targetDir = path.resolve(cwd || process.cwd(), targetInput);
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const baseLower = base.toLowerCase();
  const matched: string[] = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    let isFile = false;
    try {
      if (dirent.isFile()) {
        isFile = true;
      } else if (dirent.isSymbolicLink()) {
        isFile = fs.statSync(path.join(targetDir, name)).isFile();
      }
    } catch {
      continue;
    }
    if (!isFile) continue;
    if (PERSONA_COMPLETION_EXTS[path.extname(name).toLowerCase()] !== true) continue;
    if (!name.toLowerCase().startsWith(baseLower)) continue;
    matched.push(name);
  }

  matched.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const limited = matched.slice(0, 50);
  if (limited.length === 0) return null;

  return limited.map(name => {
    const valuePath = idx >= 0 ? dirPart + sep + name : name;
    const value = (/\s/.test(valuePath) ? `"${valuePath}"` : valuePath) + " ";
    return { value, label: name, description: "人设文件" };
  });
}

export function writeSharedPersona(persona: Persona | null): void {
  try {
    const payload = persona
      ? { version: 1 as const, path: persona.path, content: persona.content }
      : { version: 1 as const, path: null };
    const serialized = JSON.stringify(payload);
    const tmpPath = `${BEHUMANS_SHARED_STATE_PATH}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpPath, serialized, { mode: 0o600 });
      fs.renameSync(tmpPath, BEHUMANS_SHARED_STATE_PATH);
    } catch {
      try {
        fs.writeFileSync(BEHUMANS_SHARED_STATE_PATH, serialized, { mode: 0o600 });
      } catch {
        // Shared state is only a bridge for subagents; ignore I/O failures.
      }
    }
  } catch {
    // Ignore serialization failures as well.
  }
}

export function readSharedPersona(): Persona | null {
  try {
    const raw = fs.readFileSync(BEHUMANS_SHARED_STATE_PATH, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.path === null) return null;
    if (typeof record.path !== "string" || record.path.length === 0) return null;
    if (typeof record.content !== "string" || record.content.trim().length === 0) return null;
    return { path: record.path, content: record.content };
  } catch {
    return null;
  }
}
