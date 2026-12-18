import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/process-manager", () => ({
  validateCliPresence: vi.fn(),
  validateCliAuth: vi.fn(),
  killAllProcesses: vi.fn(),
}));
vi.mock("../src/provider", () => ({ streamViaCli: vi.fn() }));
vi.mock("../src/cli-process", () => ({ retireAllCliProcesses: vi.fn() }));
vi.mock("../src/handoff-broker", () => ({
  startHandoffBroker: vi.fn(async () => "socket"),
  ensureHandoffBrokerBound: vi.fn(async () => "socket"),
  stopHandoffBroker: vi.fn(),
}));
vi.mock("../src/mcp-config", () => ({
  getCustomToolDefs: vi.fn(),
  writeSchemaFile: vi.fn(() => ({
    schemaPath: "schema",
    version: "v1",
    changed: false,
  })),
  cleanupMcpConfigFiles: vi.fn(),
}));
vi.mock("@earendil-works/pi-ai/compat", () => ({
  registerApiProvider: vi.fn(),
}));
vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  getBuiltinModels: () => [],
}));
import register from "../index";
import { streamViaCli } from "../src/provider";
import { retireAllCliProcesses } from "../src/cli-process";
import { writeSchemaFile } from "../src/mcp-config";

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.PI_CLAUDE_CLI_CONTEXT;
});

describe("pi ownership at registration", () => {
  it("never activates tools and advertises exactly the request's current tools, including none", async () => {
    const handlers = new Map<string, any>();
    const pi = {
      on: (event: string, fn: any) => handlers.set(event, fn),
      registerProvider: vi.fn(),
      setActiveTools: vi.fn(),
      getAllTools: vi.fn(),
    };
    register(pi as any);
    const setStatus = vi.fn();
    await handlers.get("session_start")({}, { ui: { setStatus } });
    expect(pi.setActiveTools).not.toHaveBeenCalled();
    const stream = pi.registerProvider.mock.calls[0][1].streamSimple;
    const tool = {
      name: "read",
      description: "pi read",
      parameters: { type: "object" },
    };
    stream({}, { systemPrompt: "pi", messages: [], tools: [tool] }, {});
    expect(writeSchemaFile).toHaveBeenLastCalledWith([
      { name: "read", description: "pi read", inputSchema: tool.parameters },
    ]);
    stream({}, { systemPrompt: "pi", messages: [], tools: [] }, {});
    expect(writeSchemaFile).toHaveBeenLastCalledWith([]);
    expect(pi.getAllTools).not.toHaveBeenCalled();
    expect(streamViaCli).toHaveBeenCalledTimes(2);
    for (const event of [
      "model_select",
      "session_tree",
      "session_compact",
      "session_shutdown",
    ]) {
      await handlers.get(event)();
    }
    expect(retireAllCliProcesses).toHaveBeenCalledTimes(5);
    expect(setStatus).toHaveBeenCalledWith("claude-rate-limit", undefined);
    expect(setStatus).toHaveBeenCalledWith("claude-subagents", undefined);
  });
});

function registerPi() {
  const handlers = new Map<string, any>();
  const pi = {
    on: (event: string, fn: any) => handlers.set(event, fn),
    registerProvider: vi.fn(),
    setActiveTools: vi.fn(),
    getAllTools: vi.fn(),
  };
  register(pi as any);
  const stream = pi.registerProvider.mock.calls[0][1].streamSimple;
  return { handlers, stream };
}

function lastStreamOptions(): any {
  return vi.mocked(streamViaCli).mock.calls.at(-1)![2];
}

describe("schema refresh is silent (#50)", () => {
  it("writes nothing to the console when the tool surface changes", async () => {
    const { handlers, stream } = registerPi();
    await handlers.get("session_start")({}, { ui: { setStatus: vi.fn() } });
    vi.mocked(writeSchemaFile).mockReturnValueOnce({
      schemaPath: "schema-2",
      version: "v2",
      changed: true,
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      stream({}, { systemPrompt: "pi", messages: [], tools: [] }, {});
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(lastStreamOptions().mcpConfig.version).toBe("v2");
    } finally {
      error.mockRestore();
      warn.mockRestore();
      log.mockRestore();
    }
  });
});

describe("status text follows pi's run mode (#55)", () => {
  const info = {
    status: "allowed",
    resetsAt: 4102444800,
    rateLimitType: "five_hour",
    utilization: 0.92,
  };
  const tasks = {
    tasks: [{ id: "a" }],
    active: 1,
    completed: 0,
  } as any;

  it("gives pi's terminal footer one readable line, not JSON", async () => {
    const { handlers, stream } = registerPi();
    const setStatus = vi.fn();
    await handlers.get("session_start")({}, { mode: "tui", ui: { setStatus } });
    stream({}, { systemPrompt: "pi", messages: [], tools: [] }, {});
    const options = lastStreamOptions();
    options.onRateLimit(info);
    options.onTaskProgress(tasks);
    const rate = setStatus.mock.calls.find((c) => c[0] === "claude-rate-limit");
    expect(rate![1]).toMatch(/^Claude 5h · 92% · resets /);
    const agents = setStatus.mock.calls.find(
      (c) => c[0] === "claude-subagents",
    );
    expect(agents![1]).toBe("Claude: 1 sub-agent running");
  });

  it.each(["rpc", undefined])(
    "keeps the JSON payload for mode %s (RPC hosts and older pi)",
    async (mode) => {
      const { handlers, stream } = registerPi();
      const setStatus = vi.fn();
      await handlers.get("session_start")({}, { mode, ui: { setStatus } });
      stream({}, { systemPrompt: "pi", messages: [], tools: [] }, {});
      const options = lastStreamOptions();
      options.onRateLimit(info);
      options.onTaskProgress(tasks);
      const rate = setStatus.mock.calls.find(
        (c) => c[0] === "claude-rate-limit",
      );
      expect(JSON.parse(rate![1])).toMatchObject({
        rateLimitType: "five_hour",
        utilization: 0.92,
      });
      const agents = setStatus.mock.calls.find(
        (c) => c[0] === "claude-subagents",
      );
      expect(JSON.parse(agents![1])).toMatchObject({ active: 1 });
    },
  );
});

describe("the CLI runs in the session's cwd, not the host's (#51)", () => {
  const ctx = (id: string, cwd: string) => ({
    cwd,
    ui: { setStatus: vi.fn() },
    sessionManager: { getSessionId: () => id },
  });

  it("uses the cwd pi reported for the stream's session", async () => {
    const { handlers, stream } = registerPi();
    await handlers.get("session_start")({}, ctx("parent", "/repo/a"));
    await handlers.get("session_start")({}, ctx("child", "/repo/b"));
    const req = { systemPrompt: "pi", messages: [], tools: [] };

    stream({}, req, { sessionId: "child" });
    expect(lastStreamOptions().cwd).toBe("/repo/b");
    stream({}, req, { sessionId: "parent" });
    expect(lastStreamOptions().cwd).toBe("/repo/a");
  });

  it("follows a cwd reported before an agent run", async () => {
    const { handlers, stream } = registerPi();
    await handlers.get("session_start")({}, ctx("s", "/repo/a"));
    handlers.get("before_agent_start")({}, ctx("s", "/repo/c"));
    stream(
      {},
      { systemPrompt: "pi", messages: [], tools: [] },
      {
        sessionId: "s",
      },
    );
    expect(lastStreamOptions().cwd).toBe("/repo/c");
  });

  it("lets an explicit cwd win and leaves unknown sessions to the default", async () => {
    const { handlers, stream } = registerPi();
    await handlers.get("session_start")({}, ctx("s", "/repo/a"));
    const req = { systemPrompt: "pi", messages: [], tools: [] };

    stream({}, req, { sessionId: "s", cwd: "/explicit" });
    expect(lastStreamOptions().cwd).toBe("/explicit");
    stream({}, req, { sessionId: "other" });
    expect(lastStreamOptions()).not.toHaveProperty("cwd");
    stream({}, req, {});
    expect(lastStreamOptions()).not.toHaveProperty("cwd");
  });

  it("forgets a session's cwd at shutdown", async () => {
    const { handlers, stream } = registerPi();
    await handlers.get("session_start")({}, ctx("s", "/repo/a"));
    await handlers.get("session_shutdown")({}, ctx("s", "/repo/a"));
    stream(
      {},
      { systemPrompt: "pi", messages: [], tools: [] },
      {
        sessionId: "s",
      },
    );
    expect(lastStreamOptions()).not.toHaveProperty("cwd");
  });
});
