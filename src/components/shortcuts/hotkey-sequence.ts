import type { ShortcutDefinition } from "./types";
import { findSequenceMatch } from "./use-hotkeys-utils";

export type ShortcutRef = { current: ShortcutDefinition[] };

/**
 * Key buffer shared by every mounted useHotkeys, so a multi-key sequence such
 * as "g !" is matched against all registered shortcuts by whichever listener
 * sees the key first, and the other listeners skip that event.
 */
export interface SequenceState {
  buffer: string[];
  refs: Set<ShortcutRef>;
  recorded: WeakSet<object>;
  consumed: WeakSet<object>;
}

export function createSequenceState(): SequenceState {
  return { buffer: [], refs: new Set(), recorded: new WeakSet(), consumed: new WeakSet() };
}

/** Pushes the key once per event. Returns true when the key was newly buffered. */
export function recordKey(state: SequenceState, event: object, key: string): boolean {
  if (state.recorded.has(event)) return false;
  state.recorded.add(event);
  state.buffer.push(key);
  return true;
}

/** Single keys go through the calling hook's modifier checks. */
export function matchSequence(state: SequenceState): ShortcutDefinition | undefined {
  if (state.buffer.length < 2) return undefined;
  const candidates = [...state.refs].flatMap((ref) => ref.current);
  return findSequenceMatch(state.buffer, candidates);
}

export function consumeEvent(state: SequenceState, event: object): void {
  state.consumed.add(event);
  state.buffer = [];
}
