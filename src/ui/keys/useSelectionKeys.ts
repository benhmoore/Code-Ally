/** Keyboard selection for the lists that are not yet pages. */
import { useKeys } from './KeyRouter.js';

export interface ListSelection {
  count: number;
  selectedIndex: number;
  navigate: (index: number) => void;
  activate: (index: number) => void;
  cancel: () => void;
  createNew?: () => void;
  retry?: () => void;
  /** Opt in for lists; surfaces with a scrolling body leave the page keys to it. */
  pageSize?: number;
}

export function useSelectionKeys(selection: ListSelection | undefined): void {
  useKeys('surface', action => {
    if (!selection) return false;
    const { count, navigate, pageSize } = selection;
    const index = Math.max(0, Math.min(count - 1, selection.selectedIndex));
    const move = (target: number) => {
      if (count > 0) navigate(Math.max(0, Math.min(count - 1, target)));
      return true;
    };
    switch (action) {
      case 'back': selection.cancel(); return true;
      case 'retry': selection.retry?.(); return true;
      case 'create': selection.createNew?.(); return true;
      case 'select': if (count > 0) selection.activate(index); return true;
      case 'up': return move(index - 1);
      case 'down': return move(index + 1);
      case 'pageUp': return pageSize ? move(index - pageSize) : false;
      case 'pageDown': return pageSize ? move(index + pageSize) : false;
      case 'first': return pageSize ? move(0) : false;
      case 'last': return pageSize ? move(count - 1) : false;
      default: return false;
    }
  }, selection !== undefined);
}
