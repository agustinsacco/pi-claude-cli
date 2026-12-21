/**
 * Pi extension entry point for pi-claude-cli.
 *
 * Registers a custom provider that routes LLM calls through the Claude Code CLI
 * subprocess using stream-json NDJSON protocol.
 */

import { getBuiltinModels as getModels } from "@earendil-works/pi-ai/providers/all";
import { registerApiProvider } from "@earendil-works/pi-ai/compat";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { streamViaCli } from "./src/provider.js";
import {
  validateCliPresence,
  validateCliAuth,
  killAllProcesses,
} from "./src/process-manager.js";
import {
  getCustomToolDefs,
  writeSchemaFile,
  cleanupMcpConfigFiles,
} from "./src/mcp-config.js";
import {
  ensureHandoffBrokerBound,
  startHandoffBroker,
  stopHandoffBroker,
} from "./src/handoff-broker.js";
import { cleanupRuntimeDir } from "./src/runtime-dir.js";
import { retireAllCliProcesses } from "./src/cli-process.js";
import { cliThinkingLevelMap } from "./src/thinking-config.js";
import { rewriteOverflowMessage } from "./src/overflow.js";
import {
  buildRateLimitPayload,
  formatRateLimitStatus,
  rateLimitIdentity,
} from "./src/rate-limit.js";
import { formatTaskProgressStatus } from "./src/task-tracker.js";
import type { TaskTrackerState } from "./src/types.js";
import { usesPiContext } from "./src/context-policy.js";
import { piContext } from "./src/pi-context.js";

// Kill all active Claude subprocesses on process exit to prevent orphans
process.on("exit", killAllProcesses);
// Remove the schema/config temp files this process staged in tmpdir
process.on("exit", cleanupMcpConfigFiles);
// Close the handoff socket and remove its file
process.on("exit", stopHandoffBroker);
// Last: take the private runtime directory itself, socket and secret included.
process.on("exit", cleanupRuntimeDir);
// Parked CLI processes hold their stdin from us: ending pi ends them (the
// pipe closes and the CLI exits), but retire cleanly when we can.
process.on("beforeExit", () => {
  void retireAllCliProcesses();
});

const PROVIDER_ID = "pi-claude-cli";

/**
 * Status key carrying account rate-limit state to the front-end. Neutral
 * (not host-specific) because any pi front-end can read it.
 */
const RATE_LIMIT_STATUS_KEY = "claude-rate-limit";

/**
 * The stream runs deep inside streamSimple, which has no ExtensionContext,
 * so the ctx handed to session_start is kept for its `ui.setStatus`.
 */
let uiContext:
  | {
      ui?: { setStatus?(key: string, text?: string): void };
      /** pi 1.x: "tui" | "rpc" | "json" | "print". Absent on older pi. */
      mode?: string;
    }
  | undefined;

/**
 * pi's own terminal UI prints every status value verbatim, so it gets one
 * readable line (#55). Everything else, an RPC host such as Phosphor included,
 * gets the JSON it parses. A pi too old to report its mode keeps the JSON.
 */
function rendersStatusAsText(): boolean {
  return uiContext?.mode === "tui";
}
/** Last payload pushed — the CLI repeats this event on every turn. */
let lastRateLimitJson: string | undefined;

function publishRateLimit(info: Record<string, unknown>): void {
  const setStatus = uiContext?.ui?.setStatus;
  if (typeof setStatus !== "function") return;
  const payload = buildRateLimitPayload(info);
  // Push only on change: the event repeats every turn, and a status that
  // rewrites itself constantly is noise for whatever renders it.
  const identity = rateLimitIdentity(payload);
  if (identity === lastRateLimitJson) return;
  lastRateLimitJson = identity;
  try {
    setStatus.call(
      uiContext!.ui,
      RATE_LIMIT_STATUS_KEY,
      rendersStatusAsText()
        ? formatRateLimitStatus(payload)
        : JSON.stringify(payload),
    );
  } catch {
    /* never break a turn over a status push */
  }
}

/**
 * Live sub-agent state, on its own status key.
 *
 * Same reasoning as the rate-limit channel: this is state ABOUT the turn, not
 * content OF it. `task_progress` fires once per sub-agent tool call (roughly
 * 700 times in the incident that motivated #23), so folding it into the
 * transcript would bury the turn and cost context on every later replay. The
 * durable half — one marker when a sub-agent starts, one when it finishes —
 * goes in the turn instead, and needs no host change to render.
 */
const SUBAGENTS_STATUS_KEY = "claude-subagents";
/** Last payload pushed, so an unchanged snapshot does not rewrite the status. */
let lastSubagentsJson: string | undefined;

function publishTaskProgress(state: TaskTrackerState): void {
  const setStatus = uiContext?.ui?.setStatus;
  if (typeof setStatus !== "function") return;
  const json = JSON.stringify(state);
  if (json === lastSubagentsJson) return;
  lastSubagentsJson = json;
  try {
    // An empty snapshot means the episode is over: CLEAR the key rather than
    // pushing `{"tasks":[],...}`. A host reads a present status as live
    // state, so an empty one left standing is a strip that still claims
    // agents when there are none.
    setStatus.call(
      uiContext!.ui,
      SUBAGENTS_STATUS_KEY,
      state.tasks.length === 0
        ? undefined
        : rendersStatusAsText()
          ? formatTaskProgressStatus(state)
          : json,
    );
  } catch {
    /* never break a turn over a status push */
  }
}

/**
 * Working directory of each pi session, by session id (#51).
 *
 * pi's stream options carry the session id but not its cwd, so the provider
 * fell back to process.cwd(). That is wrong for a session pi runs in-process
 * with another cwd: a foreground sub-agent in another repository, a
 * worktree-per-task orchestrator, an SDK host running several projects. The
 * extension context does know the cwd, so record it when the session starts
 * and before each agent run, and look it up at spawn.
 */
const sessionCwds = new Map<string, string>();

function rememberSessionCwd(ctx: unknown): void {
  const c = ctx as
    | { cwd?: unknown; sessionManager?: { getSessionId?(): unknown } }
    | undefined;
  let id: unknown;
  try {
    id = c?.sessionManager?.getSessionId?.();
  } catch {
    return;
  }
  if (typeof id === "string" && id && typeof c?.cwd === "string" && c.cwd) {
    sessionCwds.set(id, c.cwd);
  }
}

function forgetSessionCwd(ctx: unknown): void {
  const c = ctx as
    { sessionManager?: { getSessionId?(): unknown } } | undefined;
  try {
    const id = c?.sessionManager?.getSessionId?.();
    if (typeof id === "string") sessionCwds.delete(id);
  } catch {
    /* nothing recorded */
  }
}

/** Last staged schema, handed to every spawn; undefined until pi's registry is up. */
let mcpSchema: { schemaPath: string; version: string } | undefined;

/**
 * Stage pi's custom-tool schemas on first request, then keep them in step
 * with pi's tool registry. Not done at load time: pi.getAllTools() fails
 * while extensions are still loading.
 *
 * Re-checked on EVERY request rather than locked after the first. pi packages
 * register and unregister tools at runtime — pi-mcp-adapter re-registers its
 * `mcp` gateway with a fresh description whenever an MCP server is added,
 * enabled or disabled — and a locked snapshot left the CLI advertising a
 * turn-1 tool surface for the whole session. writeSchemaFile only touches
 * disk when the surface actually changed, so the steady-state cost is one
 * getAllTools() call and a string compare.
 *
 * The CLI reads the schema through --mcp-config at spawn, so a mid-session
 * change lands on the next spawn: a different version retires a parked
 * process (its tool list is what it advertised at connect time) and the next
 * call imports pi's history into a fresh process.
 *
 * Uses warn-don't-block: failure logs a warning but does not
 * prevent the provider from functioning (built-ins still work).
 */
function ensureMcpSchema(
  pi: ExtensionAPI,
  context: Parameters<typeof piContext>[0],
): { schemaPath: string; version: string } | undefined {
  try {
    // The request, not the registry, is authoritative: inactive tools stay inactive.
    const toolDefs = usesPiContext()
      ? piContext(context).tools.map((t: any) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.parameters,
        }))
      : getCustomToolDefs(pi);

    // No log on a new surface: a write to stderr lands on top of pi's prompt
    // editor in the TUI (#50), and a new surface is routine, not news.
    const { schemaPath, version } = writeSchemaFile(toolDefs);
    mcpSchema = { schemaPath, version };
  } catch (err) {
    if (usesPiContext()) throw err;
    console.warn(
      "[pi-claude-cli] MCP config generation failed, custom tools unavailable:",
      err,
    );
  }
  return mcpSchema;
}

/**
 * The handoff socket the schema server calls back into. Started once, on the
 * first turn; a failure to bind logs once and leaves proxied handoffs off (the
 * provider then falls back to interrupt-and-resume for custom tools).
 */
let handoffSocket: string | undefined;
let handoffSocketAttempted = false;
async function ensureHandoffSocket(): Promise<string | undefined> {
  if (handoffSocket) {
    try {
      await ensureHandoffBrokerBound();
    } catch (err) {
      // Calls will fail to connect and report it; say why once per failure.
      console.warn("[pi-claude-cli] handoff socket could not be rebound:", err);
    }
    return handoffSocket;
  }
  if (handoffSocketAttempted) return handoffSocket;
  handoffSocketAttempted = true;
  try {
    handoffSocket = await startHandoffBroker();
  } catch (err) {
    console.warn(
      "[pi-claude-cli] handoff socket unavailable, custom tools fall back to interrupt-and-resume:",
      err,
    );
  }
  return handoffSocket;
}

export default function (pi: ExtensionAPI) {
  try {
    // Startup validation
    validateCliPresence(); // throws if CLI not on PATH
    validateCliAuth(); // warns if not authenticated

    const toCliModel = (model: Model<"anthropic-messages">) => ({
      id: model.id,
      name: model.name,
      reasoning: model.reasoning,
      input: model.input,
      cost: model.cost,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      // pi's own per-model map, less `minimal` on adaptive models (it would
      // send what `low` sends), so the selector offers only levels the model
      // has, and each maps to the effort pi uses (resolveCliThinking reads
      // it). It used to be widened to { xhigh, max } for every model, which
      // offered xhigh/max on budget models that ignore effort, xhigh on
      // Opus/Sonnet 4.6, and `off` on models whose thinking cannot be off.
      thinkingLevelMap: cliThinkingLevelMap(model),
    });
    const models = getModels("anthropic").map(toCliModel);

    // Never change pi's active tools simply because this provider is installed.
    pi.on("session_start", async (_event: unknown, ctx: any) => {
      rememberSessionCwd(ctx);
      const known = new Set(models.map((m) => m.id));
      const added = (ctx?.modelRegistry?.getAll?.() ?? []).filter(
        (m: any) => m.provider === "anthropic" && !known.has(m.id),
      );
      if (added.length) {
        models.push(...added.map(toCliModel));
        registerCliProvider();
      }
      await retireAllCliProcesses();
      uiContext = ctx as typeof uiContext;
      lastRateLimitJson = undefined;
      lastSubagentsJson = undefined;
    });

    const retire = async () => {
      await retireAllCliProcesses();
      uiContext?.ui?.setStatus?.(RATE_LIMIT_STATUS_KEY, undefined);
      uiContext?.ui?.setStatus?.(SUBAGENTS_STATUS_KEY, undefined);
      lastRateLimitJson = undefined;
      lastSubagentsJson = undefined;
    };
    pi.on("before_agent_start", (_event: unknown, ctx: unknown) => {
      rememberSessionCwd(ctx);
    });
    pi.on("model_select", retire);
    pi.on("session_shutdown", async (_event: unknown, ctx: unknown) => {
      forgetSessionCwd(ctx);
      await retire();
    });
    pi.on("session_tree", retire);
    pi.on("session_compact", retire);

    const streamFn = (
      model: Parameters<typeof streamViaCli>[0],
      context: Parameters<typeof streamViaCli>[1],
      options?: Parameters<typeof streamViaCli>[2],
    ) => {
      const schema = ensureMcpSchema(pi, context);
      // The socket start is async; the provider awaits it inside its own
      // driver so streamSimple still returns the stream synchronously.
      // pi never sets options.cwd; an explicit one (tests, hosts) still wins.
      const cwd =
        options?.cwd ??
        (options?.sessionId ? sessionCwds.get(options.sessionId) : undefined);
      return streamViaCli(model, context, {
        ...options,
        ...(cwd ? { cwd } : {}),
        mcpConfig: schema
          ? { ...schema, handoffSocket: ensureHandoffSocket() }
          : undefined,
        onRateLimit: publishRateLimit,
        onTaskProgress: publishTaskProgress,
      });
    };

    // pi.registerProvider() feeds pi's provider composer, but pi 0.84's
    // default stream fn (pi-agent-core setDefaultStreamFn) resolves
    // model.api against pi-ai's global api registry instead — print mode
    // and nested agent loops take that path and would throw
    // "No API provider registered for api: pi-claude-cli" (#32).
    // Register the custom api id there too.
    registerApiProvider(
      { api: PROVIDER_ID as any, stream: streamFn, streamSimple: streamFn },
      PROVIDER_ID,
    );

    // Overflow recovery: rewrite provider-scoped context-limit errors to
    // the prefix pi's auto-compaction recognizes (see src/overflow.ts).

    (pi.on as any)("message_end", (event: any, ctx: any) => {
      return rewriteOverflowMessage(event?.message ?? {}, ctx?.model?.provider);
    });

    const registerCliProvider = () =>
      pi.registerProvider(PROVIDER_ID, {
        baseUrl: "pi-claude-cli",
        apiKey: "unused",
        api: "pi-claude-cli",
        models: [...models],
        streamSimple: streamFn,
      });
    registerCliProvider();
  } catch (err) {
    console.error(`[pi-claude-cli] Failed to register provider:`, err);
  }
}
