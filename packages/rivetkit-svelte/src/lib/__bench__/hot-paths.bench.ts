/**
 * Hot-path microbenchmarks for @rivetkit/svelte (Suite 1 / F13).
 *
 * Runs under `node` env with `conditions: ["browser"]` and real compiled
 * Svelte 5 client runes (`vitest.bench.config.ts`) — zero jsdom overhead, zero
 * runes-shim, and real `framework-base` + fake driver fixtures.
 *
 * Sanity invariants verified during the run:
 * - `BROWSER === true` (never benchmarking an inert SSR facade)
 * - Real `.action({ name, args, signal })` dispatch is exercised by interceptor benches
 * - Untimed actions reuse ONE shared per-owner lifecycle `AbortSignal` (`signalChanges === 0`);
 *   timed actions allocate one per-call `AbortController` (`signalChanges === calls - 1`)
 * - Status-push benches configure `flapGuardThreshold: 0, parkedResetStabilityMs: 0` and
 *   assert the EXACT delivered listener callback count (`=== batch * invocations`)
 * - Cold-mount bench drains eviction timers in `afterEach` (outside timed samples) and
 *   asserts `driverOpenCount === measuredColdMounts`
 * - Warm-reuse bench reuses 1 shared socket (`warmDriverOpenCount === 1`)
 * - `$derived` `isConnected` bench asserts 0 spurious effect re-runs under non-connected
 *   status churn vs 100% re-runs on the un-memoized baseline
 * - Every sync micro-op writes to a consumed sink and runs in bounded batches so
 *   `tinybench` never triggers `RangeError: Invalid array length`.
 *
 * Run with: `cd packages/rivetkit-svelte && bun run bench`
 */
import { test, describe, beforeAll, afterAll, expect } from "vitest";
import { BROWSER } from "esm-env";
import {
  createConnectionInspector,
  createRivetKitWithClient,
} from "../index.js";
import { createRivetKit as createFrameworkRivetKit } from "../internal/framework-base.js";
import { extract } from "../internal/extract.js";
import { createEffectProbe } from "./effect-harness.svelte.js";

// Consumed module-level sink preventing dead-code elimination.
let sink: unknown = 0;

// Bounded batch sizes for sub-microsecond synchronous operations.
const SYNC_BATCH = 64;
const EXTRACT_BATCH = 512;
const PUSH_BATCH = 32;
// The equal-workload dispatch pair is ~15 ns per commit: ×1024 keeps each
// sample at ~15–30 µs so shared-machine noise cannot flip the median.
const EQUAL_WORKLOAD_BATCH = 1024;
// ×128 non-connected pushes per sample for the paired `$derived` comparison.
const NON_CONNECTED_BATCH = 128;
const COLD_MOUNT_BATCH = 16;
const WARM_MOUNT_BATCH = 32;
const RUN_OPTS = { time: 100, warmupTime: 25 };
// The three paired comparisons judge median AND p75. On a shared machine a
// burst of CPU contention slows a stretch of samples ~2–3×, and the two sides
// sample one after the other, so a short window lets one burst fill a single
// side's p75. A 1 s window per side averages those bursts out.
const PAIRED_RUN_OPTS = { time: 1000, warmupTime: 100 };

// ---------------------------------------------------------------------------
// Real framework-base + fake driver fixture (no vi.mock of framework-base!)
// ---------------------------------------------------------------------------

type Status = "idle" | "connecting" | "connected" | "disconnected";
type MockListener = (...args: unknown[]) => void;

interface ActionSignalStats {
  readonly calls: number;
  readonly firstSignal: AbortSignal | undefined;
  readonly signalChanges: number;
}

interface BenchConn {
  readonly id: string;
  connStatus: Status;
  actionDispatchCount: number;
  readonly statusListenerCount: number;
  readonly statusDeliveries: number;
  readonly actionSignalStats: ActionSignalStats;
  resetActionSignalStats: () => void;
  ping: () => Promise<string>;
  action: (opts: {
    name: string;
    args: unknown[];
    signal?: AbortSignal;
  }) => Promise<unknown>;
  on: (eventName: string, handler: MockListener) => () => void;
  onStatusChange: (cb: (status: Status) => void) => () => void;
  onError: (cb: (err: Error) => void) => () => void;
  setStatus: (next: Status) => void;
  dispose: () => Promise<void>;
}

function createFakeDriver(initialStatus: Status = "connected") {
  let driverOpenCount = 0;
  let actionDispatchCount = 0;
  let seq = 0;
  const connections: BenchConn[] = [];

  function makeConn(): BenchConn {
    driverOpenCount += 1;
    const id = `conn-${++seq}`;
    let status: Status = initialStatus;
    let statusDeliveries = 0;
    let signalCalls = 0;
    let firstSignal: AbortSignal | undefined;
    let lastSignal: AbortSignal | undefined;
    let signalChanges = 0;
    const statusListeners = new Set<(s: Status) => void>();
    const errorListeners = new Set<(e: Error) => void>();
    const eventListeners = new Map<string, Set<MockListener>>();

    const conn: BenchConn = {
      id,
      actionDispatchCount: 0,
      get connStatus() {
        return status;
      },
      get statusListenerCount() {
        return statusListeners.size;
      },
      get statusDeliveries() {
        return statusDeliveries;
      },
      get actionSignalStats(): ActionSignalStats {
        return {
          calls: signalCalls,
          firstSignal,
          signalChanges,
        };
      },
      resetActionSignalStats() {
        signalCalls = 0;
        firstSignal = undefined;
        lastSignal = undefined;
        signalChanges = 0;
      },
      ping: () => Promise.resolve(`pong:${id}`),
      action(opts) {
        actionDispatchCount += 1;
        conn.actionDispatchCount += 1;
        signalCalls += 1;
        if (signalCalls === 1) {
          firstSignal = opts.signal;
          lastSignal = opts.signal;
        } else if (opts.signal !== lastSignal) {
          signalChanges += 1;
          lastSignal = opts.signal;
        }
        if (opts.name === "ping") return Promise.resolve(`pong:${id}`);
        return Promise.resolve(opts.args[0]);
      },
      on(eventName, handler) {
        let bucket = eventListeners.get(eventName);
        if (!bucket) {
          bucket = new Set();
          eventListeners.set(eventName, bucket);
        }
        bucket.add(handler);
        return () => bucket!.delete(handler);
      },
      onStatusChange(cb) {
        statusListeners.add(cb);
        if (status === "connected") {
          statusDeliveries += 1;
          cb("connected");
        }
        return () => statusListeners.delete(cb);
      },
      onError(cb) {
        errorListeners.add(cb);
        return () => errorListeners.delete(cb);
      },
      setStatus(next) {
        status = next;
        for (const cb of statusListeners) {
          statusDeliveries += 1;
          cb(next);
        }
      },
      async dispose() {
        statusListeners.clear();
        errorListeners.clear();
        eventListeners.clear();
      },
    };
    connections.push(conn);
    return conn;
  }

  const handleFor = () => ({
    connect: () => makeConn(),
  });

  return {
    client: {
      get: handleFor,
      getOrCreate: handleFor,
      getForId: handleFor,
    },
    connections,
    getDriverOpenCount: () => driverOpenCount,
    resetDriverOpenCount: () => {
      driverOpenCount = 0;
    },
    getActionDispatchCount: () => actionDispatchCount,
  };
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const mainDriver = createFakeDriver("connected");
const rivet = createRivetKitWithClient(mainDriver.client as never);
const rivetWithDefaults = createRivetKitWithClient(mainDriver.client as never, {
  actionDefaults: { timeout: 30_000, guardConnection: false },
});
const rivetNoTimeout = createRivetKitWithClient(mainDriver.client as never, {
  actionDefaults: { guardConnection: false },
});
const rivetWithCallbacks = createRivetKitWithClient(mainDriver.client as never, {
  actionDefaults: {
    guardConnection: false,
    onActionStart: () => {},
    onActionSuccess: () => {},
    onActionSettled: () => {},
  },
});

const plainActor = rivet.createReactiveActor({
  name: "chat" as never,
  key: ["bench-plain"],
});
const interceptedActor = rivetWithDefaults.createReactiveActor({
  name: "chat" as never,
  key: ["bench-intercepted"],
});
const noTimeoutActor = rivetNoTimeout.createReactiveActor({
  name: "chat" as never,
  key: ["bench-no-timeout"],
});
const callbackActor = rivetWithCallbacks.createReactiveActor({
  name: "chat" as never,
  key: ["bench-callbacks"],
});

const fanOutActors = Array.from({ length: 32 }, (_, i) =>
  rivet.createReactiveActor({
    name: "chat" as never,
    key: [`bench-fan-${i}`],
  }),
);

// Dedicated single-listener Svelte push fixture (flapGuardThreshold: 0 + parkedResetStabilityMs: 0
// so rapid status cycling stays attached and delivers 100% of pushes).
const pushDriver = createFakeDriver("connected");
const pushRivet = createRivetKitWithClient(pushDriver.client as never, {
  flapGuardThreshold: 0,
  parkedResetStabilityMs: 0,
});
const pushActor = pushRivet.createReactiveActor({
  name: "chat" as never,
  key: ["bench-push"],
});

// Dedicated paired framework-base fixtures: single-listener fast path vs multi-listener Set path.
const singleFwDriver = createFakeDriver("connected");
const singleFw = createFrameworkRivetKit(singleFwDriver.client as never, {
  flapGuardThreshold: 0,
  parkedResetStabilityMs: 0,
});
const singleFwActor = singleFw.getOrCreateActor({
  name: "chat" as never,
  key: ["bench-fw-single"],
});

const multiFwDriver = createFakeDriver("connected");
const multiFw = createFrameworkRivetKit(multiFwDriver.client as never, {
  flapGuardThreshold: 0,
  parkedResetStabilityMs: 0,
});
const multiFwActor = multiFw.getOrCreateActor({
  name: "chat" as never,
  key: ["bench-fw-multi"],
});

// Dedicated paired Svelte 5 `$derived` `isConnected` vs un-memoized baseline fixtures.
const derivedDriver = createFakeDriver("connecting");
const derivedRivet = createRivetKitWithClient(derivedDriver.client as never, {
  flapGuardThreshold: 0,
  parkedResetStabilityMs: 0,
});
const memoizedActor = derivedRivet.createReactiveActor({
  name: "chat" as never,
  key: ["bench-derived-memo"],
});
const unmemoizedActor = derivedRivet.createReactiveActor({
  name: "chat" as never,
  key: ["bench-derived-raw"],
});

// Dedicated cold-mount and warm-reuse fixtures.
const coldDriver = createFakeDriver("connected");
const coldRivet = createRivetKitWithClient(coldDriver.client as never);
let coldMeasuredIterations = 0;
let coldSeq = 0;

const warmDriver = createFakeDriver("connected");
const warmRivet = createRivetKitWithClient(warmDriver.client as never);
const warmHolder = warmRivet.createReactiveActor({
  name: "chat" as never,
  key: ["bench-warm-shared"],
});

const inspector = createConnectionInspector();
const inspectorKey = ["org-1", "workspace-1"];

let baseConnection!: BenchConn;
let interceptedConn!: BenchConn;
let noTimeoutConn!: BenchConn;
let pushConn!: BenchConn;
let singleFwConn!: BenchConn;
let multiFwConn!: BenchConn;
let memoizedConn!: BenchConn;
let unmemoizedConn!: BenchConn;
let singleFwLease!: ReturnType<typeof singleFwActor.mount>;
let multiFwLease!: ReturnType<typeof multiFwActor.mount>;

beforeAll(() => {
  // Sanity gate: confirm browser runtime conditions (never SSR inert facade).
  expect(BROWSER).toBe(true);

  plainActor.mount();
  interceptedActor.mount();
  noTimeoutActor.mount();
  callbackActor.mount();
  for (const actor of fanOutActors) actor.mount();
  pushActor.mount();
  singleFwLease = singleFwActor.mount();
  multiFwLease = multiFwActor.mount();
  memoizedActor.mount();
  unmemoizedActor.mount();
  warmHolder.mount();

  baseConnection = mainDriver.connections[0]!;
  interceptedConn = mainDriver.connections[1]!;
  noTimeoutConn = mainDriver.connections[2]!;
  pushConn = pushDriver.connections[0]!;
  singleFwConn = singleFwDriver.connections[0]!;
  multiFwConn = multiFwDriver.connections[0]!;
  memoizedConn = derivedDriver.connections[0]!;
  unmemoizedConn = derivedDriver.connections[1]!;

  expect(plainActor.isConnected).toBe(true);
  expect(interceptedActor.isConnected).toBe(true);
  expect(noTimeoutActor.isConnected).toBe(true);
  expect(pushActor.isConnected).toBe(true);
  expect(memoizedActor.isConnected).toBe(false);
  expect(unmemoizedActor.isConnected).toBe(false);
  expect(warmDriver.getDriverOpenCount()).toBe(1);

  inspector.report({
    ownerId: "rk_bench:o1",
    name: "workspaceV2",
    key: inspectorKey,
    hash: "rk_bench:e1",
    connStatus: "connected",
    hasConnection: true,
  });
});

afterAll(async () => {
  expect(sink).toBeDefined();
  // Confirm interceptor benchmarks dispatched through real `.action(...)`.
  expect(mainDriver.getActionDispatchCount()).toBeGreaterThan(0);
  // Confirm cold-mount opened 1 socket per measured cold mount.
  expect(coldMeasuredIterations).toBeGreaterThan(0);
  expect(coldDriver.getDriverOpenCount()).toBe(coldMeasuredIterations);
  // Confirm warm-reuse opened exactly 1 shared socket total.
  expect(warmDriver.getDriverOpenCount()).toBe(1);

  singleFwLease.unmount();
  multiFwLease.unmount();
  await Promise.all([
    rivet.dispose(),
    rivetWithDefaults.dispose(),
    rivetNoTimeout.dispose(),
    rivetWithCallbacks.dispose(),
    pushRivet.dispose(),
    derivedRivet.dispose(),
    coldRivet.dispose(),
    warmRivet.dispose(),
    ...singleFw.dispose(),
    ...multiFw.dispose(),
  ]);
});

// ---------------------------------------------------------------------------
// 1. Proxy property reads (batched)
// ---------------------------------------------------------------------------

describe("proxy.get — known property (state getter, batch ×64)", () => {
  test("plainActor.connStatus (×64)", async ({ bench }) => {
    await bench("plainActor.connStatus (×64)", () => {
      let acc = 0;
      for (let i = 0; i < SYNC_BATCH; i++) {
        acc += plainActor.connStatus.length;
      }
      sink = acc;
    }).run(RUN_OPTS);
  });

  test("plainActor.isConnected (×64)", async ({ bench }) => {
    await bench("plainActor.isConnected (×64)", () => {
      let acc = 0;
      for (let i = 0; i < SYNC_BATCH; i++) {
        if (plainActor.isConnected) acc += 1;
      }
      sink = acc;
    }).run(RUN_OPTS);
  });

  test("interceptedActor.isMutating (×64)", async ({ bench }) => {
    await bench("interceptedActor.isMutating (×64)", () => {
      let acc = 0;
      for (let i = 0; i < SYNC_BATCH; i++) {
        if (interceptedActor.isMutating) acc += 1;
      }
      sink = acc;
    }).run(RUN_OPTS);
  });
});

describe("proxy.get — forwarded method lookup & fan-out", () => {
  test("plainActor.ping cached lookup (×64)", async ({ bench }) => {
    await bench("plainActor.ping cached lookup (×64)", () => {
      let fn: unknown;
      for (let i = 0; i < SYNC_BATCH; i++) {
        fn = plainActor.ping;
      }
      sink = fn;
    }).run(RUN_OPTS);
  });

  test("interceptedActor.ping cached lookup (×64)", async ({ bench }) => {
    await bench("interceptedActor.ping cached lookup (×64)", () => {
      let fn: unknown;
      for (let i = 0; i < SYNC_BATCH; i++) {
        fn = interceptedActor.ping;
      }
      sink = fn;
    }).run(RUN_OPTS);
  });

  test("read connStatus across 32 actors", async ({ bench }) => {
    await bench("read connStatus across 32 actors", () => {
      let acc = 0;
      for (let i = 0; i < fanOutActors.length; i++) {
        acc += fanOutActors[i]!.connStatus.length;
      }
      sink = acc;
    }).run(RUN_OPTS);
  });

  test("read ping across 32 actors", async ({ bench }) => {
    await bench("read ping across 32 actors", () => {
      let fn: unknown;
      for (let i = 0; i < fanOutActors.length; i++) {
        fn = fanOutActors[i]!.ping;
      }
      sink = fn;
    }).run(RUN_OPTS);
  });
});

// ---------------------------------------------------------------------------
// 2. Real framework-base mount: cold vs warm reuse
// ---------------------------------------------------------------------------

describe("createReactiveActor — real bridge cold mount vs warm reuse", () => {
  let constructSeq = 0;

  test("construct handle only (×32)", async ({ bench }) => {
    await bench("construct handle only (×32)", () => {
      let last: unknown;
      for (let i = 0; i < 32; i++) {
        last = rivet.createReactiveActor({
          name: "chat" as never,
          key: [`construct-only-${++constructSeq}`],
        });
      }
      sink = last;
    }).run(RUN_OPTS);
  });

  test("cold construct + mount + dispose (real bridge, batch ×16, eviction outside sample)", async ({
    bench,
  }) => {
    coldDriver.resetDriverOpenCount();
    coldMeasuredIterations = 0;
    await bench(
      "cold construct + mount + dispose (real bridge, batch ×16)",
      {
        // Drain setTimeout(0) grace evictions OUTSIDE the timed sample so we
        // measure pure synchronous construct+mount+dispose without timer floor.
        afterEach: async () => {
          await new Promise((r) => setTimeout(r, 0));
        },
      },
      () => {
        for (let i = 0; i < COLD_MOUNT_BATCH; i++) {
          const actor = coldRivet.createReactiveActor({
            name: "chat" as never,
            key: [`cold-${++coldSeq}`],
          });
          const unmount = actor.mount();
          unmount();
          actor.dispose();
          coldMeasuredIterations += 1;
        }
        sink = coldMeasuredIterations;
      },
    ).run(RUN_OPTS);
    // Flush any final grace timers after the run.
    await new Promise((r) => setTimeout(r, 0));
    expect(coldMeasuredIterations).toBeGreaterThanOrEqual(COLD_MOUNT_BATCH);
    expect(coldDriver.getDriverOpenCount()).toBe(coldMeasuredIterations);
  });

  test("warm mount + unmount on shared socket (real bridge, batch ×32)", async ({
    bench,
  }) => {
    await bench(
      "warm mount + unmount on shared socket (real bridge, batch ×32)",
      () => {
        let last: unknown;
        for (let i = 0; i < WARM_MOUNT_BATCH; i++) {
          const actor = warmRivet.createReactiveActor({
            name: "chat" as never,
            key: ["bench-warm-shared"],
          });
          const unmount = actor.mount();
          unmount();
          actor.dispose();
          last = actor;
        }
        sink = last;
      },
    ).run(RUN_OPTS);
    expect(warmDriver.getDriverOpenCount()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Paired: commitState single-listener fast path vs multi-listener Set path
// ---------------------------------------------------------------------------

describe("paired: commitState single-listener fast path vs multi-listener path", () => {
  const cycle: Status[] = [
    "connected",
    "disconnected",
    "connecting",
    "connected",
  ];

  test("paired comparison: commitState single-listener vs multi-listener (×32) with exact delivery proof", async ({
    bench,
  }) => {
    let singleDelivered = 0;
    let singleInvocations = 0;
    let singleIdx = 0;
    const unsubSingle = singleFwActor.state.subscribe(({ currentVal }) => {
      singleDelivered += 1;
      sink = currentVal.connStatus;
    });

    let multiDeliveredA = 0;
    let multiDeliveredB = 0;
    let multiInvocations = 0;
    let multiIdx = 0;
    const unsubMultiA = multiFwActor.state.subscribe(({ currentVal }) => {
      multiDeliveredA += 1;
      sink = currentVal.connStatus;
    });
    const unsubMultiB = multiFwActor.state.subscribe(({ currentVal }) => {
      multiDeliveredB += 1;
      sink = currentVal.connStatus;
    });

    try {
      await bench.compare(
        bench("commitState single-listener fast path (1 listener, ×32)", () => {
          singleInvocations += 1;
          for (let i = 0; i < PUSH_BATCH; i++) {
            singleFwConn.setStatus(cycle[singleIdx++ & 3]!);
          }
        }),
        bench("commitState multi-listener Set path (2 listeners, ×32)", () => {
          multiInvocations += 1;
          for (let i = 0; i < PUSH_BATCH; i++) {
            multiFwConn.setStatus(cycle[multiIdx++ & 3]!);
          }
        }),
        RUN_OPTS,
      );

      // Exact callback delivery proofs — silent flap-park or detach CANNOT pass!
      expect(singleInvocations).toBeGreaterThan(0);
      expect(singleDelivered).toBe(singleInvocations * PUSH_BATCH);
      expect(singleFwConn.statusListenerCount).toBe(1);
      expect(singleFwDriver.getDriverOpenCount()).toBe(1);

      expect(multiInvocations).toBeGreaterThan(0);
      expect(multiDeliveredA).toBe(multiInvocations * PUSH_BATCH);
      expect(multiDeliveredB).toBe(multiInvocations * PUSH_BATCH);
      expect(multiFwConn.statusListenerCount).toBe(1);
      expect(multiFwDriver.getDriverOpenCount()).toBe(1);
    } finally {
      unsubSingle();
      unsubMultiA();
      unsubMultiB();
    }
  });

  test("paired equal-workload comparison: 1-listener single-slot vs 1-listener Set-iteration dispatch (×1024, identical 1 callback/tick)", async ({
    bench,
  }) => {
    type StateSnap = {
      connStatus: Status;
      isConnected: boolean;
      error: Error | null;
      attemptError: Error | null;
    };
    type Listener = (payload: { currentVal: StateSnap }) => void;

    interface DispatchEntry {
      state: StateSnap;
      listeners: Set<Listener>;
      singleListener: Listener | null;
      commitDepth: number;
      commitVersion: number;
    }

    const makeEntry = (listener: Listener): DispatchEntry => ({
      state: {
        connStatus: "connected",
        isConnected: true,
        error: null,
        attemptError: null,
      },
      listeners: new Set([listener]),
      singleListener: listener,
      commitDepth: 0,
      commitVersion: 0,
    });

    const commitSingleSlot = (entry: DispatchEntry, connStatus: Status): void => {
      const next: StateSnap = {
        ...entry.state,
        connStatus,
        isConnected: connStatus === "connected",
      };
      entry.state = next;
      entry.commitVersion += 1;
      if (entry.commitDepth > 0) return;
      entry.commitDepth += 1;
      try {
        let deliveredVersion = -1;
        while (deliveredVersion !== entry.commitVersion) {
          deliveredVersion = entry.commitVersion;
          if (entry.listeners.size === 0) break;
          const snapshot = entry.state;
          const only = entry.singleListener;
          if (only !== null) {
            only({ currentVal: snapshot });
          }
        }
      } finally {
        entry.commitDepth -= 1;
      }
    };

    const commitSetSpread = (entry: DispatchEntry, connStatus: Status): void => {
      const next: StateSnap = {
        ...entry.state,
        connStatus,
        isConnected: connStatus === "connected",
      };
      entry.state = next;
      entry.commitVersion += 1;
      if (entry.commitDepth > 0) return;
      entry.commitDepth += 1;
      try {
        let deliveredVersion = -1;
        while (deliveredVersion !== entry.commitVersion) {
          deliveredVersion = entry.commitVersion;
          if (entry.listeners.size === 0) break;
          const snapshot = entry.state;
          for (const listener of [...entry.listeners]) {
            if (!entry.listeners.has(listener)) continue;
            listener({ currentVal: snapshot });
            if (entry.commitVersion !== deliveredVersion) break;
          }
        }
      } finally {
        entry.commitDepth -= 1;
      }
    };

    let slotDelivered = 0;
    let slotInvocations = 0;
    let slotIdx = 0;
    const slotEntry = makeEntry(({ currentVal }) => {
      slotDelivered += 1;
      sink = currentVal.connStatus;
    });

    let setDelivered = 0;
    let setInvocations = 0;
    let setIdx = 0;
    const setEntry = makeEntry(({ currentVal }) => {
      setDelivered += 1;
      sink = currentVal.connStatus;
    });

    await bench.compare(
      bench("commitState 1-listener single-slot dispatch (equal workload, ×1024)", () => {
        slotInvocations += 1;
        for (let i = 0; i < EQUAL_WORKLOAD_BATCH; i++) {
          commitSingleSlot(slotEntry, cycle[slotIdx++ & 3]!);
        }
      }),
      bench("commitState 1-listener Set-spread dispatch (equal workload, ×1024)", () => {
        setInvocations += 1;
        for (let i = 0; i < EQUAL_WORKLOAD_BATCH; i++) {
          commitSetSpread(setEntry, cycle[setIdx++ & 3]!);
        }
      }),
      PAIRED_RUN_OPTS,
    );

    expect(slotInvocations).toBeGreaterThan(0);
    expect(slotDelivered).toBe(slotInvocations * EQUAL_WORKLOAD_BATCH);
    expect(setInvocations).toBeGreaterThan(0);
    expect(setDelivered).toBe(setInvocations * EQUAL_WORKLOAD_BATCH);
  });

  test("real Svelte bridge commitState + applyState single-listener fast path (×32, verified delivery)", async ({
    bench,
  }) => {
    const deliveriesBefore = pushConn.statusDeliveries;
    let pushInvocations = 0;
    let pushIdx = 0;

    await bench(
      "real Svelte bridge commitState + applyState single-listener fast path (×32)",
      () => {
        pushInvocations += 1;
        for (let i = 0; i < PUSH_BATCH; i++) {
          pushConn.setStatus(cycle[pushIdx++ & 3]!);
        }
        sink = pushActor.connStatus;
      },
    ).run(RUN_OPTS);

    const delivered = pushConn.statusDeliveries - deliveriesBefore;
    expect(pushInvocations).toBeGreaterThan(0);
    expect(delivered).toBe(pushInvocations * PUSH_BATCH);
    expect(pushConn.statusListenerCount).toBe(1);
    expect(pushDriver.getDriverOpenCount()).toBe(1);
    expect(pushActor.connStatus).toBe(cycle[(pushIdx - 1) & 3]);
  });
});

// ---------------------------------------------------------------------------
// 4. Paired: isConnected $derived memoization vs un-memoized baseline
// ---------------------------------------------------------------------------

describe("paired: isConnected $derived memoization vs un-memoized baseline", () => {
  const nonConnectedCycle: [Status, Status] = ["disconnected", "connecting"];
  const DOWNSTREAM_EFFECTS = 8;

  test("paired comparison: $derived isConnected vs un-memoized connStatus === 'connected' (8 downstream effects, ×128 non-connected churn)", async ({
    bench,
  }) => {
    const memoProbe = createEffectProbe(
      () => memoizedActor.isConnected,
      DOWNSTREAM_EFFECTS,
    );
    const rawProbe = createEffectProbe(
      () => unmemoizedActor.connStatus === "connected",
      DOWNSTREAM_EFFECTS,
    );

    expect(memoProbe.runs).toBe(DOWNSTREAM_EFFECTS);
    expect(rawProbe.runs).toBe(DOWNSTREAM_EFFECTS);

    const memoDeliveriesBefore = memoizedConn.statusDeliveries;
    const rawDeliveriesBefore = unmemoizedConn.statusDeliveries;
    let memoInvocations = 0;
    let rawInvocations = 0;
    let memoIdx = 0;
    let rawIdx = 0;

    try {
      await bench.compare(
        bench(
          "$derived isConnected under non-connected churn (8 effects, ×128)",
          () => {
            memoInvocations += 1;
            for (let i = 0; i < NON_CONNECTED_BATCH; i++) {
              memoizedConn.setStatus(nonConnectedCycle[memoIdx++ & 1]!);
              memoProbe.flush();
            }
            sink = memoProbe.lastValue;
          },
        ),
        bench(
          "un-memoized connStatus === 'connected' baseline (8 effects, ×128)",
          () => {
            rawInvocations += 1;
            for (let i = 0; i < NON_CONNECTED_BATCH; i++) {
              unmemoizedConn.setStatus(nonConnectedCycle[rawIdx++ & 1]!);
              rawProbe.flush();
            }
            sink = rawProbe.lastValue;
          },
        ),
        PAIRED_RUN_OPTS,
      );

      // Verify every status push was delivered AND prove 0 spurious re-runs for $derived!
      expect(memoInvocations).toBeGreaterThan(0);
      expect(memoizedConn.statusDeliveries - memoDeliveriesBefore).toBe(
        memoInvocations * NON_CONNECTED_BATCH,
      );
      expect(memoProbe.runs).toBe(DOWNSTREAM_EFFECTS);

      expect(rawInvocations).toBeGreaterThan(0);
      expect(unmemoizedConn.statusDeliveries - rawDeliveriesBefore).toBe(
        rawInvocations * NON_CONNECTED_BATCH,
      );
      expect(rawProbe.runs).toBe(
        DOWNSTREAM_EFFECTS +
          rawInvocations * NON_CONNECTED_BATCH * DOWNSTREAM_EFFECTS,
      );
    } finally {
      memoProbe.dispose();
      rawProbe.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. ConnectionInspector & extract() hot paths
// ---------------------------------------------------------------------------

describe("connectionInspector & extract() hot paths", () => {
  test("connectionInspector.report no-op fast path (×64)", async ({
    bench,
  }) => {
    await bench("connectionInspector.report no-op fast path (×64)", () => {
      for (let i = 0; i < SYNC_BATCH; i++) {
        inspector.report({
          ownerId: "rk_bench:o1",
          name: "workspaceV2",
          key: inspectorKey,
          hash: "rk_bench:e1",
          connStatus: "connected",
          hasConnection: true,
        });
      }
      sink = inspector.revision;
    }).run(RUN_OPTS);
  });

  const direct = { name: "chat", key: ["k"] };
  const getter = () => direct;
  const runExtract = extract;

  test("extract(static) (×512)", async ({ bench }) => {
    await bench("extract(static) (×512)", () => {
      let out: unknown;
      for (let i = 0; i < EXTRACT_BATCH; i++) {
        out = runExtract(direct);
      }
      sink = out;
    }).run(RUN_OPTS);
  });

  test("extract(getter) (×512)", async ({ bench }) => {
    await bench("extract(getter) (×512)", () => {
      let out: unknown;
      for (let i = 0; i < EXTRACT_BATCH; i++) {
        out = runExtract(getter);
      }
      sink = out;
    }).run(RUN_OPTS);
  });
});

// ---------------------------------------------------------------------------
// 6. Paired: untimed shared-lifecycle-signal action vs timed action + floor
// ---------------------------------------------------------------------------

describe("paired: untimed shared-signal action vs timed action & middleware floor", () => {
  test("paired comparison: untimed action (shared lifecycle signal, 0 allocs) vs timed action (per-call AbortController)", async ({
    bench,
  }) => {
    noTimeoutConn.resetActionSignalStats();
    interceptedConn.resetActionSignalStats();

    await bench.compare(
      bench("untimed action (shared lifecycle signal, 0 per-call AbortController)", async () => {
        sink = await noTimeoutActor.ping();
      }),
      bench("timed action (30s timeout, per-call AbortController)", async () => {
        sink = await interceptedActor.ping();
      }),
      PAIRED_RUN_OPTS,
    );

    // Proof: untimed calls ALWAYS passed the shared lifecycle AbortSignal with 0 per-call allocations!
    const untimedStats = noTimeoutConn.actionSignalStats;
    expect(untimedStats.calls).toBeGreaterThan(0);
    expect(untimedStats.firstSignal).toBeInstanceOf(AbortSignal);
    expect(untimedStats.signalChanges).toBe(0);

    // Proof: timed calls allocated a distinct per-call AbortController on every call!
    const timedStats = interceptedConn.actionSignalStats;
    expect(timedStats.calls).toBeGreaterThan(0);
    expect(timedStats.firstSignal).toBeInstanceOf(AbortSignal);
    expect(timedStats.signalChanges).toBe(timedStats.calls - 1);
  });

  test("await baseConnection.ping() (no proxy)", async ({ bench }) => {
    await bench("await baseConnection.ping() (no proxy)", async () => {
      sink = await baseConnection.ping();
    }).run(RUN_OPTS);
  });

  test("await plainActor.ping() (proxy, no interceptor, shared lifecycle signal)", async ({
    bench,
  }) => {
    baseConnection.resetActionSignalStats();
    await bench("await plainActor.ping() (proxy, no interceptor, shared lifecycle signal)", async () => {
      sink = await plainActor.ping();
    }).run(RUN_OPTS);
    const plainStats = baseConnection.actionSignalStats;
    expect(plainStats.calls).toBeGreaterThan(0);
    expect(plainStats.firstSignal).toBeInstanceOf(AbortSignal);
    expect(plainStats.signalChanges).toBe(0);
  });

  test("await callbackActor.ping() (interceptor + callbacks, real .action())", async ({
    bench,
  }) => {
    const before = mainDriver.getActionDispatchCount();
    await bench(
      "await callbackActor.ping() (interceptor + callbacks, real .action())",
      async () => {
        sink = await callbackActor.ping();
      },
    ).run(RUN_OPTS);
    expect(mainDriver.getActionDispatchCount()).toBeGreaterThan(before);
  });

  test("Promise.all(8 × interceptedActor.ping())", async ({ bench }) => {
    await bench("Promise.all(8 × interceptedActor.ping())", async () => {
      sink = await Promise.all([
        interceptedActor.ping(),
        interceptedActor.ping(),
        interceptedActor.ping(),
        interceptedActor.ping(),
        interceptedActor.ping(),
        interceptedActor.ping(),
        interceptedActor.ping(),
        interceptedActor.ping(),
      ]);
    }).run(RUN_OPTS);
  });

  test("whenConnected (already-connected fast path)", async ({ bench }) => {
    await bench("whenConnected (already-connected fast path)", async () => {
      sink = await plainActor.whenConnected();
    }).run(RUN_OPTS);
  });
});
