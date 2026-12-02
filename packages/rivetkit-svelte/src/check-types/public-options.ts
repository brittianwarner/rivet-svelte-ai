import type {
  AccessDeniedPolicy,
  ActionDefaults,
  ActorErrorLike,
  ActorState,
  AnyActorRegistry,
  ParkReason,
  ParsedActorError,
  ReactiveActorHandle,
  RetryMode,
  RivetContext,
  RivetKit,
  SvelteRivetKitOptions,
} from "../lib/index.js";
import {
  createRivetKitWithClient,
  isActorDestroyedError,
  isAuthForbiddenError,
  isAuthTokenError,
  parseActorError,
  withActorParams,
} from "../lib/index.js";
import { actor, event, setup } from "rivetkit";
import type { Client } from "rivetkit/client";

type IsAny<T> = 0 extends 1 & T ? true : false;
type ExpectFalse<T extends false> = T;

const accessPolicy: AccessDeniedPolicy = "backoff";
const clientOptions = {
  actionDefaults: { timeout: 5_000, timeoutByAction: { getSnapshot: 1_000 } },
  connectionInspector: true,
  onAccessDenied: accessPolicy,
  parkedResetStabilityMs: 15_000,
  flapGuardThreshold: 3,
  onConnectionError: (_error: Error) => {},
} satisfies SvelteRivetKitOptions<AnyActorRegistry>;

export function configureContext(
  ctx: RivetContext<AnyActorRegistry>,
  client: Client<AnyActorRegistry>,
): void {
  ctx.setup("http://localhost:3000", clientOptions);
  ctx.setupWithClient(client, clientOptions);
}

export function configureActor(rivet: RivetKit<AnyActorRegistry>): void {
  const keyed = rivet.createReactiveActor({
    name: "chat" as never,
    key: ["room-1"],
    actionDefaults: { guardConnection: true },
    onConnectionError: (_error: Error) => {},
  });
  const byId = rivet.createReactiveActor({
    name: "chat" as never,
    actorId: "actor-123",
  });
  const _retryMode: RetryMode = keyed.retryMode;
  const _parkReason: ParkReason | null = keyed.parkReason;
  const _attemptError: Error | null = keyed.attemptError;
  const _retryAfterUntilMs: number | null = keyed.retryAfterUntilMs;
  void [_retryMode, _parkReason, _attemptError, _retryAfterUntilMs, byId];
  rivet.wakeParked();
  void rivet.dispose({ timeoutMs: 2_000 });
}

const client = {} as Client<AnyActorRegistry>;
const directRivet = createRivetKitWithClient(client, clientOptions);
type DirectFactoryResultIsNotAny = ExpectFalse<IsAny<typeof directRivet>>;

// A direct factory call must expose the declared RivetKit surface, not `any`.
void directRivet.connectionInspector;
// @ts-expect-error Unknown properties must not pass through an `any` result.
void directRivet.notPartOfRivetKit;

const getActorOptions = withActorParams<AnyActorRegistry, never>(
  {
    name: "chat" as never,
    key: ["room-1"],
    actionDefaults: { timeout: 1_000, throwOnError: true },
  },
  { authToken: "token-1" },
);

const preservedActionDefaults: ActionDefaults | undefined =
  getActorOptions().actionDefaults;

const serializedActorError: ActorErrorLike = {
  __type: "RivetError",
  group: "user",
  code: "forbidden",
  message: "Not allowed",
};

const parsedError: ParsedActorError | null = parseActorError(serializedActorError);
const _predicates: boolean[] = [
  isAuthForbiddenError(serializedActorError),
  isActorDestroyedError(serializedActorError),
  isAuthTokenError(serializedActorError),
];

// These calls are compile-time contracts, never executed by the application.
const typedCounter = actor({
  state: { count: 0 },
  events: { changed: event<number>() },
  actions: { increment: (c, by: number) => (c.state.count += by) },
});
const typedRegistry = setup({ use: { counter: typedCounter } });
function checkActorTypes(
  handle: ReactiveActorHandle<typeof typedRegistry, "counter">,
  state: ActorState<typeof typedRegistry, "counter">,
) {
  const result: Promise<number | undefined> = handle.increment(1);
  const stateResult: Promise<number | undefined> = state.increment(1);
  // @ts-expect-error Incorrect action argument.
  handle.increment("1");
  // @ts-expect-error Unknown action.
  handle.missingAction();
  // @ts-expect-error Incorrect result type.
  const wrong: Promise<string> = handle.increment(1);
  handle.onEvent("changed", (count) => {
    const value: number = count;
    void value;
  });
  // @ts-expect-error Unknown event.
  handle.onEvent("missing", () => {});
  // @ts-expect-error Incorrect event payload.
  handle.onEvent("changed", (count: string) => {});
  void result;
  void stateResult;
  void wrong;
}

void (0 as unknown as DirectFactoryResultIsNotAny);
void preservedActionDefaults;
void serializedActorError;
void parsedError;
void _predicates;
void checkActorTypes;
