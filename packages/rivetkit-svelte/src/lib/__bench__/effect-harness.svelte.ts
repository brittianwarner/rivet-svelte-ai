import { flushSync } from "svelte";

/**
 * Compiled Svelte 5 `$effect.root` harness for benchmark files (`.bench.ts`)
 * so paired `$derived` vs un-memoized effect benchmarks measure real Svelte 5
 * reactivity with exact effect execution counts across N downstream observers.
 */
export function createEffectProbe(
  read: () => unknown,
  subscribers = 1,
): {
  readonly runs: number;
  readonly lastValue: unknown;
  flush: () => void;
  dispose: () => void;
} {
  let runs = 0;
  let lastValue: unknown;
  const cleanup = $effect.root(() => {
    for (let i = 0; i < subscribers; i++) {
      $effect(() => {
        lastValue = read();
        runs += 1;
      });
    }
  });
  flushSync();

  return {
    get runs() {
      return runs;
    },
    get lastValue() {
      return lastValue;
    },
    flush: flushSync,
    dispose: cleanup,
  };
}
