/**
 * PointerContext - Mouse clicks for the live region.
 *
 * While tracking is on, the terminal reports clicks instead of handling them
 * itself. A click is resolved against the live region: the terminal is asked
 * where its cursor is (which pins the region's first row on screen), the
 * click is mapped into region coordinates, and the innermost registered
 * target under it is activated.
 *
 * Only live-region elements register as targets. The transcript owns paging.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { MouseSupport } from '../../types/index.js';
import type { DOMElement } from 'ink';
import { MOUSE_TRACKING_DISABLE, MOUSE_TRACKING_ENABLE } from '@utils/terminal.js';
import type { MouseEvent, TerminalInputStream } from '@utils/terminalInput.js';
import { logger } from '@services/Logger.js';
import { absoluteLayout, hitTest, layoutRoot, liveRegionTop, type LayoutNode } from '../utils/pointer.js';

/** `always` also brings the wheel to the transcript; `dialogs` reports only while one is open. */
export function shouldTrackPointer(mode: MouseSupport | undefined, interactive: boolean): boolean {
  return mode === 'always' || (mode === 'dialogs' && interactive);
}

type PressHandler = () => void;

interface PointerRegistry {
  register: (ref: React.RefObject<DOMElement | null>, onPress: PressHandler) => () => void;
}

const PointerRegistryContext = createContext<PointerRegistry | null>(null);

export interface PointerProviderProps {
  /** The filtered terminal input; without it clicks are never reported. */
  input?: TerminalInputStream;
  /** Whether the terminal should report clicks right now. */
  tracking: boolean;
  /** Raw writer for control sequences; defaults to process.stdout. */
  write?: (sequence: string) => void;
  /** Terminal height, used to tell a screen-filling live region apart. */
  terminalRows?: () => number;
  children: React.ReactNode;
}

const stdoutRows = (): number => process.stdout.rows || 24;
const writeToStdout = (sequence: string): void => {
  if (process.stdout.isTTY) {
    process.stdout.write(sequence);
  }
};

export const PointerProvider: React.FC<PointerProviderProps> = ({
  input,
  tracking,
  write = writeToStdout,
  terminalRows = stdoutRows,
  children,
}) => {
  const targets = useRef(new Map<React.RefObject<DOMElement | null>, PressHandler>());
  const resolving = useRef(false);
  // Read when an event arrives. A redraw between a press and its release must not
  // subscribe again, which would forget the press.
  const terminal = useRef({ write, terminalRows });
  terminal.current = { write, terminalRows };

  const register = useCallback((ref: React.RefObject<DOMElement | null>, onPress: PressHandler) => {
    targets.current.set(ref, onPress);
    return () => {
      targets.current.delete(ref);
    };
  }, []);

  // Tracking follows `tracking` exactly, and is always off on unmount.
  useEffect(() => {
    if (!input || !tracking) {
      return;
    }
    const enable = () => terminal.current.write(MOUSE_TRACKING_ENABLE);
    enable();
    // Resuming a stopped process resets the terminal's modes, this one included.
    process.on('SIGCONT', enable);
    return () => {
      process.off('SIGCONT', enable);
      terminal.current.write(MOUSE_TRACKING_DISABLE);
    };
  }, [input, tracking]);

  useEffect(() => {
    if (!input || !tracking) {
      return;
    }

    const resolveClick = async (event: MouseEvent): Promise<void> => {
      const mounted = [...targets.current].flatMap(([ref, onPress]) => (ref.current ? [{ node: ref.current as LayoutNode, value: onPress }] : []));
      const first = mounted[0];
      if (!first) {
        return;
      }
      const region = absoluteLayout(layoutRoot(first.node));
      if (!region) {
        return;
      }
      const { write, terminalRows } = terminal.current;
      const cursor = await input.requestCursorPosition(write);
      const top = liveRegionTop(cursor.row, region.height, terminalRows());
      const onPress = hitTest(mounted, event.row - top, event.column - 1);
      onPress?.();
    };

    // A click ends where it began. Anything else is a text selection.
    let pressed: MouseEvent | undefined;
    return input.onMouse((event) => {
      if (event.kind === 'press') pressed = event.button === 'left' ? event : undefined;
      if (event.kind === 'drag' && pressed && (event.row !== pressed.row || event.column !== pressed.column)) pressed = undefined;
      if (event.kind !== 'release' || !pressed) return;
      const click = pressed;
      pressed = undefined;
      if (event.row !== click.row || event.column !== click.column || resolving.current) {
        return;
      }
      resolving.current = true;
      resolveClick(click)
        .catch((error) => logger.debug('[POINTER] Click ignored:', error))
        .finally(() => {
          resolving.current = false;
        });
    });
  }, [input, tracking]);

  const registry = useMemo(() => ({ register }), [register]);

  return <PointerRegistryContext.Provider value={registry}>{children}</PointerRegistryContext.Provider>;
};

/**
 * Make the Box behind `ref` respond to a click. Passing no handler leaves the
 * element inert, so callers can register conditionally without branching.
 */
export function useClickable(ref: React.RefObject<DOMElement | null>, onPress?: PressHandler): void {
  const registry = useContext(PointerRegistryContext);
  // The latest handler is read at press time, so registration only tracks
  // whether there is one.
  const handler = useRef(onPress);
  handler.current = onPress;
  const enabled = onPress !== undefined;

  useEffect(() => {
    if (!registry || !enabled) {
      return;
    }
    return registry.register(ref, () => handler.current?.());
  }, [registry, ref, enabled]);
}
