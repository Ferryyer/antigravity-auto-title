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

  const modelTimeoutMs =
    typeof fileConfig.model_timeout_seconds === "number"
      ? fileConfig.model_timeout_seconds * 1000 + 2000
      : 22000;

  const generatorTimeoutMs = clampInt(
    env.ANTIGRAVITY_AUTO_TITLE_TIMEOUT_MS,
    clampInt(modelTimeoutMs, 22000, 3000, 28000),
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

function defaultRunGenerator(
  context: GeneratorContext,
  config: RuntimeConfig,
  signal: AbortSignal,
): Promise<string | null> {
  return new Promise<string | null>((resolve, reject) => {
    const child = execFile(
      config.paths.pythonBin,
      [config.paths.generatorPath],
      { signal, timeout: config.generatorTimeoutMs },
      (error, stdout) => {
        if (error) {
          return reject(new Error(`Title generator failed or timed out: ${error.message}`));
        }
        try {
          const parsed = JSON.parse(stdout);
          resolve(typeof parsed === "string" && parsed.trim() ? parsed : null);
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(JSON.stringify(context));
  });
}

function defaultRenameAgent(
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

  return new Promise<void>((resolve, reject) => {
    execFile(command, commandArgs, { signal, timeout: config.paseoCliTimeoutMs }, (error) => {
      if (error) {
        return reject(new Error(`Paseo could not rename the agent: ${error.message}`));
      }
      resolve();
    });
  });
}

export function createAutoTitleHandler(deps: HookDependencies = {}) {
  const pending = new Set<string>();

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
      signal.aborted ||
      pending.has(agent.id)
    ) {
      return;
    }

    const config = deps.config ?? resolveConfig();
    if (!config.enabled) return;

    const runGenerator = deps.runGenerator ?? defaultRunGenerator;
    const renameAgent = deps.renameAgent ?? defaultRenameAgent;

    pending.add(agent.id);
    let stage = "read the session";
    try {
      const ref = paseo.agents.ref(agent.id);
      const tail = await ref.timeline.refetch({ direction: "tail", limit: 16, wholeTurns: true });
      const recent = tail.entries.filter(({ item }) => item.type === "user_message");
      const snapshot = tail.agent;
      if (!snapshot || snapshot.archivedAt || snapshot.activeTurn || recent.at(-1)?.turnId !== turnId) return;

      const head = await ref.timeline.refetch({
        direction: "after",
        cursor: { epoch: tail.epoch, seq: 0 },
        limit: 16,
      });
      const first = head.entries.find(({ item }) => item.type === "user_message")?.item;
      const original = first?.type === "user_message" ? first.text.trim() : "";
      const initial = deriveInitialTitle(original);
      const previous = snapshot.metadata?.[TITLE_METADATA_KEY];
      if (!canRename(snapshot.title, previous, initial)) return;

      const context = buildGeneratorContext({
        currentTitle: snapshot.title,
        cwd: agent.cwd,
        originalGoal: original,
        recentUserEntries: recent.flatMap(({ item, turnId: id }) =>
          item.type === "user_message" ? [{ turnId: id ?? null, text: item.text }] : [],
        ),
        recentTurnsLimit: config.recentTurns,
      });

      stage = "generate a title";
      const title = await runGenerator(context, config, signal);
      if (!title || title === snapshot.title || signal.aborted) return;

      stage = "recheck title ownership";
      const workspace = agent.workspaceId ? paseo.workspaces.ref(agent.workspaceId) : null;
      const work = await workspace?.refresh();

      const latest = (await ref.refresh())?.agent;
      if (
        !latest ||
        latest.archivedAt ||
        latest.activeTurn ||
        latest.title !== snapshot.title ||
        latest.metadata?.[TITLE_METADATA_KEY] !== previous ||
        latest.lastUserMessageAt !== snapshot.lastUserMessageAt ||
        signal.aborted
      ) {
        return;
      }

      stage = "rename the agent";
      await renameAgent(agent.id, title, config, signal);
      stage = "save title metadata";
      await ref.setMetadata({ [TITLE_METADATA_KEY]: title });
      console.log("[antigravity-auto-title] Updated title.");
      if (
        !workspace || !work || work.archivingAt || work.title === undefined ||
        !canRename(work.title, previous, initial) || signal.aborted
      ) return;

      // SDK 0.17.4 has no workspace filter. Never infer sole ownership from a partial page.
      stage = "verify workspace membership";
      const { entries, pageInfo } = await paseo.agents.list({ page: { limit: 200 } });
      const members = entries.filter(({ agent: member }) => member.workspaceId === work.id);
      if (pageInfo.hasMore !== false || members.length !== 1) return;
      const member = members[0].agent;
      if (
        member.id !== agent.id || member.title !== title || member.archivedAt || member.activeTurn ||
        member.lastUserMessageAt !== snapshot.lastUserMessageAt || signal.aborted
      ) return;

      const currentWork = await workspace.refresh();
      if (currentWork && !currentWork.archivingAt && !signal.aborted && currentWork.title === work.title) {
        stage = "rename the workspace";
        await workspace.setTitle(title);
      }
    } catch {
      if (!signal.aborted) {
        // Subprocess errors can contain command lines, account paths and conversation text.
        console.warn(`[antigravity-auto-title] Could not ${stage}.`);
      }
    } finally {
      pending.delete(agent.id);
    }
  };
}

export default function contribute(server: PluginServerContext) {
  return server.addHook("agent.turn.after", createAutoTitleHandler());
}
