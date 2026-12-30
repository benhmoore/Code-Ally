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
import { absoluteLayout, hitTest, layoutRoot, liveRegionTop, type LayoutNode, type PointerTarget } from '../utils/pointer.js';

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

    // Ink nodes move in place. Keep the boxes that were actually under the mouse
    // at button-down, and require the same registration to win after the cursor reply.
    const snapshot = () => {
      const boxes: PointerTarget<PressHandler>[] = [];
      let root: LayoutNode | undefined;
      for (const [ref, value] of targets.current) {
        if (!ref.current) continue;
        const box = absoluteLayout(ref.current);
        if (!box) continue;
        root ??= layoutRoot(ref.current);
        boxes.push({ box, value });
      }
      const region = root && absoluteLayout(root);
      return region && { boxes, region, rows: terminal.current.terminalRows() };
    };

    let active = true;
    let resolving = false;
    const resolveClick = async (event: MouseEvent, before: ReturnType<typeof snapshot>): Promise<void> => {
      if (!before) return;
      const cursor = await input.requestCursorPosition(terminal.current.write);
      if (!active) return;
      const after = snapshot();
      if (!after || before.rows !== after.rows || before.region.height !== after.region.height
        || before.region.width !== after.region.width) return;
      const top = liveRegionTop(cursor.row, before.region.height, before.rows);
      const row = event.row - top;
      const column = event.column - 1;
      const handler = hitTest(before.boxes, row, column);
      if (handler && handler === hitTest(after.boxes, row, column)) handler();
    };

    // A click ends where it began. Anything else is a text selection.
    let pressed: { event: MouseEvent; frame: ReturnType<typeof snapshot> } | undefined;
    const unsubscribe = input.onMouse((event) => {
      if (event.kind === 'press') pressed = event.button === 'left' ? { event, frame: snapshot() } : undefined;
      if (event.kind === 'drag' && pressed && (event.row !== pressed.event.row || event.column !== pressed.event.column)) pressed = undefined;
      if (event.kind !== 'release' || !pressed) return;
      const click = pressed;
      pressed = undefined;
      if (event.row !== click.event.row || event.column !== click.event.column || resolving) {
        return;
      }
      resolving = true;
      resolveClick(click.event, click.frame)
        .catch((error) => logger.debug('[POINTER] Click ignored:', error))
        .finally(() => {
          resolving = false;
        });
    });
    return () => {
      active = false;
      unsubscribe();
    };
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
