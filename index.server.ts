import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";

export const TITLE_METADATA_KEY = "antigravity-auto-title.title";

export interface RuntimePaths {
  home: string;
  paseoHome: string;
  paseoBin: string;
  pythonBin: string;
  generatorPath: string;
  configPath: string;
}

export interface RuntimeConfig {
  enabled: boolean;
  generatorTimeoutMs: number;
  paseoCliTimeoutMs: number;
  recentTurns: number;
  paths: RuntimePaths;
}

export interface GeneratorTurn {
  id: string;
  messages: Array<{ role: "user"; text: string }>;
}

export interface GeneratorContext {
  current_title: string;
  project_hint: string;
  original_goal: string;
  recent_turns: GeneratorTurn[];
}

export interface HookDependencies {
  config?: RuntimeConfig;
  runGenerator?: (
    context: GeneratorContext,
    config: RuntimeConfig,
    signal: AbortSignal,
  ) => Promise<string | null>;
  renameAgent?: (
    agentId: string,
    title: string,
    config: RuntimeConfig,
    signal: AbortSignal,
  ) => Promise<void>;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof raw === "string" ? Number.parseInt(raw, 10) : typeof raw === "number" ? raw : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export function resolvePluginDir(
  metaUrl: string | undefined = typeof import.meta?.url === "string" ? import.meta.url : undefined,
  dirFallback: string | undefined = typeof __dirname === "string" ? __dirname : undefined,
  paseoHome = join(homedir(), ".paseo"),
): string {
  if (metaUrl) {
    return dirname(fileURLToPath(metaUrl));
  }
  if (dirFallback) {
    return dirFallback;
  }
  return join(paseoHome, "local-plugins", "antigravity-auto-title");
}

export function resolvePaseoBin(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  pathExists: (candidate: string) => boolean = existsSync,
): string {
  const explicit = env.PASEO_BIN?.trim();
  if (explicit) return explicit;

  const names = process.platform === "win32" ? ["paseo.cmd", "paseo.exe", "paseo"] : ["paseo"];
  const pathDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (pathExists(candidate)) return candidate;
    }
  }

  const fallbacks = [
    join(home, ".npm-global", "bin", "paseo"),
    join(home, ".local", "bin", "paseo"),
    "/opt/homebrew/bin/paseo",
    "/usr/local/bin/paseo",
  ];
  for (const candidate of fallbacks) {
    if (pathExists(candidate)) return candidate;
  }

  return "paseo";
}

export function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  pluginDir: string = resolvePluginDir(),
): RuntimeConfig {
  const paseoHome = env.PASEO_HOME?.trim() || join(home, ".paseo");
  const configPath =
    env.ANTIGRAVITY_AUTO_TITLE_CONFIG?.trim() ||
    join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "antigravity-auto-title", "config.json");

  let fileConfig: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fileConfig = parsed as Record<string, unknown>;
      }
    } catch {
      console.warn("[antigravity-auto-title] Could not read the plugin configuration.");
    }
  }

  const enabled =
    env.ANTIGRAVITY_AUTO_TITLE_ENABLED !== undefined
      ? !["0", "false", "no", "off"].includes(env.ANTIGRAVITY_AUTO_TITLE_ENABLED.trim().toLowerCase())
      : typeof fileConfig.enabled === "boolean"
        ? fileConfig.enabled
        : true;

  // Match the Python configuration order. Keep the original 22s default
  // when no model timeout was set, and allow a separate hard hook limit.
  const rawSeconds = env.ANTIGRAVITY_AUTO_TITLE_TIMEOUT || fileConfig.model_timeout_seconds;
  const seconds = typeof rawSeconds === "string" && /^\+?[0-9]+$/.test(rawSeconds.trim())
    ? Number(rawSeconds)
    : rawSeconds;
  const inferredMs = typeof seconds === "number" && Number.isInteger(seconds)
    && seconds >= 3 && seconds <= 60 ? seconds * 1000 + 2000 : 22000;
  const generatorTimeoutMs = clampInt(
    env.ANTIGRAVITY_AUTO_TITLE_TIMEOUT_MS,
    Math.min(inferredMs, 28000),
    3000,
    28000,
  );
  const paseoCliTimeoutMs = clampInt(env.ANTIGRAVITY_AUTO_TITLE_PASEO_TIMEOUT_MS, 3500, 1000, 15000);
  const recentTurns = clampInt(
    env.ANTIGRAVITY_AUTO_TITLE_RECENT_TURNS ?? fileConfig.recent_turns,
    5,
    1,
    10,
  );

  const pythonBin = env.ANTIGRAVITY_AUTO_TITLE_PYTHON?.trim() || env.PYTHON_BIN?.trim() || "python3";
  const generatorPath = env.ANTIGRAVITY_AUTO_TITLE_GENERATOR?.trim() || join(pluginDir, "generate-title.py");
  const paseoBin = resolvePaseoBin(env, home);

  return {
    enabled,
    generatorTimeoutMs,
    paseoCliTimeoutMs,
    recentTurns,
    paths: {
      home,
      paseoHome,
      paseoBin,
      pythonBin,
      generatorPath,
      configPath,
    },
  };
}

/**
 * Determine whether the plugin may update an agent's title without overwriting
 * a title customized manually by the user.
 */
export function canRename(current: string | null, last: unknown, initial: string): boolean {
  // Paseo does not expose who set a title, so protect any title that diverges from
  // either our last generated title or Paseo's initial first-line default.
  if (typeof last === "string" && last.length > 0) {
    return current === last;
  }
  return current === null || current === "" || current === initial;
}

function prefix(text: string, units: number): string {
  // Preserve the hook's UTF-16 size limit without passing a dangling high surrogate to Python.
  return text.slice(0, units).replace(/[\uD800-\uDBFF]$/, "");
}

export function deriveInitialTitle(firstMessageText: string): string {
  return prefix(firstMessageText.trim().split(/\r?\n/, 1)[0].replace(/\s+/g, " "), 60).trim();
}

export function buildGeneratorContext(params: {
  currentTitle: string | null;
  cwd: string;
  originalGoal: string;
  recentUserEntries: Array<{ turnId: string | null; text: string }>;
  recentTurnsLimit: number;
}): GeneratorContext {
  return {
    current_title: params.currentTitle ?? "",
    project_hint: basename(params.cwd.replaceAll("\\", "/")),
    original_goal: prefix(params.originalGoal, 800),
    recent_turns: params.recentUserEntries
      .filter((entry): entry is { turnId: string; text: string } => Boolean(entry.turnId))
      .slice(-params.recentTurnsLimit)
      .map((entry) => ({
        id: entry.turnId,
        messages: [{ role: "user" as const, text: prefix(entry.text, 1200) }],
      })),
  };
}

// Node's default timeout sends a signal, but a child can still exit with
// code zero and buffered output. Expiry invalidates the result immediately.
function runHookChild(
  command: string,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal,
  input?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Hook cancelled"));
    const started = performance.now();
    let stopped = false;
    let settled = false;
    let force: ReturnType<typeof setTimeout> | undefined;
    const child = execFile(command, args, {
      encoding: "utf8",
      env: input === undefined ? process.env : {
        ...process.env,
        ANTIGRAVITY_AUTO_TITLE_PARENT_DEADLINE_MS: String(Date.now() + timeoutMs - 1000),
      },
    }, (error, stdout) => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(force);
      signal.removeEventListener("abort", stop);
      if (error || stopped || signal.aborted || performance.now() - started >= timeoutMs) {
        reject(new Error("Hook child did not complete in time"));
      } else {
        resolve(stdout);
      }
    });

    function stop() {
      if (stopped || settled) return;
      stopped = true;
      clearTimeout(timer);
      // A descendant holding inherited pipes must not keep this slot open.
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      const running = () => child.exitCode === null && child.signalCode === null;
      if (running()) {
        // Allow the bundled generator to unwind its temporary directory and CLI.
        force = setTimeout(() => {
          if (!settled && running()) child.kill("SIGKILL");
        }, 250);
        child.kill("SIGTERM");
      }
    }
    const timer = setTimeout(stop, Math.max(0, timeoutMs - (performance.now() - started)));
    signal.addEventListener("abort", stop, { once: true });
    child.stdin?.on("error", stop);
    child.stdin?.end(input);
  });
}

async function defaultRunGenerator(
  context: GeneratorContext,
  config: RuntimeConfig,
  signal: AbortSignal,
): Promise<string | null> {
  const stdout = await runHookChild(
    config.paths.pythonBin,
    [config.paths.generatorPath],
    config.generatorTimeoutMs,
    signal,
    JSON.stringify(context),
  );
  const parsed = JSON.parse(stdout);
  return typeof parsed === "string" && parsed.trim() ? parsed : null;
}

async function defaultRenameAgent(
  agentId: string,
  title: string,
  config: RuntimeConfig,
  signal: AbortSignal,
): Promise<void> {
  const args = ["--home", config.paths.paseoHome, "agent", "update", agentId, "--name", title];
  const ext = extname(config.paths.paseoBin).toLowerCase();
  const useNodeExec = ext === ".js" || ext === ".mjs" || ext === ".cjs";
  const command = useNodeExec ? process.execPath : config.paths.paseoBin;
  const commandArgs = useNodeExec ? [config.paths.paseoBin, ...args] : args;

  await runHookChild(command, commandArgs, config.paseoCliTimeoutMs, signal);
}

interface TitleSlot {
  turnId: string;
  order: number;
  superseded: boolean;
  waiting?: { turnId: string; resume: (run: boolean) => void };
}

// Keep only one waiting callback. Its own hook context stays alive until it
// takes the slot, is replaced by a newer completion, or is cancelled.
function waitForTitleSlot(slot: TitleSlot, turnId: string, order: number, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const cancel = () => waiter.resume(false);
    const waiter = {
      turnId,
      resume(run: boolean) {
        signal.removeEventListener("abort", cancel);
        if (slot.waiting === waiter) slot.waiting = undefined;
        resolve(run);
      },
    };
    slot.waiting?.resume(false);
    slot.order = order;
    slot.superseded = true;
    slot.waiting = waiter;
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export function createAutoTitleHandler(deps: HookDependencies = {}) {
  const pending = new Map<string, TitleSlot>();
  let sequence = 0;

  return async (
    {
      agent,
      turnId,
      outcome,
    }: {
      agent: {
        id: string;
        provider: string;
        background?: boolean;
        parentAgentId?: string | null;
        cwd: string;
        workspaceId?: string | null;
      };
      turnId?: string | null;
      outcome: { kind: string };
    },
    { paseo, signal }: PluginHookContext,
  ) => {
    if (
      agent.provider !== "antigravity" ||
      agent.background ||
      agent.parentAgentId ||
      outcome.kind !== "completed" ||
      !turnId ||
      signal.aborted
    ) {
      return;
    }

    let config = deps.config ?? resolveConfig();
    if (!config.enabled) return;

    const runGenerator = deps.runGenerator ?? defaultRunGenerator;
    const renameAgent = deps.renameAgent ?? defaultRenameAgent;

    const order = ++sequence;
    let owned: TitleSlot | undefined;
    let stage = "read the session";
    try {
      const ref = paseo.agents.ref(agent.id);
      async function readTurn(limit: number) {
        const tail = await ref.timeline.refetch({ direction: "tail", limit, wholeTurns: true });
        const recent = tail.entries.filter(({ item }) => item.type === "user_message");
        const snapshot = tail.agent;
        if (
          signal.aborted || !snapshot || snapshot.id !== agent.id || snapshot.archivedAt ||
          snapshot.activeTurn || recent.at(-1)?.turnId !== turnId
        ) return null;
        return {
          epoch: tail.epoch,
          recent,
          title: snapshot.title,
          previous: snapshot.metadata?.[TITLE_METADATA_KEY],
          messageAt: snapshot.lastUserMessageAt,
        };
      }

      let busy = pending.get(agent.id);
      if (busy) {
        if (busy.turnId === turnId || busy.waiting?.turnId === turnId) return;
        // A delayed notification for an earlier turn must not displace a valid one.
        if (!(await readTurn(1)) || signal.aborted) return;
        busy = pending.get(agent.id);
        if (busy && (busy.order > order || busy.turnId === turnId || busy.waiting?.turnId === turnId)) return;
      }
      if (busy) {
        if (!(await waitForTitleSlot(busy, turnId, order, signal))) return;
        owned = busy;
        config = deps.config ?? resolveConfig();
        if (!config.enabled) return;
      } else {
        owned = { turnId, order, superseded: false };
        pending.set(agent.id, owned);
      }
      const stale = () => signal.aborted || owned?.superseded;
      if (stale()) return;
      // Waiting can outlive a manual edit, a new turn or an archive operation.
      const current = await readTurn(16);
      if (!current || stale()) return;
      const { epoch, recent, title: originalTitle, previous, messageAt } = current;

      const head = await ref.timeline.refetch({
        direction: "after",
        cursor: { epoch, seq: 0 },
        limit: 16,
      });
      if (stale() || head.epoch !== epoch) return;
      const first = head.entries.find(({ item }) => item.type === "user_message")?.item;
      const original = first?.type === "user_message" ? first.text.trim() : "";
      const initial = deriveInitialTitle(original);
      if (!canRename(originalTitle, previous, initial)) return;

      const context = buildGeneratorContext({
        currentTitle: originalTitle,
        cwd: agent.cwd,
        originalGoal: original,
        recentUserEntries: recent.flatMap(({ item, turnId: id }) =>
          item.type === "user_message" ? [{ turnId: id ?? null, text: item.text }] : [],
        ),
        recentTurnsLimit: config.recentTurns,
      });

      stage = "generate a title";
      const title = await runGenerator(context, config, signal);
      if (!title || title === originalTitle || stale()) return;

      stage = "recheck title ownership";
      const workspace = agent.workspaceId ? paseo.workspaces.ref(agent.workspaceId) : null;
      const work = await workspace?.refresh();
      const workTitle = work?.title;
      if (stale()) return;

      // Message timestamps can collide, and a later turn's hook can be delayed.
      const finalTurn = await readTurn(1);
      if (
        !finalTurn || finalTurn.epoch !== epoch || finalTurn.title !== originalTitle ||
        finalTurn.previous !== previous || finalTurn.messageAt !== messageAt || stale()
      ) return;
      const latest = (await ref.refresh())?.agent;
      if (
        !latest ||
        latest.id !== agent.id ||
        latest.archivedAt ||
        latest.activeTurn ||
        latest.title !== originalTitle ||
        latest.metadata?.[TITLE_METADATA_KEY] !== previous ||
        latest.lastUserMessageAt !== messageAt ||
        stale()
      ) {
        return;
      }

      stage = "rename the agent";
      await renameAgent(agent.id, title, config, signal);
      if (signal.aborted) return;
      // Record an acknowledged rename before handing ownership to the next turn.
      stage = "save title metadata";
      await ref.setMetadata({ [TITLE_METADATA_KEY]: title });
      console.log("[antigravity-auto-title] Updated title.");
      if (
        !workspace || !work || work.id !== agent.workspaceId || work.archivingAt || workTitle === undefined ||
        !canRename(workTitle, previous, initial) || stale()
      ) return;

      // SDK 0.17.4 has no workspace filter. Never infer sole ownership from a partial page.
      stage = "verify workspace membership";
      const { entries, pageInfo } = await paseo.agents.list({ page: { limit: 200 } });
      const members = entries.filter(({ agent: member }) => member.workspaceId === work.id);
      if (pageInfo.hasMore !== false || members.length !== 1) return;
      const member = members[0].agent;
      if (
        member.id !== agent.id || member.title !== title || member.archivedAt || member.activeTurn ||
        member.lastUserMessageAt !== messageAt || stale()
      ) return;

      const currentWork = await workspace.refresh();
      if (
        currentWork && currentWork.id === agent.workspaceId && !currentWork.archivingAt &&
        !stale() && currentWork.title === workTitle
      ) {
        stage = "rename the workspace";
        await workspace.setTitle(title);
      }
    } catch {
      if (!signal.aborted) {
        // Subprocess errors can contain command lines, account paths and conversation text.
        console.warn(`[antigravity-auto-title] Could not ${stage}.`);
      }
    } finally {
      if (owned) {
        const next = owned.waiting;
        if (next) {
          owned.turnId = next.turnId;
          owned.superseded = false;
          next.resume(true);
        } else {
          pending.delete(agent.id);
        }
      }
    }
  };
}

export default function contribute(server: PluginServerContext) {
  return server.addHook("agent.turn.after", createAutoTitleHandler());
}
