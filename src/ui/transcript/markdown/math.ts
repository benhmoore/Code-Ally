/** LaTeX as a terminal can show it: symbols for the commands we know, the source for the rest. */
import type { MarkedExtension, TokenizerExtension } from 'marked';

const SYMBOLS: Readonly<Record<string, string>> = {
  times: '×', div: '÷', cdot: '·', pm: '±', mp: '∓', ast: '∗', circ: '∘', bullet: '•',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', ll: '≪', gg: '≫',
  approx: '≈', sim: '∼', cong: '≅', equiv: '≡', propto: '∝',
  infty: '∞', partial: '∂', nabla: '∇', sum: '∑', prod: '∏', int: '∫', oint: '∮',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  leftarrow: '←', gets: '←', rightarrow: '→', to: '→', leftrightarrow: '↔', mapsto: '↦',
  Leftarrow: '⇐', Rightarrow: '⇒', implies: '⇒', Leftrightarrow: '⇔', iff: '⇔',
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇',
  cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', forall: '∀', exists: '∃', neg: '¬', land: '∧', wedge: '∧',
  lor: '∨', vee: '∨', oplus: '⊕', otimes: '⊗', perp: '⊥', mid: '∣',
  ldots: '…', cdots: '⋯', dots: '…', langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  quad: '  ', qquad: '    ', left: '', right: '', displaystyle: '',
};
/** Commands that only choose a typeface. */
const TYPEFACES = new Set(['text', 'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'mathcal', 'mathbb', 'operatorname', 'textbf', 'textit']);
const FUNCTIONS = new Set(['sin', 'cos', 'tan', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'sup', 'inf', 'det', 'dim', 'gcd', 'Pr', 'arg']);

/** A command name, one other character, or a lone brace. Whole names, so `\subseteq` is never read as `\subset`. */
const TOKEN = /\\([a-zA-Z]+)|\\([\s\S])|([\s\S])/y;

/** Convert the inside of a formula. A command without a symbol stays as typed. */
export function mathText(source: string): string {
  let at = 0;
  const next = () => {
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(source);
    at = match ? TOKEN.lastIndex : source.length;
    return match;
  };
  /** The next argument: a group in braces or a single token. Undefined when the braces do not close. */
  const argument = (): string | undefined => {
    while (source[at] === ' ') at++;
    if (source[at] !== '{') return at < source.length ? token() : undefined;
    at++;
    return run('}');
  };
  const run = (until?: string): string | undefined => {
    let text = '';
    while (at < source.length) {
      if (source[at] === until) {
        at++;
        return text;
      }
      text += token();
    }
    return until ? undefined : text;
  };
  const token = (): string => {
    const start = at;
    const match = next();
    const [raw, command, escaped, character] = match!;
    /** The command as typed, when what follows is not what it takes. */
    const asTyped = () => {
      at = start + raw.length;
      return raw;
    };
    if (command === 'frac' || command === 'dfrac' || command === 'tfrac') {
      const [above, below] = [argument(), argument()];
      return above === undefined || below === undefined ? asTyped() : `${grouped(above)}/${grouped(below)}`;
    }
    if (command === 'sqrt') {
      const radicand = argument();
      return radicand === undefined ? '√' : `√${grouped(radicand)}`;
    }
    if (command && TYPEFACES.has(command) && source[at] === '{') return argument() ?? asTyped();
    if (command) return FUNCTIONS.has(command) ? command : SYMBOLS[command] ?? raw;
    if (escaped === '!') return '';
    if (escaped) return ',;: '.includes(escaped) ? ' ' : escaped === '\\' ? '\n' : '{}$%&#_'.includes(escaped) ? escaped : raw;
    if ((character === '^' || character === '_') && source[at] === '{') {
      const script = argument();
      return script === undefined ? asTyped() : `${character}${grouped(script)}`;
    }
    return character!;
  };
  return (run() ?? source).split('\n').map(line => line.trim()).join('\n').trim();
}

/** Parentheses where the braces grouped more than one thing. */
const grouped = (text: string): string => /^(?:[\p{L}\p{M}]|[\p{N}.]+)$/u.test(text) ? text : `(${text})`;

const FORMULA = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\))/;
/**
 * Between single dollars, which are prices and shell variables far more often.
 * So a formula has no space just inside them, nothing written against the
 * closing one, and a command, a power or an index in it.
 */
const SINGLE = /^\$(?![\s$])(?=[^$\n]*[\\^_])((?:\\[^\n]|[^$\\\n])+?)(?<!\s)\$(?![\w$])/;
const DISPLAY = /^ {0,3}(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/;

export interface MathToken {
  type: 'formula' | 'displayFormula';
  raw: string;
  /** Already converted. */
  text: string;
}

const formula = (type: MathToken['type'], ...patterns: RegExp[]) => (source: string): MathToken | undefined => {
  const match = patterns.map(pattern => pattern.exec(source)).find(Boolean);
  // A blank line ends the paragraph, so delimiters on both sides of one do not belong together.
  const body = match?.slice(1).find(group => group !== undefined);
  return match && body?.trim() && !/\n\s*\n/.test(body) ? { type, raw: match[0], text: mathText(body) } : undefined;
};

/** Read before marked unescapes `\(` and before emphasis can split a formula at `_`. Code spans come first in marked. */
const extensions: TokenizerExtension[] = [
  { name: 'displayFormula', level: 'block', start: source => /^ {0,3}(?:\$\$|\\\[)/m.exec(source)?.index, tokenizer: formula('displayFormula', DISPLAY) },
  { name: 'formula', level: 'inline', start: source => /\$|\\[[(]/.exec(source)?.index, tokenizer: formula('formula', FORMULA, SINGLE) },
];
export const mathExtension: MarkedExtension = { extensions };
