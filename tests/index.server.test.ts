import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
