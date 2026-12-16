import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import behumansExtension from "../extension/behumans.ts";
import {
  BEHUMANS_CUSTOM_TYPE,
  BEHUMANS_SHARED_STATE_PATH,
  listPersonaCompletions,
  loadPersonaFile,
  parsePersonaArg,
  personaFromBranch,
  readSharedPersona,
  writeSharedPersona,
  type CompletionItem,
} from "../extension/lib/persona.ts";

type AgentKind = "main" | "sub";

interface TestAgent {
  kind: AgentKind;
  id: string;
  name: string;
  depth: number;
}

interface TestContext {
  cwd: string;
  agent: TestAgent;
  sessionManager: {
    getBranch?: () => unknown[];
    getEntries?: () => unknown[];
  };
  hasUI: boolean;
  ui: {
    notify: (message: string, type?: string) => void;
    setStatus: (key: string, text: string | undefined) => void;
  };
}

type EventHandler = (event: unknown, ctx: TestContext) => unknown | Promise<unknown>;

interface CommandOptions {
  description: string;
  getArgumentCompletions: (prefix: string) => CompletionItem[] | null;
  handler: (args: string, ctx: TestContext) => Promise<void>;
}

interface HarnessOptions {
  kind?: AgentKind;
  cwd?: string;
  branch?: unknown[];
}

interface Harness {
  commands: Map<string, CommandOptions>;
  events: Map<string, EventHandler>;
  entries: unknown[];
  branch: unknown[];
  notes: { message: string; type?: string }[];
  statuses: { key: string; text: string | undefined }[];
  ctx: TestContext;
  appendError: { value?: Error };
  lastLabel: { value?: string };
  run(args: string, ctxOverride?: TestContext): Promise<void>;
  hook(name: string, event?: unknown, ctxOverride?: TestContext): Promise<unknown>;
  subCtx(): TestContext;
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "behumans-test-"));
  tempDirs.push(dir);
  return dir;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const commands = new Map<string, CommandOptions>();
  const events = new Map<string, EventHandler>();
  const entries: unknown[] = [];
  const branch = options.branch ?? [];
  const notes: { message: string; type?: string }[] = [];
  const statuses: { key: string; text: string | undefined }[] = [];
  const appendError: { value?: Error } = {};
  const lastLabel: { value?: string } = {};
  const cwd = options.cwd ?? makeTempDir();
  const kind = options.kind ?? "main";

  const pi = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    setLabel(label: string) {
      lastLabel.value = label;
    },
    on(name: string, handler: EventHandler) {
      events.set(name, handler);
    },
    registerCommand(name: string, opts: CommandOptions) {
      commands.set(name, opts);
    },
    appendEntry(customType: string, data: unknown) {
      if (appendError.value) throw appendError.value;
      const entry = { type: "custom", customType, data };
      entries.push(entry);
      branch.push(entry);
    },
  };
  behumansExtension(pi as unknown as Parameters<typeof behumansExtension>[0]);

  const ctx: TestContext = {
    cwd,
    agent:
      kind === "main"
        ? { kind: "main", id: "Main", name: "main", depth: 0 }
        : { kind: "sub", id: "Sub", name: "sub", depth: 1 },
    sessionManager: { getBranch: () => branch },
    hasUI: true,
    ui: {
      notify(message: string, type?: string) {
        notes.push({ message, type });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.push({ key, text });
      },
    },
  };

  return {
    commands,
    events,
    entries,
    branch,
    notes,
    statuses,
    ctx,
    appendError,
    lastLabel,
    async run(args: string, ctxOverride?: TestContext) {
      const command = commands.get("behumans");
      if (!command) throw new Error("behumans command not registered");
      await command.handler(args, ctxOverride ?? ctx);
    },
    async hook(name: string, event: unknown = {}, ctxOverride?: TestContext) {
      const handler = events.get(name);
      if (!handler) throw new Error(`event not registered: ${name}`);
      return handler(event, ctxOverride ?? ctx);
    },
    subCtx(): TestContext {
      return {
        ...ctx,
        agent: { kind: "sub", id: "SubCtx", name: "sub", depth: 1 },
        sessionManager: { getBranch: () => [] },
      };
    },
  };
}

function loadedEntry(abs: string, content: string) {
  return { type: "custom", customType: BEHUMANS_CUSTOM_TYPE, data: { version: 1, path: abs, content } };
}

function clearEntry() {
  return { type: "custom", customType: BEHUMANS_CUSTOM_TYPE, data: { version: 1, path: null } };
}

let sharedStateBackup: string | null | undefined;

beforeEach(() => {
  sharedStateBackup = undefined;
  try {
    sharedStateBackup = fs.readFileSync(BEHUMANS_SHARED_STATE_PATH, "utf8");
  } catch {
    sharedStateBackup = undefined;
  }
  fs.rmSync(BEHUMANS_SHARED_STATE_PATH, { force: true });
});

afterEach(() => {
  fs.rmSync(BEHUMANS_SHARED_STATE_PATH, { force: true });
  if (typeof sharedStateBackup === "string") {
    fs.writeFileSync(BEHUMANS_SHARED_STATE_PATH, sharedStateBackup);
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  sharedStateBackup = undefined;
});

describe("注册与基础状态", () => {
  test("注册命令、默认无人设、空参提示", async () => {
    const h = createHarness();
    expect(h.lastLabel.value).toBe("behumans");
    expect(h.commands.has("behumans")).toBe(true);
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE", "TOOLS"] })).toBeUndefined();
    await h.run("");
    expect(h.notes.at(-1)?.message).toContain("未载入人设");
    expect(h.notes.at(-1)?.type).toBe("info");
  });
});

describe("载入并追加", () => {
  test("加载人设、持久化、主/子会话追加、幂等与重复载入", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "persona.md");
    fs.writeFileSync(abs, "\uFEFF你是测试人设。\n\n只输出回复正文本身。\n");
    const content = "你是测试人设。\n\n只输出回复正文本身。";
    const h = createHarness({ cwd: dir });

    await h.run("persona.md");
    expect(h.notes.at(-1)?.message).toContain("已载入人设");
    expect(h.notes.at(-1)?.message).toContain(abs);
    expect(h.statuses.at(-1)).toEqual({ key: "behumans", text: "人设：persona.md" });

    expect(h.entries).toHaveLength(1);
    expect(h.entries[0]).toEqual({
      type: "custom",
      customType: "behumans",
      data: { version: 1, path: abs, content },
    });

    const mainEvent = { systemPrompt: ["BASE", "TOOLS"] };
    expect(await h.hook("before_agent_start", mainEvent)).toEqual({
      systemPrompt: ["BASE", "TOOLS", content],
    });
    expect(await h.hook("before_agent_start", mainEvent, h.subCtx())).toEqual({
      systemPrompt: ["BASE", "TOOLS", content],
    });
    expect(
      await h.hook("before_agent_start", { systemPrompt: ["BASE", "TOOLS", content] }),
    ).toBeUndefined();

    await h.run("persona.md");
    await h.run("persona.md");
    expect(h.entries).toHaveLength(3);
    expect(await h.hook("before_agent_start", mainEvent)).toEqual({
      systemPrompt: ["BASE", "TOOLS", content],
    });

    await h.run("--clear");
    expect(await h.hook("before_agent_start", mainEvent, h.subCtx())).toBeUndefined();
  });
});

describe("替换人设与子代理动态继承", () => {
  test("子代理每回合从共享状态读取最新人设", async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "a.md"), "人设A内容");
    fs.writeFileSync(path.join(dir, "b.md"), "人设B内容");
    const h = createHarness({ cwd: dir });
    await h.run("a.md");

    const sub = createHarness({ kind: "sub", cwd: dir, branch: [] });
    const event = { systemPrompt: ["BASE"] };
    expect(await sub.hook("before_agent_start", event)).toEqual({
      systemPrompt: ["BASE", "人设A内容"],
    });

    await h.run("b.md");
    const mainResult = await h.hook("before_agent_start", event);
    expect(mainResult).toEqual({ systemPrompt: ["BASE", "人设B内容"] });
    expect(h.statuses.at(-1)).toEqual({ key: "behumans", text: "人设：b.md" });

    expect(await sub.hook("before_agent_start", event)).toEqual({
      systemPrompt: ["BASE", "人设B内容"],
    });
    expect(await sub.hook("before_agent_start", { systemPrompt: ["BASE", "人设A内容"] })).toEqual({
      systemPrompt: ["BASE", "人设A内容", "人设B内容"],
    });

    await h.run("--clear");
    expect(await sub.hook("before_agent_start", event)).toBeUndefined();
  });
});

describe("加载失败保留旧人设", () => {
  test("不存在、空白文件、目录都报错且不改变原状态", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "persona.md");
    fs.writeFileSync(abs, "原始人设");
    fs.writeFileSync(path.join(dir, "blank.md"), "  \n\t \n");
    fs.mkdirSync(path.join(dir, "folder"));
    const h = createHarness({ cwd: dir });
    await h.run("persona.md");
    expect(h.entries).toHaveLength(1);
    const event = { systemPrompt: ["BASE"] };

    for (const bad of ["missing.md", "blank.md", "folder"]) {
      await h.run(bad);
      expect(h.notes.at(-1)?.type).toBe("error");
      expect(h.entries).toHaveLength(1);
      expect(await h.hook("before_agent_start", event)).toEqual({
        systemPrompt: ["BASE", "原始人设"],
      });
    }
  });
});

describe("引号与空格路径", () => {
  test("带空格路径可用引号或无引号载入", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "my persona.md");
    fs.writeFileSync(abs, "空格路径人设");
    const h = createHarness({ cwd: dir });

    await h.run('"my persona.md"');
    expect(h.notes.at(-1)?.message).toContain("已载入人设");
    expect(h.notes.at(-1)?.message).toContain(abs);

    await h.run("my persona.md");
    expect(h.notes.at(-1)?.message).toContain("已载入人设");
    expect(h.entries).toHaveLength(2);
    for (const entry of h.entries as { data: { path: string } }[]) {
      expect(entry.data.path).toBe(abs);
    }
  });
});

describe("卸载", () => {
  test("--clear 写入卸载记录并清空状态，off/--off 等效", async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "persona.md"), "待卸载人设");
    const h = createHarness({ cwd: dir });
    await h.run("persona.md");
    await h.run("--clear");

    expect(h.entries.at(-1)).toEqual(clearEntry());
    expect(h.statuses.at(-1)).toEqual({ key: "behumans", text: undefined });
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toBeUndefined();
    await h.run("--clear");
    expect(h.entries).toHaveLength(3);

    for (const keyword of ["off", "--off"]) {
      await h.run("persona.md");
      await h.run(keyword);
      expect(h.entries.at(-1)).toEqual(clearEntry());
      expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toBeUndefined();
    }
  });
});

describe("会话恢复", () => {
  test("session_start 从分支条目恢复人设并重设状态栏", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "persona.md");
    const loadedBranch = [loadedEntry(abs, "恢复的人设")];
    const h = createHarness({ cwd: dir, branch: [...loadedBranch] });
    await h.hook("session_start", {});
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toEqual({
      systemPrompt: ["BASE", "恢复的人设"],
    });
    expect(h.statuses.at(-1)).toEqual({ key: "behumans", text: "人设：persona.md" });
  });

  test("最新条目为卸载记录时清空，且不再回溯更早条目", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "persona.md");
    const branch = [loadedEntry(abs, "旧人设"), clearEntry()];
    const h = createHarness({ cwd: dir, branch: [...branch] });
    await h.hook("session_start", {});
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toBeUndefined();
  });

  test("无关条目与畸形条目处理", () => {
    const abs = "/tmp/x/persona.md";
    expect(personaFromBranch([])).toBeNull();
    expect(personaFromBranch(null)).toBeNull();
    expect(personaFromBranch(undefined)).toBeNull();
    expect(
      personaFromBranch([null, { type: "custom", customType: BEHUMANS_CUSTOM_TYPE, data: {} }]),
    ).toBeNull();
    expect(personaFromBranch([{ type: "reset_boundary" }])).toBeNull();

    const branch = [
      null,
      { type: "custom", customType: "other", data: { path: "/tmp/other.md", content: "无关" } },
      { type: "label", label: "checkpoint" },
      loadedEntry(abs, "有效人设"),
      { type: "reset_boundary" },
      { type: "compaction" },
      { type: "custom", customType: "other", data: {} },
    ];
    expect(personaFromBranch(branch)).toEqual({ path: abs, content: "有效人设" });

    branch.push({
      type: "custom",
      customType: BEHUMANS_CUSTOM_TYPE,
      data: { path: 123, content: "坏数据" },
    });
    expect(personaFromBranch(branch)).toBeNull();

    branch.push({
      type: "custom",
      customType: BEHUMANS_CUSTOM_TYPE,
      data: { path: "/tmp/y.md", content: "   " },
    });
    expect(personaFromBranch(branch)).toBeNull();
  });

  test("各会话切换事件都触发恢复，new + 空分支清空", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "persona.md");
    const loadedBranch = [loadedEntry(abs, "分支人设")];

    const restoreCases: { name: string; event: unknown }[] = [
      { name: "session_switch", event: { reason: "resume" } },
      { name: "session_switch", event: { reason: "fork" } },
      { name: "session_branch", event: {} },
      { name: "session_tree", event: {} },
    ];
    for (const item of restoreCases) {
      const h = createHarness({ cwd: dir, branch: [...loadedBranch] });
      await h.hook(item.name, item.event);
      expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toEqual({
        systemPrompt: ["BASE", "分支人设"],
      });
    }

    const h = createHarness({ cwd: dir, branch: [...loadedBranch] });
    await h.hook("session_start", {});
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toEqual({
      systemPrompt: ["BASE", "分支人设"],
    });
    h.branch.length = 0;
    await h.hook("session_switch", { reason: "new" });
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toBeUndefined();
  });

  test("未触发会话事件时首次 before_agent_start 懒恢复", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "persona.md");
    const h = createHarness({ cwd: dir, branch: [loadedEntry(abs, "懒恢复人设")] });
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toEqual({
      systemPrompt: ["BASE", "懒恢复人设"],
    });
  });

  test("子代理 session_start 不清主状态，子代理通过共享状态继承", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "persona.md");
    fs.writeFileSync(abs, "人设");
    const h = createHarness({ cwd: dir });
    await h.run("persona.md");
    const shared = readSharedPersona();
    expect(shared?.path).toBe(abs);

    await h.hook("session_start", {}, h.subCtx());
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toEqual({
      systemPrompt: ["BASE", "人设"],
    });
    expect(readSharedPersona()?.path).toBe(abs);

    const sub = createHarness({ kind: "sub", cwd: dir, branch: [] });
    await sub.hook("session_start", {});
    expect(await sub.hook("before_agent_start", { systemPrompt: ["BASE"] })).toEqual({
      systemPrompt: ["BASE", "人设"],
    });

    await h.run("--clear");
    expect(await sub.hook("before_agent_start", { systemPrompt: ["BASE"] })).toBeUndefined();
  });

  test("/clear 后仍保留人设，再 --clear 才清除", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "persona.md");
    const branch: unknown[] = [
      loadedEntry(abs, "清零后人设"),
      { type: "reset_boundary" },
    ];
    const h = createHarness({ cwd: dir, branch: [...branch] });
    await h.hook("session_start", {});
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toEqual({
      systemPrompt: ["BASE", "清零后人设"],
    });

    branch.push(clearEntry());
    const h2 = createHarness({ cwd: dir, branch: [...branch] });
    await h2.hook("session_start", {});
    expect(await h2.hook("before_agent_start", { systemPrompt: ["BASE"] })).toBeUndefined();
  });
});

describe("补全", () => {
  test("文件补全、目录过滤、引号空格、目录前缀", async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "alice.md"), "A");
    fs.writeFileSync(path.join(dir, "albert.txt"), "B");
    fs.writeFileSync(path.join(dir, "notes.json"), "{}");
    fs.mkdirSync(path.join(dir, "alice.dir.md"));
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "bob.md"), "Bob");
    fs.writeFileSync(path.join(dir, "my persona.md"), "My");

    const h = createHarness({ cwd: dir });
    await h.hook("session_start", {});
    const command = h.commands.get("behumans");
    if (!command) throw new Error("command missing");
    const complete = command.getArgumentCompletions;

    const al = complete("al");
    expect(al).toEqual([
      { value: "albert.txt ", label: "albert.txt", description: "人设文件" },
      { value: "alice.md ", label: "alice.md", description: "人设文件" },
    ]);
    for (const item of al ?? []) {
      expect(item.value.endsWith(" ")).toBe(true);
      expect(item.description).toBe("人设文件");
    }
    expect(al?.some(item => item.label === "notes.json")).toBe(false);
    expect(al?.some(item => item.label === "alice.dir.md")).toBe(false);

    expect(complete("sub/bo")).toEqual([
      { value: "sub/bob.md ", label: "bob.md", description: "人设文件" },
    ]);
    expect(complete("alice.dir")).toBeNull();
    expect(complete("my")).toEqual([
      { value: '"my persona.md" ', label: "my persona.md", description: "人设文件" },
    ]);
    expect(complete("")).toBeNull();
    expect(complete("alice.md ")).toBeNull();
    expect(complete("nope")).toBeNull();
  });
});

describe("写入失败与兜底", () => {
  test("appendEntry 抛错时保留内存人设并提示 warning", async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "persona.md"), "失败仍生效的人设");
    const h = createHarness({ cwd: dir });
    h.appendError.value = new Error("disk full");

    await expect(h.run("persona.md")).resolves.toBeUndefined();
    expect(h.entries).toHaveLength(0);
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toEqual({
      systemPrompt: ["BASE", "失败仍生效的人设"],
    });
    const warning = h.notes.find(note => note.type === "warning");
    expect(warning?.message).toContain("会话持久化失败");
    expect(warning?.message).toContain("disk full");
  });

  test("sessionManager 只有 getEntries 时仍能懒恢复", async () => {
    const dir = makeTempDir();
    const abs = path.join(dir, "persona.md");
    const h = createHarness({ cwd: dir, branch: [loadedEntry(abs, "getEntries 人设")] });
    h.ctx.sessionManager = { getEntries: () => h.branch };
    expect(await h.hook("before_agent_start", { systemPrompt: ["BASE"] })).toEqual({
      systemPrompt: ["BASE", "getEntries 人设"],
    });
  });
});

describe("纯函数单测", () => {
  test("parsePersonaArg 处理引号与家目录", () => {
    expect(parsePersonaArg("~/x.md")).toBe(path.join(os.homedir(), "x.md"));
    expect(parsePersonaArg("~\\x.md")).toBe(path.join(os.homedir(), "x.md"));
    expect(parsePersonaArg("~")).toBe(os.homedir());
    expect(parsePersonaArg("~foo")).toBe("~foo");
    expect(parsePersonaArg('"~/quoted.md"')).toBe(path.join(os.homedir(), "quoted.md"));
    expect(parsePersonaArg("'~/single.md'")).toBe(path.join(os.homedir(), "single.md"));
    expect(parsePersonaArg('"~\\win.md"')).toBe(path.join(os.homedir(), "win.md"));
    expect(parsePersonaArg('"unmatched.md')).toBe('"unmatched.md');
    expect(parsePersonaArg("'unmatched.md")).toBe("'unmatched.md");
    expect(parsePersonaArg('"  padded.md  "')).toBe("  padded.md  ");
  });

  test("personaFromBranch 边界输入", () => {
    expect(personaFromBranch([])).toBeNull();
    expect(personaFromBranch(null)).toBeNull();
    expect(personaFromBranch([{ type: "reset_boundary" }])).toBeNull();
    expect(
      personaFromBranch([null, { type: "custom", customType: BEHUMANS_CUSTOM_TYPE, data: {} }]),
    ).toBeNull();
    expect(personaFromBranch([{ type: "custom", customType: BEHUMANS_CUSTOM_TYPE, data: null }])).toBeNull();
    expect(personaFromBranch([{ type: "custom", customType: BEHUMANS_CUSTOM_TYPE, data: [] }])).toBeNull();
  });

  test("loadPersonaFile 错误前缀", () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "empty.md"), " \n\t ");
    fs.mkdirSync(path.join(dir, "adir.md"));

    const empty = loadPersonaFile("empty.md", dir);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error.startsWith("人设文件为空：")).toBe(true);

    const notFile = loadPersonaFile("adir.md", dir);
    expect(notFile.ok).toBe(false);
    if (!notFile.ok) expect(notFile.error.startsWith("不是文件：")).toBe(true);

    const missing = loadPersonaFile("nope.md", dir);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.startsWith("找不到人设文件：")).toBe(true);
  });

  test("共享状态读写与损坏兜底", () => {
    const persona = { path: path.join(makeTempDir(), "a.md"), content: "共享人设" };
    writeSharedPersona(persona);
    expect(readSharedPersona()).toEqual(persona);

    writeSharedPersona(null);
    expect(readSharedPersona()).toBeNull();

    fs.writeFileSync(BEHUMANS_SHARED_STATE_PATH, "{not json");
    expect(readSharedPersona()).toBeNull();

    fs.writeFileSync(BEHUMANS_SHARED_STATE_PATH, JSON.stringify({ path: 42, content: "x" }));
    expect(readSharedPersona()).toBeNull();

    fs.writeFileSync(BEHUMANS_SHARED_STATE_PATH, JSON.stringify({ path: "/a.md", content: "   " }));
    expect(readSharedPersona()).toBeNull();

    fs.rmSync(BEHUMANS_SHARED_STATE_PATH, { force: true });
    expect(readSharedPersona()).toBeNull();
  });

  test("listPersonaCompletions 纯函数路径处理", () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "a.md"), "A");
    fs.writeFileSync(path.join(dir, "b.MARKDOWN"), "B");
    fs.writeFileSync(path.join(dir, "c.txt"), "C");
    fs.writeFileSync(path.join(dir, "d.json"), "D");
    let symlinksCreated = false;
    try {
      fs.symlinkSync(path.join(dir, "a.md"), path.join(dir, "link.md"));
      fs.symlinkSync(path.join(dir, "missing.md"), path.join(dir, "broken.md"));
      symlinksCreated = true;
    } catch {
      symlinksCreated = false;
    }

    expect(listPersonaCompletions("", dir)).toBeNull();
    expect(listPersonaCompletions("a ", dir)).toBeNull();
    expect(listPersonaCompletions('"a', dir)).toBeNull();
    expect(listPersonaCompletions("missing", dir)).toBeNull();
    expect(listPersonaCompletions(".", dir)).toBeNull();
    const matches = listPersonaCompletions(path.join(dir, "a"), dir);
    expect(matches).toEqual([
      { value: path.join(dir, "a.md") + " ", label: "a.md", description: "人设文件" },
    ]);
    if (symlinksCreated) {
      const links = listPersonaCompletions(path.join(dir, "link"), dir);
      expect(links?.map(item => item.label)).toEqual(["link.md"]);
      const broken = listPersonaCompletions(path.join(dir, "broken"), dir);
      expect(broken).toBeNull();
    }
  });
});
