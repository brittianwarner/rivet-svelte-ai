/**
 * Bridge lifecycle against the real stock RivetKit client (`rivetkit/client`)
 * with a scripted `WebSocket` transport.
 *
 * Optional vendored `Symbol.for("@rivetkit/svelte.connHooks")` behaviors
 * (parse-time deadlines during delayed scheduling lookups, native open-attempt
 * hooks, and `ActorConnRaw.action({ signal })` pre-Init queue scrubbing) are
 * covered by `framework-base-lifecycle.test.ts` and `action-middleware.svelte.test.ts`.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createClient } from "rivetkit/client";
import {
  createRivetKit,
  MAX_TIMEOUT_CHUNK_MS,
  monotonicNow,
  type ActorOwnerLease,
} from "../internal/framework-base.js";
import { createRivetKitWithClient } from "../index.js";

type SocketScript = (socket: ScriptedWebSocket, index: number) => void;

let onSocketCreated: SocketScript = () => {};
const sockets: ScriptedWebSocket[] = [];

class ScriptedWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  binaryType = "arraybuffer";
  protocol = "";
  extensions = "";
  bufferedAmount = 0;
  frames: unknown[] = [];
  onFrame: ((frame: unknown) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    super();
    const index = sockets.length;
    sockets.push(this);
    onSocketCreated(this, index);
  }

  send(data: string): void {
    const parsed = JSON.parse(data);
    this.frames.push(parsed);
    this.onFrame?.(parsed);
  }

  message(body: unknown): void {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ body }) }),
    );
  }

  open(actorId = "actor-real-1"): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
    this.message({
      tag: "Init",
      val: { actorId, connectionId: `conn-${sockets.indexOf(this)}` },
    });
  }

  close(code = 1000, reason = ""): void {
    this.serverClose(code, reason);
  }

  serverClose(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const event = Object.assign(new Event("close"), {
      code,
      reason,
      wasClean: code === 1000,
    });
    this.dispatchEvent(event);
  }
}

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;

beforeAll(() => {
  globalThis.WebSocket = ScriptedWebSocket as unknown as typeof WebSocket;
  console.error = () => {};
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  sockets.length = 0;
  onSocketCreated = () => {};
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  globalThis.WebSocket = originalWebSocket;
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await wait(5);
  }
}

function makeRealClient(extra: Record<string, unknown> = {}) {
  return createClient({
    endpoint: "http://127.0.0.1:1",
    encoding: "json",
    disableMetadataLookup: true,
    gateway: { skipReadyWait: true },
    devtools: false,
    ...extra,
  } as never);
}

describe("bridge over the real RivetKit client", () => {
  test("a rejected handshake parks, backs off, and leaks nothing", async () => {
    onSocketCreated = (ws) => {
      setTimeout(() => ws.serverClose(1008, "user.forbidden"), 1);
    };
    const client = makeRealClient();
    const conns = (client as unknown as Record<symbol, Set<unknown>>)[
      Object.getOwnPropertySymbols(client).find((symbol) =>
        String(symbol).includes("actorConns"),
      ) ?? Symbol("missing")
    ];
    const framework = createRivetKit(client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "doc-1"],
    });
    const lease = actor.mount();

    await waitFor(() => actor.state.state.error !== null, 2_000);
    expect(actor.state.state.connStatus).toBe("idle");
    expect(actor.state.state.retryMode).toBe("backoff");
    expect(actor.state.state.parkReason).toBe("open_failed");
    expect(actor.state.state.error?.message).toContain("forbidden");

    await wait(150);
    expect(sockets).toHaveLength(1);

    await waitFor(() => sockets.length >= 2, 2_000);
    // Parked connections are disposed immediately on park, so client.actorConns
    // holds at most 1 live connection (0 while parked, 1 while connecting).
    if (conns) expect(conns.size).toBeLessThanOrEqual(1);

    lease.unmount();
    await wait(20);
    if (conns) expect(conns.size).toBe(0);
    const opened = sockets.length;
    await wait(600);
    expect(sockets.length).toBe(opened);
    await client.dispose();
  });

  test("SubscriptionRequest refusal (1011 auth.forbidden) escalates backoff instead of hot-looping", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);

    onSocketCreated = (ws) => {
      // Complete Init, then refuse when the client sends SubscriptionRequest!
      ws.onFrame = (frame) => {
        const body = (frame as { body?: { tag?: string } })?.body;
        if (body?.tag === "SubscriptionRequest") {
          setTimeout(() => ws.serverClose(1011, "auth.forbidden"), 5);
        }
      };
      setTimeout(() => ws.open("actor-sub-refuse"), 1);
    };

    const client = makeRealClient();
    const framework = createRivetKit(client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "sub-refuse"],
    });
    const lease = actor.mount();

    // Register a real event subscription on each new connection so SubscriptionRequest is sent!
    const subscribeLatest = () => {
      const conn = actor.state.state.connection as unknown as {
        on: (e: string, h: () => void) => () => void;
      } | null;
      conn?.on("updated", () => {});
    };
    subscribeLatest();
    actor.state.subscribe(({ currentVal }) => {
      if (currentVal.connection && currentVal.connStatus === "connecting") {
        subscribeLatest();
      }
    });

    // Socket 1 opens at t=1ms -> SubscriptionRequest -> refused at t=6ms -> parks backoff (250ms -> t=256ms)
    await vi.advanceTimersByTimeAsync(6);
    expect(sockets).toHaveLength(1);
    expect(actor.state.state.retryMode).toBe("backoff");
    expect(actor.state.state.parkReason).toBe("subscription_forbidden");

    // Attempt 2 opens at t=256ms -> refused at t=262ms -> backoff grows to 500ms (t=762ms, NOT reset to 250ms!)
    await vi.advanceTimersByTimeAsync(249);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(6);
    expect(actor.state.state.retryMode).toBe("backoff");

    // Must wait full 500 ms (proving R1 storm is fixed end-to-end against real vendored client!)
    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);

    lease.unmount();
    await vi.advanceTimersByTimeAsync(10);
    await client.dispose();
  });

  test("handshake refusal with #retry_after_ms=120000 parks and honors the 120 s deadline on stock rivetkit", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);

    onSocketCreated = (ws, index) => {
      if (index === 0) {
        setTimeout(() => {
          ws.serverClose(1008, "user.rate_limited#retry_after_ms=120000");
        }, 10);
      }
    };

    const client = makeRealClient();
    const framework = createRivetKit(client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "sched-1"],
    });
    const lease = actor.mount();

    // Wait for handshake refusal; stock rivetkit parses #retry_after_ms=120000
    // into ActorError.metadata.retry_after_ms and framework-base parks until it elapses.
    await vi.advanceTimersByTimeAsync(15);
    const deadlineAfterClose = actor.state.state.retryAfterUntilMs;
    expect(deadlineAfterClose).not.toBeNull();
    expect(actor.state.state.retryMode).toBe("backoff");
    expect(actor.state.state.parkReason).toBe("open_failed");
    expect(sockets).toHaveLength(1);

    // Advance right up to deadline - 1 ms -> still 1 socket
    const remaining = Math.ceil(deadlineAfterClose! - monotonicNow());
    await vi.advanceTimersByTimeAsync(remaining - 1);
    expect(sockets).toHaveLength(1);

    // Cross deadline -> socket 2 opens!
    await vi.advanceTimersByTimeAsync(10);
    expect(sockets).toHaveLength(2);

    lease.unmount();
    await vi.advanceTimersByTimeAsync(10);
    await client.dispose();
  });

  test("2^31 ms retry_after_ms on parked handshake refusal chunks cleanly in the bridge and disposes mid-chunk cleanly", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);

    const hugeRetryMs = MAX_TIMEOUT_CHUNK_MS + 1;
    onSocketCreated = (ws, index) => {
      if (index === 0) {
        setTimeout(() => {
          ws.serverClose(
            1008,
            `user.rate_limited#retry_after_ms=${hugeRetryMs}`,
          );
        }, 5);
      }
    };

    const client = makeRealClient();
    const framework = createRivetKit(client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "huge-retry"],
    });
    const lease = actor.mount();

    await vi.advanceTimersByTimeAsync(10);
    expect(actor.state.state.retryMode).toBe("backoff");
    expect(actor.state.state.retryAfterUntilMs).not.toBeNull();
    expect(sockets).toHaveLength(1);

    // Must NOT wrap to 1 ms!
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);

    // Disposing mid-chunk leaves 0 further sockets and cleans up timers!
    lease.unmount();
    await vi.advanceTimersByTimeAsync(10);
    await client.dispose();
    expect(sockets).toHaveLength(1);
  });

  test("timed-out socket 1 resuming refreshAuthToken after socket 2 connected leaves socket 2 healthy", async () => {
    vi.useFakeTimers();
    let resolveRefresh!: (ok: boolean) => void;
    let refreshCalls = 0;

    onSocketCreated = (ws, index) => {
      if (index === 0) {
        // Socket 1 never sends Init — times out or closes with token_expired after open
        setTimeout(() => {
          ws.serverClose(1008, "auth.token_expired");
        }, 5);
      } else if (index === 1) {
        setTimeout(() => {
          ws.open("actor-fenced-2");
          ws.onFrame = (frame) => {
            const body = (frame as { body?: { tag?: string; val?: { id: number } } })
              ?.body;
            if (body?.tag === "ActionRequest") {
              ws.message({
                tag: "ActionResponse",
                val: { id: body.val!.id, output: "ok-from-socket-2" },
              });
            }
          };
        }, 1);
      }
    };

    const client = makeRealClient({
      getToken: () => {
        refreshCalls += 1;
        if (refreshCalls === 1) return "tok-1";
        return new Promise<string>((resolve) => {
          resolveRefresh = () => resolve("tok-2");
        });
      },
    });
    const framework = createRivetKit(client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "fenced-refresh"],
    });
    const lease = actor.mount();

    // Let socket 1 close and enter async token refresh
    await vi.advanceTimersByTimeAsync(20);

    // Explicit reconnect opens socket 2 while socket 1's refresh is still pending!
    lease.reconnect();
    await vi.advanceTimersByTimeAsync(20);
    expect(actor.state.state.connStatus).toBe("connected");

    // Socket 1's stale refresh now resolves; Track A's #openAttemptId fence + bridge connGen
    // MUST ignore it so socket 2 stays connected and serves actions cleanly!
    resolveRefresh?.(false);
    await vi.advanceTimersByTimeAsync(50);

    expect(actor.state.state.connStatus).toBe("connected");
    const conn = actor.state.state.connection as unknown as {
      action: (opts: { name: string; args: unknown[] }) => Promise<unknown>;
    };
    await expect(conn.action({ name: "ping", args: [] })).resolves.toBe(
      "ok-from-socket-2",
    );

    lease.unmount();
    await vi.advanceTimersByTimeAsync(10);
    await client.dispose();
  });

  test("two owners on one connecting socket: disposing Owner A before Init settles Owner A's middleware action immediately while Owner B completes cleanly", async () => {
    const receivedRequests: Array<{ name: string; args: unknown[] }> = [];
    onSocketCreated = (ws) => {
      ws.onFrame = (frame) => {
        const body = (
          frame as {
            body?: {
              tag?: string;
              val?: { id: number; name: string; args: unknown[] };
            };
          }
        )?.body;
        if (body?.tag === "ActionRequest" && body.val) {
          receivedRequests.push({ name: body.val.name, args: body.val.args });
          ws.message({
            tag: "ActionResponse",
            val: { id: body.val.id, output: `echo:${String(body.val.args[0])}` },
          });
        }
      };
    };

    const client = makeRealClient();
    const rivet = createRivetKitWithClient(client as never);
    const actorA = rivet.createReactiveActor({
      name: "document" as never,
      key: ["document", "shared-connecting-queue"],
      actionDefaults: { guardConnection: false },
    });
    const actorB = rivet.createReactiveActor({
      name: "document" as never,
      key: ["document", "shared-connecting-queue"],
      actionDefaults: { guardConnection: false },
    });

    actorA.mount();
    actorB.mount();

    await waitFor(() => sockets.length === 1, 1_000);
    expect(actorA.connStatus).toBe("connecting");
    expect(actorB.connStatus).toBe("connecting");

    // Queue untimed actions on BOTH owners before Init arrives.
    const pendingA = (actorA as unknown as { saveDraft: (s: string) => Promise<unknown> }).saveDraft(
      "from-owner-a",
    );
    const pendingB = (actorB as unknown as { saveDraft: (s: string) => Promise<unknown> }).saveDraft(
      "from-owner-b",
    );

    // Owner A disposes while Owner B keeps the shared connecting socket alive.
    actorA.dispose();
    await expect(pendingA).resolves.toBeUndefined();

    // Now Init arrives on the shared socket.
    sockets[0]!.open("actor-shared-queue");
    await expect(pendingB).resolves.toBe("echo:from-owner-b");
    expect(actorB.connStatus).toBe("connected");

    // Owner B's request reached the server cleanly on the shared socket.
    // (Note: stock rivetkit@3.1.1 does not scrub pre-Init queued frames on signal abort.)
    const ownerBFrames = receivedRequests.filter(
      (req) => req.args[0] === "from-owner-b",
    );
    expect(ownerBFrames).toHaveLength(1);

    actorB.dispose();
    await rivet.dispose();
    await client.dispose();
  });

  test("two owners on one connecting socket with actionDefaults omitted: disposing Owner A before Init leaves Owner B healthy", async () => {
    const receivedRequests: Array<{ name: string; args: unknown[] }> = [];
    onSocketCreated = (ws) => {
      ws.onFrame = (frame) => {
        const body = (
          frame as {
            body?: {
              tag?: string;
              val?: { id: number; name: string; args: unknown[] };
            };
          }
        )?.body;
        if (body?.tag === "ActionRequest" && body.val) {
          receivedRequests.push({ name: body.val.name, args: body.val.args });
          ws.message({
            tag: "ActionResponse",
            val: { id: body.val.id, output: `echo:${String(body.val.args[0])}` },
          });
        }
      };
    };

    const client = makeRealClient();
    const rivet = createRivetKitWithClient(client as never);
    // BOTH actionDefaults objects intentionally omitted (default action proxy path).
    const actorA = rivet.createReactiveActor({
      name: "document" as never,
      key: ["document", "shared-default-proxy-queue"],
    });
    const actorB = rivet.createReactiveActor({
      name: "document" as never,
      key: ["document", "shared-default-proxy-queue"],
    });

    actorA.mount();
    actorB.mount();

    await waitFor(() => sockets.length === 1, 1_000);
    expect(actorA.connStatus).toBe("connecting");
    expect(actorB.connStatus).toBe("connecting");

    const pendingB = (
      actorB as unknown as { saveDraft: (s: string) => Promise<unknown> }
    ).saveDraft("from-owner-b");

    // Dispose Owner A while Owner B keeps the shared connecting socket alive.
    actorA.dispose();
    expect(actorA.connStatus).toBe("idle");
    expect(actorA.connection).toBeNull();
    await expect(
      (actorA as unknown as { saveDraft: (s: string) => Promise<unknown> }).saveDraft(
        "after-dispose",
      ),
    ).rejects.toThrow();

    // Deliver Init on the shared socket: Owner B's saveDraft completes cleanly.
    sockets[0]!.open("actor-default-proxy-queue");
    await expect(pendingB).resolves.toBe("echo:from-owner-b");
    expect(actorB.connStatus).toBe("connected");

    const ownerBFrames = receivedRequests.filter(
      (req) => req.args[0] === "from-owner-b",
    );
    expect(ownerBFrames).toHaveLength(1);

    actorB.dispose();
    await rivet.dispose();
    await client.dispose();
  });

  test("synchronous getParams invoking lease.reconnect() before returning does not overwrite or dispose the replacement socket", async () => {
    const decodeSocketConnParams = (ws: ScriptedWebSocket): unknown => {
      const list = Array.isArray(ws.protocols)
        ? ws.protocols
        : ws.protocols
          ? [ws.protocols]
          : [];
      const entry = list.find((p) => p.startsWith("rivet_conn_params."));
      if (!entry) return undefined;
      return JSON.parse(
        decodeURIComponent(entry.slice("rivet_conn_params.".length)),
      );
    };

    const client = makeRealClient();
    const framework = createRivetKit(client as never);
    const leaseRef: { current?: ActorOwnerLease } = {};
    let callCount = 0;

    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "sync-reentrant-getparams"],
      getParams: (): Promise<{ token: string }> => {
        callCount += 1;
        if (callCount === 2) {
          // Synchronously supersede this dial BEFORE returning a Promise!
          leaseRef.current!.reconnect();
          return Promise.resolve({ token: "superseded-gen-2" });
        }
        return Promise.resolve({ token: `live-gen-${callCount}` });
      },
    });

    const lease = actor.mount();
    leaseRef.current = lease;
    await waitFor(() => sockets.length === 1, 1_000);
    sockets[0]!.open("actor-sync-reentrant-1");
    await waitFor(() => actor.state.state.connStatus === "connected", 1_000);

    // Trigger dial #2 which synchronously re-enters dial #3 inside getParams().
    lease.reconnect();

    // Immediately after synchronous return, bridge state MUST reflect live dial #3
    // (NOT overwritten with superseded dial #2 or "idle").
    expect(actor.state.state.connStatus).toBe("connecting");
    expect(actor.state.state.connection).not.toBeNull();
    const liveConn = actor.state.state.connection as unknown as {
      connStatus: string;
      action: (opts: { name: string; args: unknown[] }) => Promise<unknown>;
    };
    expect(liveConn.connStatus).not.toBe("idle");

    // Wait for dial #3's socket to open; dial #2 must never open a socket.
    await waitFor(() => sockets.length === 2, 1_000);
    await wait(25);
    expect(sockets).toHaveLength(2);
    expect(decodeSocketConnParams(sockets[1]!)).toEqual({
      token: "live-gen-3",
    });

    sockets[1]!.onFrame = (frame) => {
      const body = (
        frame as { body?: { tag?: string; val?: { id: number } } }
      )?.body;
      if (body?.tag === "ActionRequest" && body.val) {
        sockets[1]!.message({
          tag: "ActionResponse",
          val: { id: body.val.id, output: "pong-gen-3" },
        });
      }
    };
    sockets[1]!.open("actor-sync-reentrant-3");
    await waitFor(() => actor.state.state.connStatus === "connected", 1_000);

    // Bridge status and published socket agree, and actions flow cleanly on dial #3.
    expect(actor.state.state.connection).toBe(liveConn);
    expect(actor.state.state.connStatus).toBe("connected");
    expect(liveConn.connStatus).toBe("connected");
    await expect(liveConn.action({ name: "ping", args: [] })).resolves.toBe(
      "pong-gen-3",
    );

    lease.unmount();
    await wait(20);
    await client.dispose();
  });

  test("static params from unmounted Owner A are never retained on the SDK handle or reused on Owner B dials", async () => {
    const decodeSocketConnParams = (ws: ScriptedWebSocket): unknown => {
      const list = Array.isArray(ws.protocols)
        ? ws.protocols
        : ws.protocols
          ? [ws.protocols]
          : [];
      const entry = list.find((p) => p.startsWith("rivet_conn_params."));
      if (!entry) return undefined;
      return JSON.parse(
        decodeURIComponent(entry.slice("rivet_conn_params.".length)),
      );
    };

    const client = makeRealClient();
    const framework = createRivetKit(client as never);

    // Case 1: Owner A has static params { token: "a" }, Owner B has { token: "b" }.
    const ownerA1 = framework.getOrCreateActor({
      name: "document" as never,
      actorId: "actor-static-iso-1",
      params: { token: "a" },
    });
    const leaseA1 = ownerA1.mount();
    await waitFor(() => sockets.length === 1, 1_000);
    expect(decodeSocketConnParams(sockets[0]!)).toEqual({ token: "a" });

    const ownerB1 = framework.getOrCreateActor({
      name: "document" as never,
      actorId: "actor-static-iso-1",
      params: { token: "b" },
    });
    const leaseB1 = ownerB1.mount();
    leaseA1.unmount();

    expect("params" in ownerB1.state.state.opts).toBe(false);
    // Next dial uses Owner B's static params ("b"), never Owner A's ("a").
    leaseB1.reconnect();
    await waitFor(() => sockets.length === 2, 1_000);
    expect(decodeSocketConnParams(sockets[1]!)).toEqual({ token: "b" });

    leaseB1.unmount();
    await wait(20);

    // Case 2: Owner A has static params { token: "a" }, Owner B has NO params.
    const ownerA2 = framework.getOrCreateActor({
      name: "document" as never,
      actorId: "actor-static-iso-2",
      params: { token: "a" },
    });
    const leaseA2 = ownerA2.mount();
    await waitFor(() => sockets.length === 3, 1_000);
    expect(decodeSocketConnParams(sockets[2]!)).toEqual({ token: "a" });

    const ownerB2 = framework.getOrCreateActor({
      name: "document" as never,
      actorId: "actor-static-iso-2",
    });
    const leaseB2 = ownerB2.mount();
    leaseA2.unmount();

    // Next dial sends NO params at all (never leaks Owner A's "a").
    leaseB2.reconnect();
    await waitFor(() => sockets.length === 4, 1_000);
    expect(decodeSocketConnParams(sockets[3]!)).toBeUndefined();

    leaseB2.unmount();
    await wait(20);
    await client.dispose();
  });

  test("synchronous actor.dispose() from first getParams() during mount() releases immediately with status idle and 0 open scripted sockets (Astra #1)", async () => {
    const client = makeRealClient();
    const rivet = createRivetKitWithClient(client as never);
    let getParamsCalls = 0;

    const actor = rivet.createReactiveActor({
      name: "document" as never,
      actorId: "actor-sync-dispose-on-mount",
      getParams: () => {
        getParamsCalls += 1;
        actor.dispose();
        return Promise.resolve({ token: "disposed-during-first-mount" });
      },
    });

    const release = actor.mount();

    // Immediately upon mount() returning: status MUST be idle, no live
    // connection published, and 0 scripted sockets open.
    expect(getParamsCalls).toBe(1);
    expect(actor.connStatus).toBe("idle");
    expect(actor.connection).toBeNull();
    expect(sockets.filter((s) => s.readyState !== 3)).toHaveLength(0);

    // After microtasks and zero-owner grace eviction settle, STILL 0 sockets open
    // and status remains idle.
    await wait(30);
    expect(actor.connStatus).toBe("idle");
    expect(actor.connection).toBeNull();
    expect(sockets).toHaveLength(0);
    expect(sockets.filter((s) => s.readyState !== 3)).toHaveLength(0);

    // Calling returned noop release is safe and idempotent.
    release();
    await rivet.dispose({ disposeClient: false });
    await client.dispose();
  });
});
