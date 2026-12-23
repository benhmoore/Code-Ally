/** Inline Markdown as styled text. */
import { Marked, type Token, type Tokens } from 'marked';
import { hyperlink } from '@utils/terminal.js';
import type { Role, Theme } from '../../theme/theme.js';
import { paint } from '@utils/terminalStyle.js';
import { mathExtension, type MathToken } from './math.js';

/** Markdown as this app reads it, apart from marked's shared instance. */
export const markdown = new Marked(mathExtension);

/** Text with formatting. It names a role rather than a color, so parsed content can be cached whatever the theme. */
export interface Segment {
  text: string;
  role?: Role;
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  code?: boolean;
  /** Link target, written as an OSC 8 hyperlink when the renderer allows it. */
  href?: string;
}
type SegmentStyle = Omit<Segment, 'text'>;

export interface PaintOptions {
  theme: Theme;
  hyperlinks?: boolean;
}

export const parseInline = (source: string): Segment[] => segmentsOf(markdown.Lexer.lexInline(source, markdown.defaults));

/** Styled text ready for the terminal. */
export function paintSegments(segments: readonly Segment[], { theme, hyperlinks }: PaintOptions): string {
  return segments.map(({ text, role, bold, italic, strikethrough, underline, href }) =>
    paint(hyperlinks && href ? hyperlink(text, href) : text,
      { ...(role && theme[role]), ...(bold && { bold }), italic, strikethrough, underline })).join('');
}

const childrenOf = (token: Token): Token[] | undefined => 'tokens' in token ? token.tokens : undefined;
const textOf = (token: Token): string => 'text' in token && typeof token.text === 'string' ? token.text : token.raw;

export function segmentsOf(tokens: readonly Token[], base: SegmentStyle = {}): Segment[] {
  const segments: Segment[] = [];
  const outer: SegmentStyle[] = [];
  let style = base;
  const add = (text: string, own: SegmentStyle = style) => { if (text) segments.push({ ...own, text }); };
  const nested = (token: Token, own: SegmentStyle = style) => {
    const children = childrenOf(token);
    if (children) segments.push(...segmentsOf(children, own));
    else add(textOf(token), own);
  };

  for (const token of tokens) {
    switch (token.type) {
      case 'html': {
        const tag = readTag(token.raw);
        if (tag === 'break') add('\n');
        else if (tag === 'close') style = outer.pop() ?? base;
        else if (tag) {
          outer.push(style);
          style = { ...style, ...tag };
        } else add(token.raw);
        break;
      }
      case 'br': add('\n'); break;
      case 'formula': add((token as MathToken).text); break;
      // The box of a task is drawn as the bullet of its list item.
      case 'checkbox': break;
      case 'codespan': add(textOf(token), { ...style, code: true, role: style.role ?? 'accent' }); break;
      case 'strong': nested(token, { ...style, bold: true }); break;
      case 'em': nested(token, { ...style, italic: true }); break;
      case 'del': nested(token, { ...style, strikethrough: true }); break;
      case 'link': {
        const { href } = token as Tokens.Link;
        nested(token, { ...style, role: style.role ?? 'info', underline: true, href: href || style.href });
        break;
      }
      case 'image': {
        const { text, href } = token as Tokens.Image;
        add(text ? `Image: ${text}` : href || 'Image', { ...style, role: 'muted', italic: true });
        break;
      }
      default: nested(token);
    }
  }
  return merged(segments);
}

function merged(segments: readonly Segment[]): Segment[] {
  const result: Segment[] = [];
  for (const segment of segments) {
    const last = result.at(-1);
    if (last && sameStyle(last, segment)) result[result.length - 1] = { ...last, text: last.text + segment.text };
    else result.push(segment);
  }
  return result;
}

const STYLES = ['role', 'bold', 'italic', 'strikethrough', 'underline', 'code', 'href'] as const satisfies readonly (keyof SegmentStyle)[];
const sameStyle = (a: Segment, b: Segment): boolean => STYLES.every(key => a[key] === b[key]);

/** What a color tag stands for here. A reply cannot pick a color of its own. */
const TAG_ROLES: Readonly<Record<string, Role | undefined>> = {
  red: 'danger', orange: 'warning', green: 'success', yellow: 'accent',
  cyan: 'info', blue: 'info', gray: 'muted', grey: 'muted', magenta: undefined, white: undefined,
};
const COLORS = Object.keys(TAG_ROLES).join('|');
const OPENING_TAG = new RegExp(`^<(?:span\\s+color=["']?(${COLORS}|#[0-9a-f]{6})["']?\\s*|(${COLORS}))>$`, 'i');
const CLOSING_TAG = new RegExp(`^</(?:${COLORS}|span)>$`, 'i');

function readTag(raw: string): SegmentStyle | 'break' | 'close' | undefined {
  const html = raw.trim();
  if (/^<br\s*\/?>$/i.test(html)) return 'break';
  if (CLOSING_TAG.test(html)) return 'close';
  const opening = OPENING_TAG.exec(html);
  if (!opening) return undefined;
  const role = TAG_ROLES[(opening[1] ?? opening[2])!.toLowerCase()];
  return role ? { role } : {};
}
