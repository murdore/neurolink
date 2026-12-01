import { AsyncLocalStorage } from "node:async_hooks";
import type { TurnAttemptScope } from "../types/index.js";
import {
  clearTurnCommitted,
  currentCommitSequence,
  isTurnCommitted,
  markTurnCommitted,
  setTurnCommitOwnerSource,
  turnCommittedMark,
} from "./lifecycleCallbacks.js";

/**
 * The restart guard for generate() and stream() turns.
 *
 * A turn can be started again by many layers: the `modelChain` /
 * `providerFallback` walker, the direct-provider list, the ModelPool walk, the
 * MCP retries, context-overflow recovery, a provider's catalog fallback and
 * the stream fallbacks. Every one of them would run a tool a second time if
 * the failed attempt had already run it. So each attempt runs in a scope that
 * counts the tool executions starting inside it (in this scope and every
 * enclosing one), and an error leaving an attempt that ran a tool carries the
 * committed-turn mark. A layer may start the turn again only when
 * `canRestartTurn` says so.
 */
const attemptStore = new AsyncLocalStorage<TurnAttemptScope>();
setTurnCommitOwnerSource(() => attemptStore.getStore());

/** Results (a stream result, for instance) mapped to the attempt that made them. */
const resultScopes = new WeakMap<object, TurnAttemptScope>();

/**
 * Count one tool execution against the current attempt and every attempt it
 * runs inside. Outside any attempt (a direct `executeTool()` call) it does
 * nothing.
 */
export function noteToolExecutionStarted(): void {
  for (let scope = attemptStore.getStore(); scope; scope = scope.parent) {
    scope.toolsStarted++;
  }
}

/** A new attempt scope nested in the current one. */
export function startTurnAttempt(): TurnAttemptScope {
  return {
    toolsStarted: 0,
    parent: attemptStore.getStore(),
    commitFloor: currentCommitSequence(),
  };
}

/**
 * Run one attempt of a turn. An error leaving it after a tool started is
 * marked committed (a thrown primitive is wrapped so it can carry the mark),
 * so no layer above restarts the turn. A result that is an object is bound to
 * the scope, so a layer that reads the result later (a stream consumed after
 * the call returned) can still ask whether a tool ran.
 */
export async function runTurnAttempt<T>(
  fn: () => Promise<T>,
  scope: TurnAttemptScope = startTurnAttempt(),
): Promise<T> {
  try {
    const result = await attemptStore.run(scope, fn);
    if (result !== null && typeof result === "object") {
      resultScopes.set(result, scope);
    }
    return result;
  } catch (error) {
    if (scope.toolsStarted > 0) {
      throw markTurnCommitted(error);
    }
    // No tool started in this attempt, so a mark the error carries stays
    // only when a layer inside this attempt set it. One set by another turn
    // (a reused error object, earlier or concurrent) is cleared.
    const mark = turnCommittedMark(error);
    if (mark !== undefined && !markedInside(mark, scope)) {
      clearTurnCommitted(error);
    }
    throw error;
  }
}

/**
 * Whether a mark was set inside `scope`: by the scope itself or an attempt
 * nested in it. A mark set outside every attempt is judged by when it was
 * set: inside only if after the scope began.
 */
function markedInside(
  mark: { sequence: number; owner: TurnAttemptScope | undefined },
  scope: TurnAttemptScope,
): boolean {
  if (mark.owner === undefined) {
    return mark.sequence > scope.commitFloor;
  }
  for (
    let owner: TurnAttemptScope | undefined = mark.owner;
    owner;
    owner = owner.parent
  ) {
    if (owner === scope) {
      return true;
    }
  }
  return false;
}

/** Whether a tool started inside the attempt that produced this result. */
export function turnAttemptRanTool(result: unknown): boolean {
  if (result === null || typeof result !== "object") {
    return false;
  }
  return (resultScopes.get(result)?.toolsStarted ?? 0) > 0;
}

/**
 * Whether a layer may start the turn again after this error: never once a
 * tool of the failed attempt ran. Optionally also consults the attempt's
 * result (for a stream that failed while it was being read).
 */
export function canRestartTurn(error: unknown, result?: unknown): boolean {
  return !isTurnCommitted(error) && !turnAttemptRanTool(result);
}
