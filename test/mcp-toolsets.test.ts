/**
 * Toolsets: which tools `nxis mcp serve` lists, how they are named, and what a call outside them
 * gets.
 *
 * The lists are pinned here on purpose: moving a tool between toolsets changes what every session
 * on the default pays for, so it should show up in review as a change to this file.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, ToolListChangedNotificationSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createServeServer,
  ProvisioningConnection,
  SERVE_INSTRUCTIONS,
  serveInstructions,
  type ServeServerOptions,
} from "../src/commands/mcp-serve.js";
import { CliError } from "../src/errors.js";
import { TOOLS } from "../src/tools/index.js";
import {
  DEFAULT_TOOLSETS,
  formatToolsets,
  parseToolsets,
  resolveToolsets,
  SERVER_TOOLS,
  TOOLSET_NAMES,
  TOOLSETS,
  toolsetOf,
  toolsIn,
} from "../src/tools/toolsets.js";
import { checkBudget, tokens } from "../scripts/toolset-budget.mjs";
import { capture, cleanFake, fake, resetFake, startFake, stopFake, toolCalls } from "./support/fake-endpoints.js";

describe("the toolsets", () => {
  it("are pinned, tool by tool", () => {
    expect(Object.fromEntries(TOOLSET_NAMES.map((set) => [set, TOOLSETS[set].tools]))).toEqual({
      core: [
        "nxis_list_orgs",
        "nxis_use_org",
        "nxis_create_org",
        "nxis_choose_plan",
        "nxis_list_sites",
        "nxis_create_site",
        "nxis_verify_site",
        "nxis_set_site_name",
        "nxis_enable_toolsets",
      ],
      onboarding: [
        "nxis_site_tag",
        "nxis_crawl_sitemap",
        "nxis_bulk_autofill",
        "nxis_publish_entities",
        "nxis_enable_public_mcp",
        "nxis_mcp_settings",
        "nxis_bind_mcp_action",
        "nxis_aio_files",
        "nxis_list_in_app",
        "nxis_audit",
        "nxis_list_types",
        "nxis_query",
      ],
      agents: [
        "nxis_accept_dpa",
        "nxis_on_page_agent",
        "nxis_agents_status",
        "nxis_agents_catalog",
        "nxis_enable_agent",
        "nxis_configure_agent",
        "nxis_disable_agent",
        "nxis_pause_agents",
        "nxis_resume_agents",
        "nxis_agents_brand",
        "nxis_discord_handoff_status",
        "nxis_connect_discord_handoff",
        "nxis_test_discord_handoff",
        "nxis_disconnect_discord_handoff",
      ],
      actions: [
        "nxis_agent_access",
        "nxis_action_policy",
        "nxis_set_action_policy",
        "nxis_action_log",
        "nxis_standing_permissions",
        "nxis_revoke_standing_permission",
        "nxis_revoke_visitor",
        "nxis_bot_check",
        "nxis_bot_allowlist",
      ],
      connections: [
        "nxis_list_connections",
        "nxis_create_connection",
        "nxis_bind_connection",
        "nxis_test_connection",
        "nxis_reconnect_connection",
        "nxis_rotate_connection_secret",
        "nxis_delete_connection",
        "nxis_connect_gateway",
        "nxis_list_preset_choices",
        "nxis_route_status",
        "nxis_route_test",
        "nxis_gateway_connections",
        "nxis_gateway_connection",
      ],
      studio: [
        "nxis_studio_start",
        "nxis_studio_ask",
        "nxis_studio_events",
        "nxis_studio_sets",
        "nxis_studio_save_set",
        "nxis_studio_run_set",
        "nxis_studio_run_status",
        "nxis_studio_compare",
        "nxis_studio_save_draft",
      ],
      shopify: ["nxis_shopify_collections", "nxis_shopify_import"],
    });
    expect(DEFAULT_TOOLSETS).toEqual(["core", "onboarding"]);
  });

  it("hold every tool exactly once, and nothing that isn't a tool", () => {
    const listed = TOOLSET_NAMES.flatMap((set) => TOOLSETS[set].tools);
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed.filter((name) => !SERVER_TOOLS.includes(name)).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    expect(SERVER_TOOLS.map(toolsetOf)).toEqual(["core"]);
    for (const tool of TOOLS) expect(toolsetOf(tool.name), tool.name).toBeDefined();
    expect(toolsIn(TOOLSET_NAMES).map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
  });
});

describe("parseToolsets", () => {
  it("reads a comma-separated list, adds core, and keeps the canonical order", () => {
    expect(parseToolsets("onboarding")).toEqual(["core", "onboarding"]);
    expect(parseToolsets(" Shopify , agents,agents,")).toEqual(["core", "agents", "shopify"]);
    expect(parseToolsets("core")).toEqual(["core"]);
    expect(parseToolsets("all")).toEqual([...TOOLSET_NAMES]);
    expect(parseToolsets("studio,all")).toEqual([...TOOLSET_NAMES]);
  });

  it("rejects an unknown name or an empty list, exit 1, with the valid names", () => {
    for (const value of ["agentz", "core,agentz", "", " , ", true, undefined] as const) {
      let error: unknown;
      try {
        parseToolsets(value);
      } catch (err) {
        error = err;
      }
      expect(error, String(value)).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(1);
      expect((error as CliError).reason).toBe("invalid_toolsets");
      expect((error as CliError).message).toContain("core, onboarding, agents, actions, connections, studio, shopify, all");
    }
    expect(parseToolsets("core,")).toEqual(["core"]);
  });

  it("formats all as all, and a subset as its names", () => {
    expect(formatToolsets([...TOOLSET_NAMES])).toBe("all");
    expect(formatToolsets(["core", "studio"])).toBe("core,studio");
  });
});

describe("resolveToolsets", () => {
  it("takes the flag, then NXIS_MCP_TOOLSETS, then the default", () => {
    expect(resolveToolsets("studio", { NXIS_MCP_TOOLSETS: "all" })).toEqual({ toolsets: ["core", "studio"], source: "flag" });
    expect(resolveToolsets(undefined, { NXIS_MCP_TOOLSETS: "all" })).toEqual({ toolsets: [...TOOLSET_NAMES], source: "env" });
    expect(resolveToolsets(undefined, { NXIS_MCP_TOOLSETS: " " })).toEqual({ toolsets: ["core", "onboarding"], source: "default" });
    expect(resolveToolsets(undefined, {})).toEqual({ toolsets: ["core", "onboarding"], source: "default" });
  });

  it("names the variable when its value is unknown", () => {
    expect(() => resolveToolsets(undefined, { NXIS_MCP_TOOLSETS: "everything" })).toThrow(/"everything" in NXIS_MCP_TOOLSETS/);
  });
});

describe("the instructions", () => {
  it("say everything with every toolset loaded, and nothing about toolsets", () => {
    expect(serveInstructions(TOOLSET_NAMES)).toBe(SERVE_INSTRUCTIONS);
    for (const name of ["nxis_enable_agent", "nxis_studio_start", "nxis_create_connection", "nxis_set_action_policy", "nxis_shopify_import"]) {
      expect(SERVE_INSTRUCTIONS).toContain(name);
    }
    expect(SERVE_INSTRUCTIONS).not.toContain("toolset_not_loaded");
  });

  it("name only loaded tools, and say what isn't loaded and how to add it", () => {
    const text = serveInstructions(DEFAULT_TOOLSETS);
    const named = new Set(text.match(/nxis_[a-z_]+/g));
    const listed = [...toolsIn(DEFAULT_TOOLSETS).map((t) => t.name), "nxis_enable_toolsets"];
    for (const name of named) expect(listed, name).toContain(name);
    expect(text).toContain("nxis_bulk_autofill");
    expect(text).toContain("PAUSED");
    expect(text).toContain("Not loaded: agents (");
    expect(text).toContain("call nxis_enable_toolsets");
    expect(text).toContain("`nxis mcp install --add-toolsets <toolset>`");
    expect(text).toMatch(/A failure is a JSON object/);
  });
});

describe("the size budget", () => {
  it("allows up to 20% over the budget", () => {
    expect(checkBudget(12_000, 10_000)).toMatchObject({ ok: true, limit: 12_000 });
    expect(checkBudget(12_001, 10_000)).toMatchObject({ ok: false });
    expect(tokens(20_000)).toBe("5.0K–6.3K");
  });
});

describe("a server with some toolsets", () => {
  beforeAll(startFake);
  afterAll(stopFake);
  beforeEach(() => {
    resetFake();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    fake.responses["nxis_publish_entities"] = (a) => ({ dry_run: a["dry_run"] === true, published_count: 12 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanFake();
  });

  async function connect(opts: ServeServerOptions, elicit: boolean) {
    const { ctx } = capture({ io: { json: false, note: () => undefined, emit: () => undefined } });
    const connection = new ProvisioningConnection(ctx);
    const server = createServeServer(ctx, connection, opts);
    const client = new Client({ name: "test", version: "0.0.0" }, elicit ? { capabilities: { elicitation: {} } } : {});
    const asked: string[] = [];
    if (elicit) {
      client.setRequestHandler(ElicitRequestSchema, async (req) => {
        asked.push(req.params.message);
        return { action: "accept", content: { confirm: true } };
      });
    }
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return {
      client,
      asked,
      call: async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult,
      close: async () => {
        await client.close();
        await server.close();
        await connection.drop();
      },
    };
  }

  const body = (result: CallToolResult) =>
    JSON.parse((result.content.find((p) => p.type === "text") as { text: string }).text) as Record<string, unknown>;

  it("lists only their tools, and the instructions for them", async () => {
    const s = await connect({ toolsets: DEFAULT_TOOLSETS }, false);
    try {
      const { tools } = await s.client.listTools();
      expect(tools.map((t) => t.name)).toEqual([...toolsIn(DEFAULT_TOOLSETS).map((t) => t.name), "nxis_enable_toolsets"]);
      expect(tools).toHaveLength(21);
      expect(s.client.getInstructions()).toBe(serveInstructions(DEFAULT_TOOLSETS));
    } finally {
      await s.close();
    }
  });

  it("refuses a tool outside them with its toolset, the call and the command that add it, and sends nothing", async () => {
    const s = await connect({ toolsets: DEFAULT_TOOLSETS }, true);
    try {
      const result = await s.call("nxis_enable_agent", { agent: "support" });
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({
        ok: false,
        reason: "toolset_not_loaded",
        error:
          "nxis_enable_agent is in the agents toolset, which this server doesn't load (it loads core, onboarding). " +
          'Call nxis_enable_toolsets with toolsets ["agents"] to add it to this session.',
        tool: "nxis_enable_agent",
        toolset: "agents",
        loaded: ["core", "onboarding"],
        enable_tool: { name: "nxis_enable_toolsets", arguments: { toolsets: ["agents"] } },
        install_command: "nxis mcp install --add-toolsets agents",
        toolsets: "core,onboarding,agents",
        env: "NXIS_MCP_TOOLSETS=core,onboarding,agents",
        hint: expect.stringContaining("enable_tool"),
      });
      expect(s.asked).toEqual([]);
    } finally {
      await s.close();
    }
    expect(toolCalls()).toEqual([]);
  });

  it("enables a toolset for the session, tells the client the list changed, and is idempotent", async () => {
    const s = await connect({ toolsets: DEFAULT_TOOLSETS }, false);
    let changed = 0;
    s.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      changed++;
    });
    try {
      expect(s.client.getServerCapabilities()?.tools?.listChanged).toBe(true);
      const before = (await s.client.listTools()).tools.map((t) => t.name);
      expect(before).toContain("nxis_enable_toolsets");
      expect(before).not.toContain("nxis_studio_start");

      const enabled = await s.call("nxis_enable_toolsets", { toolsets: ["studio", "onboarding"] });
      expect(body(enabled)).toMatchObject({
        ok: true,
        added: ["studio"],
        loaded: ["core", "onboarding", "studio"],
        tools: TOOLSETS.studio.tools,
        install_command: "nxis mcp install --add-toolsets studio",
      });
      expect(String(body(enabled)["instructions"])).toMatch(/^13\. Studio/);
      await new Promise((r) => setTimeout(r, 20));
      expect(changed).toBe(1);
      const after = (await s.client.listTools()).tools.map((t) => t.name);
      expect(after).toEqual([...toolsIn(["core", "onboarding", "studio"]).map((t) => t.name), "nxis_enable_toolsets"]);

      expect(body(await s.call("nxis_enable_toolsets", { toolsets: ["studio"] }))).toMatchObject({ already_enabled: true, added: [] });
      const run = await s.call("nxis_studio_sets", {});
      expect(body(run)["reason"]).not.toBe("toolset_not_loaded");
      expect((await s.call("nxis_enable_toolsets", { toolsets: ["bogus"] })).isError).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("isn't listed when every toolset is loaded", async () => {
    const s = await connect({ toolsets: TOOLSET_NAMES }, false);
    try {
      const names = (await s.client.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(TOOLS.map((t) => t.name));
    } finally {
      await s.close();
    }
  });

  it("leaves a name no toolset has to the SDK", async () => {
    const s = await connect({ toolsets: DEFAULT_TOOLSETS }, false);
    try {
      const result = await s.call("nxis_no_such_tool");
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("not found");
    } finally {
      await s.close();
    }
  });

  it("still confirms a risky call in a loaded toolset, or refuses it when the client can't ask", async () => {
    const asks = await connect({ toolsets: DEFAULT_TOOLSETS }, true);
    try {
      expect((await asks.call("nxis_publish_entities", { schema_type: "Product" })).isError).toBeFalsy();
      expect(asks.asked[0]).toContain("Publish 12 draft Product records");
    } finally {
      await asks.close();
    }
    const cannot = await connect({ toolsets: DEFAULT_TOOLSETS }, false);
    try {
      expect(body(await cannot.call("nxis_publish_entities", { schema_type: "Product" }))).toMatchObject({
        reason: "confirmation_unavailable",
      });
    } finally {
      await cannot.close();
    }
  });

  it("lists every tool without toolsets, as before", async () => {
    const s = await connect({}, false);
    try {
      const { tools } = await s.client.listTools();
      expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
      expect(s.client.getInstructions()).toBe(SERVE_INSTRUCTIONS);
    } finally {
      await s.close();
    }
  });
});
