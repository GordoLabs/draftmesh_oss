// Connect-an-AI-assistant service (AGENT-010): catalog assembly. The config
// writes belonged to the local daemon and were deleted with it (#1407 Wave D).
//
// The registry/writers have their own unit suites; this covers the layer that
// decides WHAT gets written — the part where a wrong answer produces a config
// that looks plausible and never connects, or (worse) leaks a credential.

import { describe, expect, it } from "vitest";
import { buildConnectInfo, cloudMcpUrl } from "../src/connect/service.js";
import type { ConnectServiceDeps } from "../src/connect/service.js";

function deps(over: Partial<ConnectServiceDeps> = {}): ConnectServiceDeps {
  return {
    env: { home: "/home/maya", platform: "linux" },
    signedIn: async () => true,
    detect: {
      readFile: async () => null,
      pathExists: async () => true,
      commandExists: async () => true,
    },
    ...over,
  };
}

describe("cloudMcpUrl", () => {
  it("appends the hosted door path and tolerates a trailing slash", () => {
    expect(cloudMcpUrl("https://app.example.com")).toBe("https://app.example.com/mcp");
    expect(cloudMcpUrl("https://app.example.com/")).toBe("https://app.example.com/mcp");
  });
});

describe("buildConnectInfo", () => {
  it("offers cloud mode with the environment's own URL", async () => {
    const info = await buildConnectInfo(
      deps({ cloudOrigin: "https://app.example.com", signedIn: async () => true })
    );
    expect(info.cloudMcpUrl).toBe("https://app.example.com/mcp");
    expect(info.signedIn).toBe(true);
    const cursor = info.harnesses.find((h) => h.id === "cursor");
    const cloud = cursor?.modes.find((m) => m.mode === "cloud");
    expect(cloud?.unavailable).toBeUndefined();
    expect(cloud?.snippet).toContain("https://app.example.com/mcp");
  });

  it("still RENDERS cloud mode when signed out, with an honest reason", async () => {
    // Hiding it would leave an account holder never discovering the better
    // connection; the story forbids that.
    const info = await buildConnectInfo(
      deps({ cloudOrigin: "https://app.example.com", signedIn: async () => false })
    );
    const cloud = info.harnesses
      .find((h) => h.id === "cursor")
      ?.modes.find((m) => m.mode === "cloud");
    expect(cloud).toBeDefined();
    expect(cloud?.unavailable).toBe("not_signed_in");
    expect(info.signedIn).toBe(false);
  });

  it("marks cloud mode no_cloud and omits the URL when no cloud is configured", async () => {
    const info = await buildConnectInfo(deps());
    expect(info.cloudMcpUrl).toBeUndefined();
    const cloud = info.harnesses
      .find((h) => h.id === "cursor")
      ?.modes.find((m) => m.mode === "cloud");
    expect(cloud?.unavailable).toBe("no_cloud");
  });

  it("emits each harness's own remote shape — a wrong one silently never connects", async () => {
    const info = await buildConnectInfo(deps({ cloudOrigin: "https://app.example.com" }));
    const snippetFor = (id: string, mode: "cloud" | "local"): string =>
      info.harnesses.find((h) => h.id === id)?.modes.find((m) => m.mode === mode)?.snippet ?? "";

    // VS Code keys servers differently AND names the transport.
    const vscode = JSON.parse(snippetFor("vscode", "cloud")) as Record<string, unknown>;
    expect(Object.keys(vscode)).toEqual(["servers"]);
    expect((vscode["servers"] as Record<string, { type: string }>)["draftmesh"]?.type).toBe("http");

    // Cursor takes a bare url under mcpServers.
    const cursor = JSON.parse(snippetFor("cursor", "cloud")) as Record<string, unknown>;
    expect(Object.keys(cursor)).toEqual(["mcpServers"]);
    expect((cursor["mcpServers"] as Record<string, { url: string }>)["draftmesh"]?.url).toBe(
      "https://app.example.com/mcp"
    );

    // Codex is TOML, and only the managed table body.
    expect(snippetFor("codex", "cloud")).toContain("[mcp_servers.draftmesh]");
    expect(snippetFor("codex", "cloud")).toContain('url = "https://app.example.com/mcp"');

    // CLI harnesses get a command, not a config blob.
    expect(snippetFor("claude-code", "cloud")).toContain("claude mcp add --transport http");
  });

  it("offers every harness the hosted connector only: no local setup row (#1407)", async () => {
    const info = await buildConnectInfo(deps());
    expect(info.harnesses.length).toBeGreaterThan(0);
    for (const harness of info.harnesses) {
      expect(harness.modes.map((mode) => mode.mode)).toEqual(["cloud"]);
    }
    const all = info.harnesses.flatMap((h) => h.modes.map((m) => m.snippet)).join("\n");
    expect(all).not.toMatch(/npm i -g|draftmesh setup/);
  });

  it("quotes no write path on a BLOCKED cloud row — nothing can be written there", async () => {
    // "Writes <path>" is a promise about a Connect button that a blocked row
    // does not render. Under no_cloud the snippet is a placeholder URL too, so
    // the path would name a file for content we refuse to even copy.
    const noCloud = await buildConnectInfo(deps());
    const signedOut = await buildConnectInfo(
      deps({ cloudOrigin: "https://app.example.com", signedIn: async () => false })
    );
    for (const info of [noCloud, signedOut]) {
      const cursorCloud = info.harnesses
        .find((h) => h.id === "cursor")
        ?.modes.find((m) => m.mode === "cloud");
      expect(cursorCloud?.unavailable).toBeDefined();
      expect(cursorCloud?.configPath).toBeUndefined();
    }

    // Unblocked cloud, same harness: the path comes back.
    const live = await buildConnectInfo(
      deps({ cloudOrigin: "https://app.example.com", signedIn: async () => true })
    );
    expect(
      live.harnesses.find((h) => h.id === "cursor")?.modes.find((m) => m.mode === "cloud")
        ?.configPath
    ).toBe("/home/maya/.cursor/mcp.json");
  });

  it("never puts a credential in any snippet, in either mode", async () => {
    // The whole security posture of this surface: DraftMesh writes a URL or a
    // command into someone's config file — never a token. The daemon's own
    // per-boot bearer is read by the shim from the discovery file at runtime.
    const info = await buildConnectInfo(deps({ cloudOrigin: "https://app.example.com" }));
    const all = info.harnesses.flatMap((h) => h.modes.map((m) => m.snippet)).join("\n");
    expect(all).not.toMatch(/bearer|authorization|token|secret|password|api[_-]?key/i);
  });
});

describe("buildConnectInfo off device (the cloud host)", () => {
  const CLOUD = "https://app.example.com";
  // What the cloud host actually passes: it has no user filesystem, so the
  // device fields are inert and must never be reached.
  const EXPLODES = () => {
    throw new Error("off-device build touched the filesystem");
  };
  function cloudHostDeps(): ConnectServiceDeps {
    return {
      onDevice: false,
      cloudOrigin: CLOUD,
      signedIn: async () => true,
      env: { home: "", platform: "linux" },
      detect: {
        readFile: EXPLODES,
        pathExists: EXPLODES,
        commandExists: EXPLODES,
      },
    };
  }

  it("still answers a per-harness catalog — the whole point of the cloud panel", async () => {
    const info = await buildConnectInfo(cloudHostDeps());
    expect(info.onDevice).toBe(false);
    expect(info.cloudMcpUrl).toBe(`${CLOUD}/mcp`);
    // Every harness the local host lists, minus none: a browser-only user gets
    // the same coverage, just the cloud half of it.
    expect(info.harnesses.map((h) => h.id).sort()).toEqual(
      (await buildConnectInfo(deps({ cloudOrigin: CLOUD }))).harnesses.map((h) => h.id).sort()
    );
    for (const harness of info.harnesses) {
      expect(harness.modes.map((m) => m.mode)).toEqual(["cloud"]);
      expect(harness.modes[0]?.snippet).toContain(`${CLOUD}/mcp`);
      expect(harness.modes[0]?.unavailable).toBeUndefined();
    }
  });

  it("never probes the filesystem, and claims nothing about the machine", async () => {
    // The detect deps above throw; reaching this line at all is the assertion.
    const info = await buildConnectInfo(cloudHostDeps());
    for (const harness of info.harnesses) {
      expect(harness.installed).toBe(false);
      expect(harness.connected).toBeNull();
    }
  });

  it("offers no writable row — no config_write, no configPath to quote", async () => {
    const info = await buildConnectInfo(cloudHostDeps());
    const modes = info.harnesses.flatMap((h) => h.modes);
    expect(modes.length).toBeGreaterThan(0);
    for (const mode of modes) {
      expect(mode.method).not.toBe("config_write");
      expect(mode.configPath).toBeUndefined();
    }
  });

  it("uses each harness's exact supported CLI syntax off device", async () => {
    // Codex has BOTH a config file and a CLI. On device the file wins (the
    // snippet must match what Connect writes); off device there is no writer
    // to match, so the one-liner is the better instruction.
    const onDeviceCodex = (await buildConnectInfo(deps({ cloudOrigin: CLOUD }))).harnesses
      .find((h) => h.id === "codex")
      ?.modes.find((m) => m.mode === "cloud");
    expect(onDeviceCodex?.method).toBe("config_write");

    const offDeviceCodex = (await buildConnectInfo(cloudHostDeps())).harnesses.find(
      (h) => h.id === "codex"
    )?.modes[0];
    expect(offDeviceCodex?.method).toBe("cli");
    expect(offDeviceCodex?.snippet).toBe(
      "codex mcp add draftmesh --url https://app.example.com/mcp"
    );

    const offDeviceClaude = (await buildConnectInfo(cloudHostDeps())).harnesses.find(
      (h) => h.id === "claude-code"
    )?.modes[0];
    expect(offDeviceClaude?.method).toBe("cli");
    expect(offDeviceClaude?.snippet).toBe(
      "claude mcp add --transport http draftmesh https://app.example.com/mcp"
    );
  });

  it("falls back to a pasteable config for a harness with no CLI", async () => {
    const cursor = (await buildConnectInfo(cloudHostDeps())).harnesses.find(
      (h) => h.id === "cursor"
    )?.modes[0];
    expect(cursor?.method).toBe("manual");
    // Still the harness-shaped entry, not a bare URL — pasting it has to work.
    expect(cursor?.snippet).toContain("mcpServers");
    expect(cursor?.snippet).toContain(`${CLOUD}/mcp`);
  });
});
