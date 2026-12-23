/** Keeps the place in a scrolled column while its text wraps differently, such as after a resize. */
import { measureElement, type DOMElement } from 'ink';

/** The block at the top of the view, and how far into it the view starts. */
export interface ScrollAnchor {
  block: DOMElement;
  row: number;
  /** Height of the block when it was scrolled to. */
  height: number;
}

const elements = (parent: DOMElement): DOMElement[] =>
  parent.childNodes.filter((child): child is DOMElement => 'childNodes' in child && child.yogaNode !== undefined);
const topOf = (node: DOMElement): number => node.yogaNode?.getComputedTop() ?? 0;

/** The row of a column at which a node inside it starts, or nothing if it is not inside. */
export function topIn(column: DOMElement, node: DOMElement): number | undefined {
  let top = 0;
  let at: DOMElement | undefined = node;
  for (; at && at !== column; at = at.parentNode) top += topOf(at);
  return at && top;
}

/** The innermost block a row belongs to. */
export function anchorAt(column: DOMElement, row: number): ScrollAnchor {
  const inside = elements(column).find(child => row >= topOf(child) && row < topOf(child) + measureElement(child).height);
  return inside ? anchorAt(inside, row - topOf(inside)) : { block: column, row, height: measureElement(column).height };
}

/** Where an anchor is now, or nothing if its block is gone. */
export function rowOf(column: DOMElement, { block, row, height }: ScrollAnchor): number | undefined {
  const top = topIn(column, block);
  return top === undefined ? undefined : top + Math.floor(row * measureElement(block).height / Math.max(1, height));
}
