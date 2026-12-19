import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoist mock references so they survive vi.mock hoisting
const mocks = vi.hoisted(() => ({
  writeFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  existsSync: vi.fn((_path: string) => true),
  mkdirSync: vi.fn(),
  // The private runtime directory, as ensureRuntimeDir expects to find it.
  lstatSync: vi.fn((_path: string) => ({
    isDirectory: () => true,
    isSymbolicLink: () => false,
    uid: process.getuid?.() ?? 0,
    mode: 0o40700,
  })),
  mkdtempSync: vi.fn((prefix: string) => `${prefix}a1b2c3`),
  rmSync: vi.fn(),
  tmpdir: vi.fn(() => "/tmp"),
}));

// Mock node:fs writeFileSync/unlinkSync to avoid disk I/O
vi.mock("node:fs", () => ({
  writeFileSync: mocks.writeFileSync,
  unlinkSync: mocks.unlinkSync,
  existsSync: mocks.existsSync,
  mkdirSync: mocks.mkdirSync,
  lstatSync: mocks.lstatSync,
  mkdtempSync: mocks.mkdtempSync,
  rmSync: mocks.rmSync,
}));

// Mock node:os tmpdir
vi.mock("node:os", () => ({
  tmpdir: mocks.tmpdir,
}));

import {
  getCustomToolDefs,
  writeMcpConfig,
  writeSchemaFile,
  cleanupMcpConfigFiles,
  resetMcpConfigCache,
} from "../src/mcp-config";
import type { McpToolDef } from "../src/mcp-config";
import { basename, dirname } from "node:path";
import {
  runtimeDir,
  resetRuntimeDirForTests,
  RUNTIME_FILE_MODE,
} from "../src/runtime-dir";

/** Every file this module stages must be owner-only. */
function expectOwnerOnly(call: unknown[]): void {
  expect(call[2]).toMatchObject({ mode: RUNTIME_FILE_MODE });
}

describe("getCustomToolDefs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("filters out all 6 built-in tools and returns only custom tools", () => {
    const mockPi = {
      getAllTools: vi.fn(() => [
        {
          name: "read",
          description: "Read file",
          parameters: { type: "object" },
        },
        {
          name: "write",
          description: "Write file",
          parameters: { type: "object" },
        },
        {
          name: "edit",
          description: "Edit file",
          parameters: { type: "object" },
        },
        {
          name: "bash",
          description: "Run bash",
          parameters: { type: "object" },
        },
        { name: "grep", description: "Search", parameters: { type: "object" } },
        {
          name: "find",
          description: "Find files",
          parameters: { type: "object" },
        },
        {
          name: "search",
          description: "Custom search tool",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
          },
        },
        {
          name: "deploy",
          description: "Deploy app",
          parameters: {
            type: "object",
            properties: { target: { type: "string" } },
          },
        },
      ]),
    };

    const result = getCustomToolDefs(mockPi);

    expect(result).toHaveLength(2);
    expect(result[0].name).toBe("search");
    expect(result[1].name).toBe("deploy");
  });

  it("returns empty array when all tools are built-in", () => {
    const mockPi = {
      getAllTools: vi.fn(() => [
        {
          name: "read",
          description: "Read file",
          parameters: { type: "object" },
        },
        {
          name: "write",
          description: "Write file",
          parameters: { type: "object" },
        },
        {
          name: "edit",
          description: "Edit file",
          parameters: { type: "object" },
        },
        {
          name: "bash",
          description: "Run bash",
          parameters: { type: "object" },
        },
        { name: "grep", description: "Search", parameters: { type: "object" } },
        {
          name: "find",
          description: "Find files",
          parameters: { type: "object" },
        },
      ]),
    };

    const result = getCustomToolDefs(mockPi);
    expect(result).toEqual([]);
  });

  it("includes custom tool with correct name, description, inputSchema from parameters", () => {
    const customParams = {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "number" },
      },
      required: ["query"],
    };

    const mockPi = {
      getAllTools: vi.fn(() => [
        {
          name: "custom_search",
          description: "Search the codebase",
          parameters: customParams,
        },
      ]),
    };

    const result = getCustomToolDefs(mockPi);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("custom_search");
    expect(result[0].description).toBe("Search the codebase");
    expect(result[0].inputSchema).toBe(customParams);
  });

  it("handles pi.getAllTools() returning empty array", () => {
    const mockPi = {
      getAllTools: vi.fn(() => []),
    };

    const result = getCustomToolDefs(mockPi);
    expect(result).toEqual([]);
  });

  it("returns empty array when pi.getAllTools() returns undefined", () => {
    const mockPi = {
      getAllTools: vi.fn(() => undefined),
    };

    const result = getCustomToolDefs(mockPi);
    expect(result).toEqual([]);
  });

  it("returns empty array when pi.getAllTools() returns null", () => {
    const mockPi = {
      getAllTools: vi.fn(() => null),
    };

    const result = getCustomToolDefs(mockPi);
    expect(result).toEqual([]);
  });
});

describe("writeMcpConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tmpdir.mockReturnValue("/tmp");
    resetRuntimeDirForTests();
    resetMcpConfigCache();
  });

  it("writes schema file to tmpdir with correct content (JSON array of tool defs)", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    writeMcpConfig(toolDefs);

    // First writeFileSync call is the schema file
    const schemaCall = mocks.writeFileSync.mock.calls[0];
    expect(schemaCall[0]).toMatch(/mcp-schemas-[0-9a-f]{16}\.json$/);
    expect(JSON.parse(schemaCall[1])).toEqual(toolDefs);
    expectOwnerOnly(schemaCall);
  });

  it("stages its files in a private randomly-named directory, not bare tmpdir", () => {
    writeMcpConfig([
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ]);

    // mkdtempSync is what makes the directory 0700 and its name unguessable.
    expect(mocks.mkdtempSync).toHaveBeenCalledWith(
      expect.stringContaining("pi-claude-"),
    );
    for (const call of mocks.writeFileSync.mock.calls) {
      // Directly inside the private directory, never a pid-derived path in
      // bare tmpdir. Compared through `dirname` rather than a regex because
      // Windows separates with `\`.
      expect(dirname(String(call[0]))).toBe(runtimeDir());
      expectOwnerOnly(call);
    }
  });

  it("writes config file to tmpdir with mcpServers.custom-tools entry", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    writeMcpConfig(toolDefs);

    // Second writeFileSync call is the config file
    const configCall = mocks.writeFileSync.mock.calls[1];
    const config = JSON.parse(configCall[1]);
    expect(config).toHaveProperty("mcpServers");
    expect(config.mcpServers).toHaveProperty("custom-tools");
  });

  it("config uses 'command': 'node' format (not 'type': 'http')", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    writeMcpConfig(toolDefs);

    const configCall = mocks.writeFileSync.mock.calls[1];
    const config = JSON.parse(configCall[1]);
    const server = config.mcpServers["custom-tools"];

    expect(server.command).toBe("node");
    expect(server).not.toHaveProperty("type");
  });

  it("config args include path to mcp-schema-server.cjs and schema file path", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    writeMcpConfig(toolDefs);

    const configCall = mocks.writeFileSync.mock.calls[1];
    const config = JSON.parse(configCall[1]);
    const server = config.mcpServers["custom-tools"];

    expect(server.args).toHaveLength(2);
    // First arg should be the server .cjs path (normalize separators for Windows)
    expect(server.args[0].replace(/\\/g, "/")).toContain(
      "mcp-schema-server.cjs",
    );
    // Second arg should be the schema file path
    expect(server.args[1]).toMatch(/mcp-schemas-[0-9a-f]{16}\.json$/);
  });

  it("returns the config file path", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    const result = writeMcpConfig(toolDefs);

    expect(result.configPath).toMatch(/mcp-config[^/]*\.json$/);
    expect(result.configPath).toMatch(/\.json$/);
    expect(result.changed).toBe(true);
  });
});

describe("writeMcpConfig refresh", () => {
  const defs = (description: string): McpToolDef[] => [
    { name: "mcp", description, inputSchema: { type: "object" } },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tmpdir.mockReturnValue("/tmp");
    resetRuntimeDirForTests();
    resetMcpConfigCache();
  });

  it("does not rewrite either file when the tool surface is unchanged", () => {
    writeMcpConfig(defs("Servers: linear"));
    const afterFirst = mocks.writeFileSync.mock.calls.length;

    const second = writeMcpConfig(defs("Servers: linear"));

    expect(second.changed).toBe(false);
    expect(mocks.writeFileSync.mock.calls.length).toBe(afterFirst);
  });

  it("restores a deleted schema file without reporting a new surface", () => {
    // The schema server reads this file at every CLI spawn; the OS temp
    // cleaner can remove it from under a long-lived pi process.
    const first = writeSchemaFile(defs("Servers: linear"));
    const writes = mocks.writeFileSync.mock.calls.length;
    mocks.existsSync.mockImplementation((p: string) => p !== first.schemaPath);

    const again = writeSchemaFile(defs("Servers: linear"));

    expect(again.schemaPath).toBe(first.schemaPath);
    expect(again.version).toBe(first.version);
    expect(again.changed).toBe(false);
    expect(mocks.writeFileSync.mock.calls.length).toBe(writes + 1);
    const restore = mocks.writeFileSync.mock.calls.at(-1)!;
    expect(restore[0]).toBe(first.schemaPath);
    expect(restore[1]).toBe(JSON.stringify(defs("Servers: linear")));
    expectOwnerOnly(restore);
    mocks.existsSync.mockImplementation(() => true);
  });

  it("restores a deleted legacy config file without rewriting the schema", () => {
    const { configPath } = writeMcpConfig(defs("Servers: linear"));
    const config = mocks.writeFileSync.mock.calls.find(
      (c) => c[0] === configPath,
    )!;
    mocks.writeFileSync.mockClear();
    mocks.existsSync.mockImplementation((p: string) => p !== configPath);

    const again = writeMcpConfig(defs("Servers: linear"));

    expect(again.changed).toBe(false);
    expect(mocks.writeFileSync.mock.calls).toHaveLength(1);
    expect(mocks.writeFileSync.mock.calls[0][0]).toBe(configPath);
    expect(mocks.writeFileSync.mock.calls[0][1]).toBe(config[1]);
    expectOwnerOnly(mocks.writeFileSync.mock.calls[0]);
    mocks.existsSync.mockImplementation(() => true);
  });

  it("rewrites the schema file when the tool surface changes", () => {
    writeMcpConfig(defs("Servers: linear"));
    mocks.writeFileSync.mockClear();

    const second = writeMcpConfig(defs("Servers: linear, notion"));

    expect(second.changed).toBe(true);
    const schemaWrites = mocks.writeFileSync.mock.calls.filter(
      (call: unknown[]) =>
        /mcp-schemas-[0-9a-f]{16}\.json$/.test(String(call[0])),
    );
    expect(schemaWrites).toHaveLength(1);
    expect(JSON.parse(String(schemaWrites[0][1]))[0].description).toBe(
      "Servers: linear, notion",
    );
  });

  it("gives each surface its own file, so a sibling's change never reaches another CLI", () => {
    // pi runs foreground sub-agents in-process: two sessions with different
    // tools stage concurrently, and each CLI reads its file after spawning.
    const first = writeMcpConfig(defs("a"));
    const second = writeMcpConfig(defs("b"));
    const again = writeMcpConfig(defs("a"));

    expect(second.configPath).toBe(first.configPath);
    expect(again.changed).toBe(false);
    const schemaPaths = new Set(
      mocks.writeFileSync.mock.calls
        .map((call: unknown[]) => String(call[0]))
        .filter((path: string) => /mcp-schemas-[0-9a-f]{16}\.json$/.test(path)),
    );
    expect(schemaPaths.size).toBe(2);
  });

  it("rewrites the config only when it must name another schema file", () => {
    writeMcpConfig(defs("a"));
    mocks.writeFileSync.mockClear();
    const configWrites = () =>
      mocks.writeFileSync.mock.calls.filter((call: unknown[]) =>
        /mcp-config[^/]*\.json$/.test(String(call[0])),
      );

    writeMcpConfig(defs("a"));
    expect(configWrites()).toHaveLength(0);
    writeMcpConfig(defs("b"));
    expect(configWrites()).toHaveLength(1);
  });
});

describe("cleanupMcpConfigFiles", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tmpdir.mockReturnValue("/tmp");
    resetRuntimeDirForTests();
    resetMcpConfigCache();
  });

  it("unlinks both the schema and the config file", () => {
    writeMcpConfig([
      { name: "mcp", description: "d", inputSchema: { type: "object" } },
    ]);

    cleanupMcpConfigFiles();

    const removed = mocks.unlinkSync.mock.calls.map((call: unknown[]) =>
      String(call[0]),
    );
    expect(
      removed.some((p: string) => /mcp-schemas-[0-9a-f]{16}\.json$/.test(p)),
    ).toBe(true);
    expect(removed.some((p: string) => /mcp-config[^/]*\.json$/.test(p))).toBe(
      true,
    );
  });

  it("is safe when the files were never written", () => {
    mocks.unlinkSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });

    expect(() => cleanupMcpConfigFiles()).not.toThrow();
  });
});

describe("writeSessionMcpConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMcpConfigCache();
  });

  it("writes one config per CLI session carrying the handoff socket, the session id and the secret path", async () => {
    const { writeSessionMcpConfig } = await import("../src/mcp-config");
    const path = writeSessionMcpConfig(
      "cli-77",
      "/tmp/schema.json",
      "/tmp/h.sock",
      "/tmp/h.secret",
    );
    expect(path).toContain("cli-77");
    const written = JSON.parse(mocks.writeFileSync.mock.calls[0][1] as string);
    const args = written.mcpServers["custom-tools"].args as string[];
    expect(args[0]).toMatch(/mcp-schema-server\.cjs$/);
    expect(args.slice(1)).toEqual([
      "/tmp/schema.json",
      "/tmp/h.sock",
      "cli-77",
      "/tmp/h.secret",
    ]);
    // Every spawn gets its own file: a killed process cleaning up late must
    // not unlink the config its replacement (same session id) is reading.
    const again = writeSessionMcpConfig(
      "cli-77",
      "/tmp/schema.json",
      "/tmp/h.sock",
      "/tmp/h.secret",
    );
    expect(again).not.toBe(path);
    expect(again).toContain("cli-77");
    expect(mocks.writeFileSync).toHaveBeenCalledTimes(2);
  });

  it("passes the secret as a path, never as a literal on the server's argv", async () => {
    const { writeSessionMcpConfig } = await import("../src/mcp-config");
    writeSessionMcpConfig(
      "cli-79",
      "/tmp/schema.json",
      "/tmp/h.sock",
      "/tmp/h.secret",
    );
    // argv is world-readable through `ps`; only the path may appear there.
    const written = mocks.writeFileSync.mock.calls[0][1] as string;
    expect(written).toContain("/tmp/h.secret");
  });

  it("writes every session config owner-only", async () => {
    const { writeSessionMcpConfig } = await import("../src/mcp-config");
    writeSessionMcpConfig(
      "cli-80",
      "/tmp/schema.json",
      "/tmp/h.sock",
      "/tmp/s",
    );
    expectOwnerOnly(mocks.writeFileSync.mock.calls[0]);
  });

  it("keeps a hostile session id from escaping the runtime directory", async () => {
    const { writeSessionMcpConfig } = await import("../src/mcp-config");
    const path = writeSessionMcpConfig(
      "../../etc/cron.d/evil",
      "/tmp/schema.json",
    );
    // Separators are what let a name escape, and `\` is one of them on
    // Windows; `..` inside a single filename cannot traverse anywhere.
    expect(dirname(path)).toBe(runtimeDir());
    expect(basename(path)).toMatch(/^mcp-config-.+\.json$/);
  });

  it("omits the socket arguments when no handoff socket is given", async () => {
    const { writeSessionMcpConfig } = await import("../src/mcp-config");
    writeSessionMcpConfig("cli-78", "/tmp/schema.json");
    const written = JSON.parse(mocks.writeFileSync.mock.calls[0][1] as string);
    expect(written.mcpServers["custom-tools"].args).toHaveLength(2);
  });

  it("session configs are removed on cleanup and on explicit removal", async () => {
    const { writeSessionMcpConfig, removeSessionMcpConfig } =
      await import("../src/mcp-config");
    const a = writeSessionMcpConfig("cli-a", "/tmp/s.json", "/tmp/h.sock");
    const b = writeSessionMcpConfig("cli-b", "/tmp/s.json", "/tmp/h.sock");
    removeSessionMcpConfig(a);
    expect(mocks.unlinkSync).toHaveBeenCalledWith(a);
    expect(mocks.unlinkSync).not.toHaveBeenCalledWith(b);
    cleanupMcpConfigFiles();
    expect(mocks.unlinkSync).toHaveBeenCalledWith(b);
  });

  it("writeSchemaFile names the surface, so going back to one is no change", async () => {
    const { writeSchemaFile } = await import("../src/mcp-config");
    const defs = (d: string): McpToolDef[] => [
      { name: "t", description: d, inputSchema: {} },
    ];
    const a = writeSchemaFile(defs("one"));
    const b = writeSchemaFile(defs("one"));
    // A side call with other tools in between (an extension's own model
    // query) must not make the session's own surface look new afterwards.
    const c = writeSchemaFile(defs("two"));
    const d = writeSchemaFile(defs("one"));
    expect(a.changed).toBe(true);
    expect(b).toEqual({ ...a, changed: false });
    expect(c.changed).toBe(true);
    expect(c.version).not.toBe(a.version);
    expect(d.version).toBe(a.version);
  });
});
