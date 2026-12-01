import { describe, expect, it } from "vitest";
import { Client, ClientError, type WorkspaceInfo } from "../src/client.js";

const info = (over: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  id: "ws_abc",
  name: "desk",
  state: "awake",
  provider: "maritime",
  size: { vcpu: 2, memoryGb: 4 },
  idleSeconds: 300,
  autoMove: "off",
  hourlyUsd: 0.03,
  costUsd: 0,
  sessions: 1,
  createdAt: "2026-12-01T12:00:00.000Z",
  lastUsedAt: "2026-12-01T12:00:00.000Z",
  snapshot: null,
  ...over,
});

/** A stand-in for the hosted service's /v1/workspaces: records each call and answers from a table. */
function hosted(answers: Record<string, () => Response>) {
  const calls: { method: string; path: string; body?: unknown; auth?: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const raw = init?.body;
    const body = typeof raw === "string" ? JSON.parse(raw) : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : undefined;
    calls.push({ method: init?.method ?? "GET", path: url.pathname + url.search, body, auth: (init?.headers as Record<string, string>).Authorization });
    const answer = answers[`${init?.method ?? "GET"} ${url.pathname}`];
    return answer ? answer() : Response.json({ error: "not found" }, { status: 404 });
  };
  return { calls, client: new Client({ baseUrl: "https://hosted.test", apiKey: "srk_x", fetch }) };
}

describe("Client workspaces", () => {
  it("creates one with its options and keeps what the service answered", async () => {
    const { calls, client } = hosted({ "POST /v1/workspaces": () => Response.json(info(), { status: 201 }) });
    const ws = await client.workspaces.create({ name: "desk", idleSeconds: 120, autoMove: "price", folder: "/home/user/project", vcpu: 2, memoryGb: 4 });
    expect(ws.id).toBe("ws_abc");
    expect(ws.created?.provider).toBe("maritime");
    expect(calls).toEqual([
      { method: "POST", path: "/v1/workspaces", body: { name: "desk", idleSeconds: 120, autoMove: "price", folder: "/home/user/project", vcpu: 2, memoryGb: 4 }, auth: "Bearer srk_x" },
    ]);
  });

  it("lists them, and reads one by id without a request until it is used", async () => {
    const { calls, client } = hosted({
      "GET /v1/workspaces": () => Response.json({ workspaces: [info(), info({ id: "ws_def", state: "asleep", hourlyUsd: 0 })] }),
      "GET /v1/workspaces/ws_def": () => Response.json(info({ id: "ws_def", state: "asleep", hourlyUsd: 0 })),
    });
    expect((await client.workspaces.list()).map((w) => w.id)).toEqual(["ws_abc", "ws_def"]);
    const ws = client.workspaces.get("ws_def");
    expect(calls).toHaveLength(1);
    expect((await ws.info()).state).toBe("asleep");
  });

  it("runs commands and passes on what waking took", async () => {
    const { calls, client } = hosted({
      "POST /v1/workspaces/ws_abc/exec": () =>
        Response.json({ exitCode: 0, stdout: "hi\n", stderr: "", durationMs: 4, woke: true, wakeMs: 2100, restored: { from: "maritime", to: "boat", snapshotAt: "2026-12-01T12:00:00.000Z", folder: "/home/user" } }),
    });
    const r = await client.workspaces.get("ws_abc").exec("echo hi", { cwd: "/tmp", timeoutSeconds: 30 });
    expect(r).toMatchObject({ stdout: "hi\n", woke: true, wakeMs: 2100, restored: { to: "boat" } });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v1/workspaces/ws_abc/exec", body: { cmd: "echo hi", cwd: "/tmp", timeoutSeconds: 30 } });
  });

  it("reads and writes files as bytes", async () => {
    const { calls, client } = hosted({
      "PUT /v1/workspaces/ws_abc/files": () => Response.json({ ok: true }),
      "GET /v1/workspaces/ws_abc/files": () => new Response(new Uint8Array([104, 105])),
    });
    const ws = client.workspaces.get("ws_abc");
    await ws.writeFile("/home/user/a b.txt", "hi");
    expect(await ws.readText("/home/user/a b.txt")).toBe("hi");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /v1/workspaces/ws_abc/files?path=%2Fhome%2Fuser%2Fa%20b.txt", "GET /v1/workspaces/ws_abc/files?path=%2Fhome%2Fuser%2Fa%20b.txt"]);
    expect(calls[0].body).toBe("hi");
  });

  it("sleeps, wakes, snapshots, moves and deletes", async () => {
    const { calls, client } = hosted({
      "POST /v1/workspaces/ws_abc/sleep": () => Response.json(info({ state: "asleep", hourlyUsd: 0, snapshot: { at: "2026-12-01T12:05:00.000Z", bytes: 191 } })),
      "POST /v1/workspaces/ws_abc/wake": () => Response.json({ ...info(), woke: true, wakeMs: 1900 }),
      "POST /v1/workspaces/ws_abc/snapshot": () => Response.json(info({ snapshot: { at: "2026-12-01T12:06:00.000Z", bytes: 200 } })),
      "POST /v1/workspaces/ws_abc/move": () => Response.json({ ...info({ provider: "boat" }), moved: { from: "maritime", to: "boat", folder: "/home/node", movedTo: "/home/user", bytes: 191 } }),
      "DELETE /v1/workspaces/ws_abc": () => Response.json({ id: "ws_abc", deleted: true }),
    });
    const ws = client.workspaces.get("ws_abc");
    expect((await ws.sleep()).snapshot?.bytes).toBe(191);
    expect((await ws.wake()).woke).toBe(true);
    expect((await ws.snapshot()).snapshot?.bytes).toBe(200);
    expect((await ws.move({ provider: "boat" })).moved.movedTo).toBe("/home/user");
    await ws.delete();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /v1/workspaces/ws_abc/sleep",
      "POST /v1/workspaces/ws_abc/wake",
      "POST /v1/workspaces/ws_abc/snapshot",
      "POST /v1/workspaces/ws_abc/move",
      "DELETE /v1/workspaces/ws_abc",
    ]);
    expect(calls[3].body).toEqual({ provider: "boat" });
  });

  it("raises the service's refusals as ClientError", async () => {
    const { client } = hosted({ "POST /v1/workspaces/ws_abc/exec": () => Response.json({ error: "out of credit: add credit on the dashboard" }, { status: 402 }) });
    const err = await client.workspaces.get("ws_abc").exec("id").catch((e) => e);
    expect(err).toBeInstanceOf(ClientError);
    expect(err.status).toBe(402);
    expect(err.message).toContain("out of credit: add credit on the dashboard");
  });
});
