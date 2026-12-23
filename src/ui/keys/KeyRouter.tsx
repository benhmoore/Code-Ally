/** The one listener for terminal input. It hands each key to a single owner. */
import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useInput, usePaste, type Key } from 'ink';
import {
  binds,
  MODAL_SCOPES,
  resolveAction,
  SCOPES,
  SCOPES_BEHIND_MODALS,
  type Action,
  type KeyPress,
  type Scope,
} from './keymap.js';
import type { Hint } from './KeyHints.js';

/** Return true when the press is handled. */
type KeyHandler<S extends Scope> = (action: Action<S> | undefined, press: KeyPress) => boolean;
type Observer = (press: KeyPress) => void;

interface Registration {
  scope: Scope;
  /** Asked from the highest. Guards run outside in, then handlers run inside out. */
  depth: number;
  handle: (press: KeyPress) => boolean;
}

interface WheelRegistration {
  scope: Scope;
  depth: number;
  /** Scroll by rows, down when positive. Return true when there was something to scroll. */
  scroll: (rows: number) => boolean;
}

const insideOut = (a: { depth: number }, b: { depth: number }): number => b.depth - a.depth;

class Router {
  private readonly registrations = new Set<Registration>();
  private readonly wheels = new Set<WheelRegistration>();
  private readonly observers = new Set<Observer>();
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  register(registration: Registration): () => void {
    this.registrations.add(registration);
    this.listeners.forEach(listener => listener());
    return () => {
      this.registrations.delete(registration);
      this.listeners.forEach(listener => listener());
    };
  }

  registerWheel(registration: WheelRegistration): () => void {
    this.wheels.add(registration);
    return () => this.wheels.delete(registration);
  }

  /** Scroll what covers the composer, as a key would. False when nothing does. */
  readonly scrollFront = (rows: number): boolean => {
    const front = this.modal();
    if (!front) return false;
    [...this.wheels].filter(({ scope }) => scope === front).sort(insideOut).some(({ scroll }) => scroll(rows));
    return true;
  };

  observe(observer: Observer): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  dispatch(press: KeyPress): void {
    this.observers.forEach(observer => observer(press));
    for (const scope of this.reachable()) if (this.send(scope, press)) return;
  }

  /** Offer a press to one scope only. */
  readonly send = (scope: Scope, press: KeyPress): boolean =>
    this.in(scope).some(registration => registration.handle(press));

  /** The scope a chord belongs to right now, whether or not its owner has a use for it. */
  owner(chord: string): Scope | undefined {
    return this.reachable().find(scope => binds(scope, chord) && this.in(scope).length > 0);
  }

  /** Whether a chord gets to an owner in a scope: nothing ahead has a meaning for it or covers the scope. */
  reaches(scope: Scope, chord: string): boolean {
    const reachable = this.reachable();
    const place = reachable.indexOf(scope);
    return place >= 0 && this.in(scope).length > 0 && !reachable.slice(0, place).some(ahead => binds(ahead, chord) && this.in(ahead).length > 0);
  }

  private in(scope: Scope): Registration[] {
    return [...this.registrations].filter(item => item.scope === scope).sort(insideOut);
  }

  private modal(): Scope | undefined {
    return SCOPES.find(scope => MODAL_SCOPES.has(scope) && this.in(scope).length > 0);
  }

  private reachable(): readonly Scope[] {
    const modal = this.modal();
    return modal ? [modal, ...SCOPES.filter(scope => SCOPES_BEHIND_MODALS.has(scope))] : SCOPES;
  }
}

const RouterContext = createContext<Router | null>(null);
/** Text fields belong to whatever they are shown in, which is the composer unless a KeyScope says otherwise. */
const ScopeContext = createContext<{ scope: Scope; depth: number; active: boolean }>({ scope: 'composer', depth: 0, active: true });

function useRouter(): Router {
  const router = useContext(RouterContext);
  if (!router) throw new Error('Keys are only available inside KeyRouter');
  return router;
}

const NO_KEY = {} as Key;
export const ESCAPE: KeyPress = { input: '', key: { escape: true } as Key };

/**
 * Control bytes that arrive together are separate keys, Enter and Tab included.
 * Next to text those two can be part of a paste, and stay as they came.
 */
const CONTROL_BURST = /^[\x01-\x07\t\x0b-\x1a]{2,}$/;
function presses(input: string, key: Key): KeyPress[] {
  if (!CONTROL_BURST.test(input)) return [{ input, key }];
  return Array.from(input, (byte): KeyPress => {
    if (byte === '\r') return { input: '', key: { ...key, return: true } };
    if (byte === '\t') return { input: '', key: { ...key, tab: true } };
    return { input: String.fromCharCode(byte.charCodeAt(0) + 96), key: { ...key, ctrl: true } };
  });
}

/**
 * Deal presses one at a time. Several can arrive in one read, before React
 * renders any of them, and each must meet the screen the one before it left:
 * Down then Enter opens the next row, not the row that was selected before.
 */
function usePressQueue(router: Router): (...arrived: KeyPress[]) => void {
  const [dealt, setDealt] = useState(0);
  const waiting = useRef<KeyPress[]>([]);
  const rendering = useRef(false);
  const deal = useCallback(() => {
    const press = waiting.current.shift();
    rendering.current = press !== undefined;
    if (!press) return;
    try {
      router.dispatch(press);
    } finally {
      setDealt(count => count + 1);
    }
  }, [router]);
  // Batched with what the press changed, so it runs once that is on screen.
  useEffect(deal, [deal, dealt]);
  return (...arrived) => {
    waiting.current.push(...arrived);
    if (!rendering.current) deal();
  };
}

export function KeyRouter({ children }: { children: React.ReactNode }) {
  const [router] = useState(() => new Router());
  const receive = usePressQueue(router);
  useInput((input, key) => {
    if (key.eventType !== 'release') receive(...presses(input, key));
  });
  usePaste(input => receive({ input, key: NO_KEY, pasted: true }));
  return <RouterContext.Provider value={router}>{children}</RouterContext.Provider>;
}

/**
 * Place the components inside in a scope, ahead of the component that renders
 * it. Omit `scope` to stay in the surrounding one.
 */
export function KeyScope({ scope, active = true, children }: { scope?: Scope; active?: boolean; children: React.ReactNode }) {
  const outer = useContext(ScopeContext);
  const inner = useMemo(
    () => ({ scope: scope ?? outer.scope, depth: outer.depth + 1, active: active && outer.active }),
    [scope, active, outer]
  );
  return <ScopeContext.Provider value={inner}>{children}</ScopeContext.Provider>;
}

function useRegistration<S extends Scope>(scope: S, handle: KeyHandler<S>, active: boolean, guard: boolean): void {
  const router = useRouter();
  const context = useContext(ScopeContext);
  // The latest handler is read at press time, so a registration outlives renders.
  const latest = useRef(handle);
  latest.current = handle;
  const enabled = active && context.active;
  const depth = guard ? Number.MAX_SAFE_INTEGER - context.depth : context.depth;
  useLayoutEffect(() => {
    if (!enabled) return undefined;
    return router.register({ scope, depth, handle: press => latest.current(resolveAction(scope, press), press) });
  }, [router, scope, depth, enabled]);
}

/** Own keys in a scope. Return true when handled; within a scope the innermost component is asked first. */
export function useKeys<S extends Scope>(scope: S, handle: KeyHandler<S>, active = true): void {
  useRegistration(scope, handle, active, false);
}

/** Like useKeys, but asked before the components inside. For a container that decides what may reach them. */
export function useKeyGuard<S extends Scope>(scope: S, handle: KeyHandler<S>, active = true): void {
  useRegistration(scope, handle, active, true);
}

/** See every press before it is routed, without being able to handle it. */
export function useKeyObserver(observer: Observer): void {
  const router = useRouter();
  const latest = useRef(observer);
  latest.current = observer;
  useLayoutEffect(() => router.observe(press => latest.current(press)), [router]);
}

/** Scroll with the wheel while the surrounding scope is in front. The innermost component is asked first. */
export function useWheel(scroll: WheelRegistration['scroll'], active = true): void {
  const router = useRouter();
  const { scope, depth, active: inFront } = useContext(ScopeContext);
  const latest = useRef(scroll);
  latest.current = scroll;
  const enabled = active && inFront;
  useLayoutEffect(
    () => enabled ? router.registerWheel({ scope, depth, scroll: rows => latest.current(rows) }) : undefined,
    [router, scope, depth, enabled],
  );
}

/** Turn the wheel over what covers the composer. */
export const useScrollFront = (): Router['scrollFront'] => useRouter().scrollFront;

/** The scope this component's keys belong to. */
export const useKeyScope = (): Scope => useContext(ScopeContext).scope;

/** Hand a press to one scope, past the usual order. */
export const useSendKey = (): Router['send'] => useRouter().send;

/** The scope a chord would go to now, for hints that must not promise what the key will not do. */
export function useKeyOwner(chord: string): Scope | undefined {
  const router = useRouter();
  const snapshot = () => router.owner(chord);
  return useSyncExternalStore(router.subscribe, snapshot, snapshot);
}

/** The hints whose keys get to the scope they promise. The caller shows only what that scope can do. */
export function useLiveHints(hints: readonly Hint[]): Hint[] {
  const router = useRouter();
  // A string, because a snapshot has to be equal while nothing changed.
  const snapshot = () => hints.map(hint => Number(router.reaches(hint.scope, hint.chord))).join('');
  const live = useSyncExternalStore(router.subscribe, snapshot, snapshot);
  return hints.filter((_, index) => live[index] === '1');
}
