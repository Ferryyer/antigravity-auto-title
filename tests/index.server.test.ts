import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  TITLE_METADATA_KEY,
  buildGeneratorContext,
  canRename,
  createAutoTitleHandler,
  deriveInitialTitle,
  resolveConfig,
  resolvePaseoBin,
  resolvePluginDir,
} from "../index.server.ts";

test("canRename protects manual titles and allows initial or plugin-managed titles", () => {
  const initial = "Fix token expiry in auth service";
  assert.equal(canRename(null, undefined, initial), true);
  assert.equal(canRename("", undefined, initial), true);
  assert.equal(canRename(initial, undefined, initial), true);
  assert.equal(canRename("Custom user title", undefined, initial), false);

  const generated = "🧩 auth-service | Fix token expiry";
  assert.equal(canRename(generated, generated, initial), true);
  assert.equal(canRename("User edited this", generated, initial), false);
});

test("deriveInitialTitle normalizes first line up to 60 characters", () => {
  assert.equal(deriveInitialTitle("  First   line  \nSecond line"), "First line");
  assert.equal(deriveInitialTitle("x".repeat(80)).length, 60);
});

test("input limits do not leave half of a supplementary character", () => {
  const atLimit = (limit: number) => "中".repeat(limit - 1) + "𠮷" + "文";
  const context = buildGeneratorContext({
    currentTitle: "Working",
    cwd: "D:\\example\\project",
    originalGoal: atLimit(800),
    recentUserEntries: [{ turnId: "t", text: atLimit(1200) }],
    recentTurnsLimit: 1,
  });
  assert.equal(context.project_hint, "project");
  assert.equal(deriveInitialTitle(atLimit(60)), "中".repeat(59));
  assert.equal(context.original_goal, "中".repeat(799));
  assert.equal(context.recent_turns[0].messages[0].text, "中".repeat(1199));
  assert.equal(deriveInitialTitle("中".repeat(58) + "𠮷文"), "中".repeat(58) + "𠮷");
});

test("buildGeneratorContext slices recent turns and extracts project_hint basename", () => {
  const ctx = buildGeneratorContext({
    currentTitle: null,
    cwd: "/workspace/my-project",
    originalGoal: "Implement standalone generator",
    recentUserEntries: [
      { turnId: "t1", text: "Turn 1" },
      { turnId: "t2", text: "Turn 2" },
      { turnId: "t3", text: "Turn 3" },
    ],
    recentTurnsLimit: 2,
  });

  assert.equal(ctx.current_title, "");
  assert.equal(ctx.project_hint, "my-project");
  assert.equal(ctx.recent_turns.length, 2);
  assert.deepEqual(
    ctx.recent_turns.map((t) => t.id),
    ["t2", "t3"],
  );
});

test("resolvePaseoBin prefers PASEO_BIN then PATH lookup", () => {
  assert.equal(
    resolvePaseoBin({ PASEO_BIN: "/custom/bin/paseo" } as NodeJS.ProcessEnv, "/home/u", () => false),
    "/custom/bin/paseo",
  );

  const fromPath = resolvePaseoBin(
    { PATH: "/usr/bin:/opt/tools/bin" } as NodeJS.ProcessEnv,
    "/home/u",
    (candidate) => candidate === "/opt/tools/bin/paseo",
  );
  assert.equal(fromPath, "/opt/tools/bin/paseo");
});

test("resolvePluginDir and resolveConfig honor env vars and config.json without hardcoded paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "aat-test-"));
  try {
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        enabled: true,
        recent_turns: 3,
        model_timeout_seconds: 10,
      }),
      "utf8",
    );

    const cfg = resolveConfig(
      {
        PASEO_HOME: join(dir, "paseo-home"),
        PASEO_BIN: "/usr/local/bin/paseo",
        ANTIGRAVITY_AUTO_TITLE_CONFIG: cfgPath,
        ANTIGRAVITY_AUTO_TITLE_PYTHON: "/usr/bin/python3",
      } as NodeJS.ProcessEnv,
      dir,
      dir,
    );

    assert.equal(cfg.enabled, true);
    assert.equal(cfg.recentTurns, 3);
    assert.equal(cfg.generatorTimeoutMs, 12000);
    assert.equal(cfg.paths.paseoHome, join(dir, "paseo-home"));
    assert.equal(cfg.paths.paseoBin, "/usr/local/bin/paseo");
    assert.equal(cfg.paths.pythonBin, "/usr/bin/python3");
    assert.equal(cfg.paths.generatorPath, join(dir, "generate-title.py"));
    assert.ok(resolvePluginDir().endsWith("antigravity-auto-title"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createAutoTitleHandler renames agent, records metadata, and updates single-member workspace", async () => {
  const renamedCalls: Array<{ agentId: string; title: string }> = [];
  const metadataCalls: Array<Record<string, unknown>> = [];
  const workspaceTitles: string[] = [];

  const snapshotAgent = {
    id: "agent-1",
    archivedAt: null,
    activeTurn: null,
    title: "Fix webhook retry bug",
    lastUserMessageAt: "2026-01-01T00:00:00Z",
    metadata: {},
  };

  const paseoMock = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async ({ direction }: { direction: string }) => ({
            epoch: 1,
            agent: snapshotAgent,
            entries:
              direction === "tail"
                ? [{ turnId: "turn-1", item: { type: "user_message", text: "Fix webhook retry bug" } }]
                : [{ turnId: "turn-1", item: { type: "user_message", text: "Fix webhook retry bug" } }],
          }),
        },
        refresh: async () => ({ agent: snapshotAgent }),
        setMetadata: async (data: Record<string, unknown>) => {
          metadataCalls.push(data);
        },
      }),
      list: async () => ({
        entries: [{ agent: { ...snapshotAgent, workspaceId: "ws-1", title: renamedCalls.at(-1)?.title } }],
        pageInfo: { hasMore: false },
      }),
    },
    workspaces: {
      ref: () => ({
        refresh: async () => ({
          id: "ws-1",
          title: "Fix webhook retry bug",
          archivingAt: null,
        }),
        setTitle: async (title: string) => {
          workspaceTitles.push(title);
        },
      }),
    },
  };

  const handler = createAutoTitleHandler({
    config: resolveConfig({} as NodeJS.ProcessEnv, "/tmp", "/tmp"),
    runGenerator: async () => "🧩 webhook-worker | Fix retry bug",
    renameAgent: async (agentId, title) => {
      renamedCalls.push({ agentId, title });
    },
  });

  await handler(
    {
      agent: {
        id: "agent-1",
        provider: "antigravity",
        background: false,
        parentAgentId: null,
        cwd: "/workspace/repo",
        workspaceId: "ws-1",
      },
      turnId: "turn-1",
      outcome: { kind: "completed" },
    },
    { paseo: paseoMock as never, signal: new AbortController().signal },
  );

  assert.deepEqual(renamedCalls, [
    { agentId: "agent-1", title: "🧩 webhook-worker | Fix retry bug" },
  ]);
  assert.deepEqual(metadataCalls, [
    { [TITLE_METADATA_KEY]: "🧩 webhook-worker | Fix retry bug" },
  ]);
  assert.deepEqual(workspaceTitles, ["🧩 webhook-worker | Fix retry bug"]);
});

test("createAutoTitleHandler skips manual titles without invoking generator", async () => {
  let generatorInvoked = false;
  const snapshotAgent = {
    id: "agent-2",
    archivedAt: null,
    activeTurn: null,
    title: "My Custom Manual Title",
    lastUserMessageAt: "2026-01-01T00:00:00Z",
    metadata: { [TITLE_METADATA_KEY]: "🧩 old | Old title" },
  };

  const paseoMock = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({
            epoch: 1,
            agent: snapshotAgent,
            entries: [{ turnId: "turn-2", item: { type: "user_message", text: "Continue" } }],
          }),
        },
        refresh: async () => ({ agent: snapshotAgent }),
        setMetadata: async () => {},
      }),
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
    },
    workspaces: {
      ref: () => ({
        refresh: async () => null,
        setTitle: async () => {},
      }),
    },
  };

  const handler = createAutoTitleHandler({
    config: resolveConfig({} as NodeJS.ProcessEnv, "/tmp", "/tmp"),
    runGenerator: async () => {
      generatorInvoked = true;
      return "🧩 something | Else";
    },
    renameAgent: async () => {
      throw new Error("should not rename");
    },
  });

  await handler(
    {
      agent: {
        id: "agent-2",
        provider: "antigravity",
        cwd: "/workspace/repo",
      },
      turnId: "turn-2",
      outcome: { kind: "completed" },
    },
    { paseo: paseoMock as never, signal: new AbortController().signal },
  );

  assert.equal(generatorInvoked, false);
});

async function runManagedTurn(options: {
  more?: boolean;
  joined?: boolean;
  archived?: boolean;
  active?: boolean;
  titleChanged?: boolean;
  messageAfterRename?: boolean;
  activeAfterRename?: boolean;
  metadataChanged?: boolean;
  agentEdited?: boolean;
  workspaceEdited?: boolean;
  archiving?: boolean;
  generatorFailure?: boolean;
} = {}) {
  const previous = "🧩 Queue | Add retries";
  const next = "🧩 Queue | Test retries";
  const snapshot = {
    id: "agent",
    workspaceId: "workspace",
    title: previous,
    metadata: { [TITLE_METADATA_KEY]: previous },
    lastUserMessageAt: "2026-01-01T00:00:00Z",
  };
  const writes: string[] = [];
  const ref = {
    timeline: {
      refetch: async () => ({
        epoch: 1,
        agent: snapshot,
        entries: [{ turnId: "turn", item: { type: "user_message", text: "Test retry logic" } }],
      }),
    },
    refresh: async () => ({
      agent: {
        ...snapshot,
        title: options.agentEdited ? "Hand picked" : previous,
        metadata: options.metadataChanged ? {} : snapshot.metadata,
        archivedAt: options.archived ? "2026-01-02" : null,
        activeTurn: options.active ? { id: "next" } : null,
      },
    }),
    setMetadata: async () => { writes.push("metadata"); },
  };
  const workspace = {
    refresh: async () => ({
      id: snapshot.workspaceId,
      title: options.workspaceEdited && writes.length ? "Team plan" : previous,
      archivingAt: options.archiving ? "2026-01-02" : null,
    }),
    setTitle: async () => { writes.push("workspace"); },
  };
  const paseo = {
    agents: {
      ref: () => ref,
      list: async () => {
        const current = {
          ...snapshot,
          title: options.titleChanged ? "Hand picked" : next,
          activeTurn: options.activeAfterRename ? { id: "next" } : null,
          lastUserMessageAt: options.messageAfterRename ? "2026-01-02" : snapshot.lastUserMessageAt,
        };
        const entries = [{ agent: current }];
        if (options.joined && writes.length) {
          entries.push({ agent: { ...current, id: "other" } });
        }
        return { entries, pageInfo: { hasMore: Boolean(options.more) } };
      },
    },
    workspaces: { ref: () => workspace },
  };
  const handler = createAutoTitleHandler({
    config: resolveConfig({}, tmpdir(), tmpdir()),
    runGenerator: async () => {
      if (options.generatorFailure) throw new Error("marker from subprocess stderr");
      return next;
    },
    renameAgent: async () => { writes.push("agent"); },
  });
  await handler(
    {
      agent: { ...snapshot, provider: "antigravity", cwd: "repo" },
      turnId: "turn",
      outcome: { kind: "completed" },
    },
    { paseo: paseo as never, signal: new AbortController().signal },
  );
  return writes;
}

test("a managed workspace still needs a complete single-agent snapshot after the rename", async () => {
  assert.deepEqual(await runManagedTurn(), ["agent", "metadata", "workspace"]);
  for (const options of [
    { joined: true }, { more: true }, { titleChanged: true },
    { workspaceEdited: true }, { archiving: true },
    { activeAfterRename: true }, { messageAfterRename: true },
  ]) {
    assert.deepEqual(await runManagedTurn(options), ["agent", "metadata"], JSON.stringify(options));
  }
});

test("new activity, archive, edits and metadata changes stop a stale agent update", async () => {
  for (const options of [
    { archived: true }, { active: true }, { agentEdited: true }, { metadataChanged: true },
  ]) {
    assert.deepEqual(await runManagedTurn(options), [], JSON.stringify(options));
  }
});

test("config and generator warnings contain no file paths or subprocess messages", async (t) => {
  const notices: string[] = [];
  t.mock.method(console, "warn", (...values: unknown[]) => notices.push(values.join(" ")));
  const dir = mkdtempSync(join(tmpdir(), "marker-"));
  try {
    const cfg = join(dir, "invalid.json");
    writeFileSync(cfg, "marker");
    resolveConfig({ ANTIGRAVITY_AUTO_TITLE_CONFIG: cfg }, dir, dir);
    assert.deepEqual(await runManagedTurn({ generatorFailure: true }), []);
    assert.equal(notices.length, 2);
    assert.match(notices[1], /generate a title/);
    assert.doesNotMatch(notices.join(" "), /marker/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Keep timestamps equal so stale results cannot be rejected by a clock comparison alone.
function overlappingTurns(pauseAt: "generate" | "rename" = "generate") {
  const started = deferred();
  const release = deferred();
  const generated: string[] = [];
  const writes: string[] = [];
  let active = 0;
  let peak = 0;
  let latest = "one";
  let title = "Initial goal";
  let metadata: Record<string, string> = {};
  let archived = false;
  let running = false;
  let failFirst = false;
  let pauseRead: Promise<void> | undefined;
  let epoch = 1;
  const snapshot = () => ({
    id: "test-agent", title, metadata: { ...metadata },
    lastUserMessageAt: "2026-01-01T00:00:00Z",
    activeTurn: running ? { id: "busy" } : null,
    archivedAt: archived ? "2026-01-02" : null,
  });
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async ({ direction }: { direction: string }) => {
            const result = {
              epoch, agent: snapshot(),
              entries: [direction === "tail"
                ? { turnId: latest, item: { type: "user_message", text: "Goal " + latest } }
                : { turnId: "one", item: { type: "user_message", text: "Initial goal" } }],
            };
            const wait = pauseRead;
            pauseRead = undefined;
            if (wait) await wait;
            return result;
          },
        },
        refresh: async () => ({ agent: snapshot() }),
        setMetadata: async (values: Record<string, string>) => {
          metadata = { ...metadata, ...values };
          writes.push("metadata " + values[TITLE_METADATA_KEY]);
        },
      }),
    },
  };
  const handler = createAutoTitleHandler({
    config: resolveConfig({}, "fixture", "."),
    runGenerator: async input => {
      const turn = input.recent_turns.at(-1)!.id;
      generated.push(turn);
      peak = Math.max(peak, ++active);
      try {
        if (turn === "one" && pauseAt === "generate") {
          started.resolve();
          await release.promise;
          if (failFirst) throw new Error("synthetic failure");
        }
        return "Title " + turn;
      } finally {
        active--;
      }
    },
    renameAgent: async (_, value) => {
      title = value;
      writes.push("agent " + value);
      if (pauseAt === "rename" && value === "Title one") {
        started.resolve();
        await release.promise;
      }
    },
  });
  function notify(turnId: string, signal = new AbortController().signal, kind = "completed") {
    return handler(
      { agent: { id: "test-agent", provider: "antigravity", cwd: "repo" }, turnId, outcome: { kind } },
      { paseo: paseo as never, signal },
    );
  }
  return {
    notify, generated, writes, started: started.promise, release: release.resolve,
    complete(turnId: string, signal?: AbortSignal) {
      latest = turnId;
      return notify(turnId, signal);
    },
    peak: () => peak,
    advanceWithoutHook() { latest = "later"; },
    changeEpoch() { epoch++; },
    holdRead(until: Promise<void>) { pauseRead = until; },
    edit() { title = "Manual title"; },
    archive() { archived = true; },
    resume() { running = true; },
    reject() { failFirst = true; },
  };
}

const settleHooks = () => new Promise<void>(resolve => setImmediate(resolve));

test("overlapping completions coalesce to the most recent turn in the live timeline", async () => {
  const session = overlappingTurns();
  const first = session.complete("one");
  await session.started;
  const second = session.complete("two");
  await settleHooks();
  const third = session.complete("three");
  await settleHooks();
  const late = session.notify("two");
  const duplicate = session.notify("three");
  await settleHooks();
  session.release();
  await Promise.all([first, second, third, late, duplicate]);
  assert.deepEqual(session.generated, ["one", "three"]);
  assert.deepEqual(session.writes, ["agent Title three", "metadata Title three"]);
  assert.equal(session.peak(), 1);
});

test("waiting work rechecks ownership, archive and activity before generation", async () => {
  for (const change of ["edit", "archive", "resume"] as const) {
    const session = overlappingTurns();
    const first = session.complete("one");
    await session.started;
    const next = session.complete("two");
    await settleHooks();
    session[change]();
    session.release();
    await Promise.all([first, next]);
    assert.deepEqual(session.generated, ["one"], change);
    assert.deepEqual(session.writes, [], change);
  }
});

test("duplicate, failed and out-of-order notifications do not cancel a valid title", async () => {
  const session = overlappingTurns();
  const first = session.complete("one");
  await session.started;
  await session.notify("one");
  await session.notify("old");
  await session.notify("failed", new AbortController().signal, "failed");
  session.release();
  await first;
  assert.deepEqual(session.generated, ["one"]);
  assert.deepEqual(session.writes, ["agent Title one", "metadata Title one"]);
});

test("a rejected generator releases its slot for the next turn", async t => {
  t.mock.method(console, "warn", () => {});
  const session = overlappingTurns();
  session.reject();
  const first = session.complete("one");
  await session.started;
  const next = session.complete("two");
  await settleHooks();
  session.release();
  await Promise.all([first, next]);
  assert.deepEqual(session.generated, ["one", "two"]);
  assert.deepEqual(session.writes, ["agent Title two", "metadata Title two"]);
});

test("cancelling a waiting callback releases it without reviving the obsolete result", async () => {
  const session = overlappingTurns();
  const first = session.complete("one");
  await session.started;
  const cancel = new AbortController();
  const next = session.complete("two", cancel.signal);
  await settleHooks();
  cancel.abort();
  await next;
  session.release();
  await first;
  assert.deepEqual(session.writes, []);
  await session.complete("three");
  assert.deepEqual(session.generated, ["one", "three"]);
  assert.deepEqual(session.writes, ["agent Title three", "metadata Title three"]);
});

test("a turn arriving during rename waits for the acknowledged title metadata", async () => {
  const session = overlappingTurns("rename");
  const one = session.complete("one");
  await session.started;
  const two = session.complete("two");
  await settleHooks();
  assert.deepEqual(session.writes, ["agent Title one"]);
  session.release();
  await Promise.all([one, two]);
  assert.deepEqual(session.writes, [
    "agent Title one", "metadata Title one", "agent Title two", "metadata Title two",
  ]);
});

test("an unseen later turn with the same timestamp prevents a stale write", async () => {
  const session = overlappingTurns();
  const one = session.complete("one");
  await session.started;
  session.advanceWithoutHook();
  session.release();
  await one;
  assert.deepEqual(session.writes, []);
});

test("a cancelled active callback does not cancel another turn's signal", async () => {
  const session = overlappingTurns();
  const cancel = new AbortController();
  const first = session.complete("one", cancel.signal);
  await session.started;
  const next = session.complete("two");
  await settleHooks();
  cancel.abort();
  session.release();
  await Promise.all([first, next]);
  assert.deepEqual(session.writes, ["agent Title two", "metadata Title two"]);
});

test("an older timeline read resolving late cannot steal the waiting slot", async () => {
  const session = overlappingTurns();
  const one = session.complete("one");
  await session.started;
  const reading = deferred();
  session.holdRead(reading.promise);
  const two = session.complete("two");
  const three = session.complete("three");
  await settleHooks();
  reading.resolve();
  await settleHooks();
  session.release();
  await Promise.all([one, two, three]);
  assert.deepEqual(session.generated, ["one", "three"]);
  assert.deepEqual(session.writes, ["agent Title three", "metadata Title three"]);
});

test("a rewritten timeline invalidates the verdict even when it reuses a turn ID", async () => {
  const session = overlappingTurns();
  const one = session.complete("one");
  await session.started;
  session.changeEpoch();
  session.release();
  await one;
  assert.deepEqual(session.writes, []);
});

test("separate agents generate independently even when their turn IDs match", async () => {
  const started = deferred();
  const release = deferred();
  const writes: string[] = [];
  const handler = createAutoTitleHandler({
    config: resolveConfig({}, "fixture", "."),
    runGenerator: async input => {
      if (input.project_hint === "first") {
        started.resolve();
        await release.promise;
      }
      return "Title " + input.project_hint;
    },
    renameAgent: async (id, title) => { writes.push(id + " " + title); },
  });
  function run(id: string) {
    const agent = { id, provider: "antigravity", cwd: id, title: "Default" };
    const paseo = {
      agents: {
        ref: () => ({
          timeline: { refetch: async () => ({
            epoch: 1, agent,
            entries: [{ turnId: "shared", item: { type: "user_message", text: "Default" } }],
          }) },
          refresh: async () => ({ agent }),
          setMetadata: async () => {},
        }),
      },
    };
    return handler(
      { agent, turnId: "shared", outcome: { kind: "completed" } },
      { paseo: paseo as never, signal: new AbortController().signal },
    );
  }
  const first = run("first");
  await started.promise;
  await run("second");
  assert.deepEqual(writes, ["second Title second"]);
  release.resolve();
  await first;
  assert.deepEqual(writes, ["second Title second", "first Title first"]);
});

test("hook timeout follows model seconds unless an explicit millisecond limit wins", t => {
  const root = mkdtempSync(join(tmpdir(), "title-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "config.json");
  const env = { ANTIGRAVITY_AUTO_TITLE_CONFIG: path };
  const timeout = (extra: NodeJS.ProcessEnv = {}) =>
    resolveConfig({ ...env, ...extra }, root, root).generatorTimeoutMs;
  assert.equal(timeout(), 22000);
  for (const seconds of [3, 10, 26, 60]) {
    for (const value of [seconds, String(seconds)]) {
      writeFileSync(path, JSON.stringify({ model_timeout_seconds: value }));
      assert.equal(timeout(), Math.min(28000, seconds * 1000 + 2000));
      assert.equal(timeout({ ANTIGRAVITY_AUTO_TITLE_TIMEOUT: "" }), timeout());
    }
  }
  for (const [seconds, ms] of [["3", 5000], [" 15 ", 17000], ["30", 28000], ["60", 28000]] as const) {
    assert.equal(timeout({ ANTIGRAVITY_AUTO_TITLE_TIMEOUT: seconds }), ms);
  }
  assert.equal(timeout({
    ANTIGRAVITY_AUTO_TITLE_TIMEOUT: "60", ANTIGRAVITY_AUTO_TITLE_TIMEOUT_MS: "4500",
  }), 4500);
  assert.equal(timeout({ ANTIGRAVITY_AUTO_TITLE_TIMEOUT_MS: "100000" }), 28000);
  assert.equal(timeout({ ANTIGRAVITY_AUTO_TITLE_TIMEOUT_MS: "50" }), 3000);
});

function fixtureHook(root: string, script: string, timeout: number, cli?: string) {
  const config = resolveConfig({
    ANTIGRAVITY_AUTO_TITLE_PYTHON: process.execPath,
    ANTIGRAVITY_AUTO_TITLE_GENERATOR: script,
  }, root, root);
  config.generatorTimeoutMs = timeout;
  if (cli) {
    config.paths.paseoBin = cli;
    config.paseoCliTimeoutMs = timeout;
  }
  const writes: string[] = [];
  const handler = createAutoTitleHandler({
    config,
    renameAgent: cli ? undefined : async (_, name) => { writes.push(name); },
  });
  const run = (turnId: string, signal = new AbortController().signal) => {
    const agent = { id: "fixture", provider: "antigravity", cwd: "demo", title: "Test input" };
    const ref = {
      timeline: { refetch: async () => ({
        agent, epoch: 1,
        entries: [{ turnId, item: { type: "user_message", text: "Test input" } }],
      }) },
      refresh: async () => ({ agent }),
      setMetadata: async () => { writes.push("metadata"); },
    };
    return handler(
      { agent, turnId, outcome: { kind: "completed" } },
      { paseo: { agents: { ref: () => ref } } as never, signal },
    );
  };
  return { run, writes };
}

test("the real subprocess receives an absolute model cutoff with room for fallback", async t => {
  const root = mkdtempSync(join(tmpdir(), "title-hook-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "generator.mjs");
  writeFileSync(script, [
    "for await (const _ of process.stdin) {}",
    "console.log(JSON.stringify(process.env.ANTIGRAVITY_AUTO_TITLE_PARENT_DEADLINE_MS || 'missing'));",
  ].join("\n"));
  const hook = fixtureHook(root, script, 7000);
  const before = Date.now();
  await hook.run("turn");
  const deadline = Number(hook.writes[0]);
  assert.ok(deadline >= before + 6000 && deadline <= Date.now() + 6000);
  assert.equal(hook.writes[1], "metadata");
});

async function waitForStart(marker: string) {
  const deadline = Date.now() + 5000;
  while (!existsSync(marker)) {
    if (Date.now() > deadline) assert.fail("fixture did not start");
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test("a timed-out generator cannot commit an early reply by exiting successfully later", async t => {
  const root = mkdtempSync(join(tmpdir(), "title-expiry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "fixture.mjs");
  const ready = join(root, "started");
  const late = join(root, "late");
  writeFileSync(script, [
    'import { writeFileSync } from "node:fs";',
    'for await (const _ of process.stdin) {}',
    'process.on("SIGTERM", () => {});',
    'console.log(JSON.stringify("Expired"));',
    `writeFileSync(${JSON.stringify(ready)}, "yes");`,
    `setTimeout(() => writeFileSync(${JSON.stringify(late)}, "late"), 2500);`,
  ].join("\n"));
  const hook = fixtureHook(root, script, 1000);
  const warn = t.mock.method(console, "warn", () => {});
  await hook.run("old");
  assert.ok(existsSync(ready));
  assert.deepEqual(hook.writes, []);
  assert.equal(existsSync(late), false);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ["[antigravity-auto-title] Could not generate a title."],
  ]);
  writeFileSync(script, 'for await (const _ of process.stdin) {} console.log(JSON.stringify("Current"));');
  await hook.run("next");
  assert.deepEqual(hook.writes, ["Current", "metadata"]);
});

test("cancelling an active generator waits for cleanup and suppresses warnings", {
  skip: process.platform === "win32",
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "title-stop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "fixture.mjs");
  const ready = join(root, "started");
  const stopped = join(root, "stopped");
  writeFileSync(script, [
    'import { writeFileSync } from "node:fs";',
    'for await (const _ of process.stdin) {}',
    'const timer = setTimeout(() => {}, 3000);',
    'process.once("SIGTERM", () => setTimeout(() => {',
    `  writeFileSync(${JSON.stringify(stopped)}, "yes");`,
    '  clearTimeout(timer);',
    '}, 50));',
    `writeFileSync(${JSON.stringify(ready)}, "yes");`,
  ].join("\n"));
  const hook = fixtureHook(root, script, 7000);
  const warn = t.mock.method(console, "warn", () => {});
  const abort = new AbortController();
  const done = hook.run("active", abort.signal);
  await waitForStart(ready);
  abort.abort();
  await done;
  assert.ok(existsSync(stopped));
  assert.deepEqual(hook.writes, []);
  assert.equal(warn.mock.callCount(), 0);
});

test("a late rename acknowledgement cannot grant title ownership, even after a zero exit", async t => {
  const root = mkdtempSync(join(tmpdir(), "title-rename-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "generator.mjs");
  const cli = join(root, "rename.mjs");
  const marker = join(root, "started");
  writeFileSync(script, 'for await (const _ of process.stdin) {} console.log(JSON.stringify("Proposed"));');
  writeFileSync(cli, [
    'import { writeFileSync } from "node:fs";',
    'process.once("SIGTERM", () => process.exit(0));',
    `writeFileSync(${JSON.stringify(marker)}, "ready");`,
    'setTimeout(() => {}, 2500);',
  ].join("\n"));
  const hook = fixtureHook(root, script, 1000, cli);
  const warn = t.mock.method(console, "warn", () => {});
  await hook.run("late");
  assert.ok(existsSync(marker));
  assert.deepEqual(hook.writes, []);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ["[antigravity-auto-title] Could not rename the agent."],
  ]);
  writeFileSync(cli, [
    'for await (const _ of process.stdin) {}',
    'if (process.argv.at(-1) !== "Proposed") process.exitCode = 1;',
  ].join("\n"));
  await hook.run("next");
  assert.deepEqual(hook.writes, ["metadata"]);
});

test("a missing generator emits only a generic failure and frees the slot", async t => {
  const root = mkdtempSync(join(tmpdir(), "title-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "missing.mjs");
  const hook = fixtureHook(root, script, 3000);
  const warn = t.mock.method(console, "warn", () => {});
  await hook.run("missing");
  assert.deepEqual(hook.writes, []);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ["[antigravity-auto-title] Could not generate a title."],
  ]);
  writeFileSync(script, 'for await (const _ of process.stdin) {} console.log("null");');
  await hook.run("next");
  assert.deepEqual(hook.writes, []);
  assert.equal(warn.mock.callCount(), 1);
});
