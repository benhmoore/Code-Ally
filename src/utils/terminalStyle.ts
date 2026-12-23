/** The look of text, as Ink takes it and as escape codes in a string. */
import chalk from 'chalk';

export interface Style {
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  dimColor?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  inverse?: boolean;
}

const NAMED_COLORS = chalk as unknown as Record<string, ((text: string) => string) | undefined>;

/** Style a string that is measured or wrapped before Ink draws it. */
export function paint(text: string, style: Style): string {
  let painted = text;
  if (style.color) {
    painted = style.color.startsWith('#') ? chalk.hex(style.color)(painted) : NAMED_COLORS[style.color]?.(painted) ?? painted;
  }
  if (style.bold) painted = chalk.bold(painted);
  if (style.dimColor) painted = chalk.dim(painted);
  if (style.italic) painted = chalk.italic(painted);
  if (style.underline) painted = chalk.underline(painted);
  if (style.strikethrough) painted = chalk.strikethrough(painted);
  if (style.inverse) painted = chalk.inverse(painted);
  return painted;
}
