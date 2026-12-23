/** What is entered in a form so far, and what Enter does with it. How it is drawn is in `Fields`. */
import { edit, editorState, type EditorState } from '../prompt/editor.js';
import type { ChoiceField, Field, FormPage, Value, Values } from './page.js';

/** The text is the value of a text field, or the custom answer to a choice. */
export interface FieldDraft extends EditorState {
  chosen: readonly string[];
  /** The option the arrows are on. The one after the last is the custom answer. */
  option: number;
  /** Someone went on with this answer. Until then the arrows only look at the options. */
  answered?: boolean;
  /** Shown until it is fixed, so from then on the value is checked while it changes. */
  error?: string;
}

export interface FormDraft {
  /** The field with the keys. */
  focus: number;
  fields: Readonly<Record<string, FieldDraft>>;
}

/** The custom answer has a row of its own, below the options. */
export const onCustom = (field: ChoiceField, draft: FieldDraft): boolean =>
  field.custom === true && draft.option === field.options.length;

export const optionCount = (field: ChoiceField): number => field.options.length + (field.custom ? 1 : 0);

function startField(field: Field): FieldDraft {
  const text = field.kind === 'text' ? field.initial ?? '' : '';
  const chosen = field.kind === 'choice' ? field.initial ?? [] : [];
  const option = field.kind === 'choice' ? field.options.findIndex(({ id }) => id === chosen[0]) : 0;
  return { ...editorState(text), chosen, option: Math.max(0, option) };
}

/** A form can gain a field while it is open, so what was not entered yet is filled in. */
export function startForm(fields: readonly Field[], kept?: FormDraft): FormDraft {
  return {
    focus: Math.max(0, Math.min(kept?.focus ?? 0, fields.length - 1)),
    fields: Object.fromEntries(fields.map(field => [field.id, kept?.fields[field.id] ?? startField(field)])),
  };
}

/** The answer to a choice as it stands. */
export function answerTo(field: ChoiceField, draft: FieldDraft): Extract<Value, { chosen: unknown }> {
  const custom = draft.text.trim();
  // With one answer, the custom text counts only while it is the one in use.
  if (!field.many && onCustom(field, draft)) return { chosen: [], ...(custom && { custom }) };
  return { chosen: draft.chosen, ...(field.many && custom && { custom }) };
}

const valueOf = (field: Field, draft: FieldDraft): Value =>
  field.kind === 'text' ? { text: draft.text } : answerTo(field, draft);

export const valuesOf = (fields: readonly Field[], draft: FormDraft): Values =>
  Object.fromEntries(fields.map(field => [field.id, valueOf(field, draft.fields[field.id]!)]));

const isEmpty = (value: Value): boolean =>
  'text' in value ? !value.text.trim() : !value.chosen.length && !value.custom;

const TYPE_ANSWER = 'Type your answer to continue';
const isQuestion = ({ label }: Field): boolean => label.trim().endsWith('?');
/** A label inside a sentence. An abbreviation keeps its capitals. */
const inSentence = (label: string): string => /^.[A-Z]/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1);

function check(field: Field, draft: FieldDraft): string | undefined {
  if (!isEmpty(valueOf(field, draft))) return field.kind === 'text' ? field.validate?.(draft.text) : undefined;
  if (field.optional) return undefined;
  if (field.kind === 'text') return isQuestion(field) ? TYPE_ANSWER : `Enter the ${inSentence(field.label)}`;
  if (!field.many && onCustom(field, draft)) return TYPE_ANSWER;
  return field.many ? 'Choose at least one to continue' : 'Choose one to continue';
}

const put = (draft: FormDraft, id: string, entry: FieldDraft): FormDraft =>
  ({ ...draft, fields: { ...draft.fields, [id]: entry } });

/** Change what is entered in a field. */
export function enter(draft: FormDraft, field: Field, changes: Partial<FieldDraft>): FormDraft {
  const entry = { ...draft.fields[field.id]!, ...changes };
  return put(draft, field.id, { ...entry, error: entry.error && check(field, entry) });
}

/** Move to an option. With one answer, that is choosing it. */
export function moveTo(draft: FormDraft, field: ChoiceField, option: number): FormDraft {
  const at = Math.max(0, Math.min(optionCount(field) - 1, option));
  const id = field.options[at]?.id;
  return enter(draft, field, { option: at, ...(!field.many && { chosen: id === undefined ? [] : [id] }) });
}

export function toggle(draft: FormDraft, field: ChoiceField): FormDraft {
  const { chosen, option } = draft.fields[field.id]!;
  const id = field.options[option]?.id;
  if (id === undefined) return draft;
  const now = new Set(chosen);
  if (!now.delete(id)) now.add(id);
  // In the order of the options, however they were chosen.
  return enter(draft, field, { chosen: field.options.map(item => item.id).filter(item => now.has(item)) });
}

/** Leave the field in use for another one. */
export function focusOn(fields: readonly Field[], draft: FormDraft, focus: number): FormDraft {
  const field = fields[draft.focus];
  return { ...(field ? put(draft, field.id, { ...draft.fields[field.id]!, answered: true }) : draft), focus };
}

/** The next or previous field, around the ends. */
export const focusBy = (fields: readonly Field[], draft: FormDraft, step: 1 | -1): FormDraft =>
  focusOn(fields, draft, (draft.focus + step + fields.length) % fields.length);

/**
 * Text for a field without its cursor in it. On an option it starts an answer
 * in words: dropping it would leave the Enter that follows to give the very
 * answer someone was objecting to.
 */
export function typeInto(draft: FormDraft, field: Field, text: string): FormDraft {
  if (field.kind === 'choice' && !field.custom) return draft;
  const there = field.kind === 'choice' ? moveTo(draft, field, field.options.length) : draft;
  const entry = there.fields[field.id]!;
  return enter(there, field, edit(edit(entry, { type: 'moveTo', cursor: entry.text.length }), { type: 'insert', text }));
}

/** One step back: from an answer in words to the options, and from one question to the one before. Nothing is lost. */
export function stepBack({ fields, layout }: Pick<FormPage, 'fields' | 'layout'>, draft: FormDraft): FormDraft | undefined {
  const field = fields[draft.focus];
  const entry = field && draft.fields[field.id]!;
  if (field?.kind === 'choice' && onCustom(field, entry!) && entry!.text.trim()) return moveTo(draft, field, field.options.length - 1);
  return layout === 'steps' && draft.focus > 0 ? focusBy(fields, draft, -1) : undefined;
}

/** Enter leads to the next field. On the last one the form is ready, unless a field is not. */
export function proceed(fields: readonly Field[], draft: FormDraft): { draft: FormDraft; ready: boolean } {
  const checked = (current: FormDraft, field: Field): FormDraft => {
    const entry = current.fields[field.id]!;
    return put(current, field.id, { ...entry, error: check(field, entry) });
  };
  const field = fields[draft.focus];
  if (!field) return { draft, ready: true };
  // The option in view is the answer Enter gives.
  const answered = field.kind === 'choice' && !field.many ? moveTo(draft, field, draft.fields[field.id]!.option) : draft;
  const here = checked(answered, field);
  if (here.fields[field.id]!.error) return { draft: here, ready: false };
  if (draft.focus < fields.length - 1) return { draft: focusBy(fields, here, 1), ready: false };
  const all = fields.reduce(checked, here);
  const wrong = fields.findIndex(({ id }) => all.fields[id]!.error);
  return wrong < 0 ? { draft: all, ready: true } : { draft: { ...all, focus: wrong }, ready: false };
}

/** Whether something was entered that would be lost, an answer that is not in use any more included. */
export function isChanged(fields: readonly Field[], draft: FormDraft): boolean {
  return fields.some(field => {
    const now = draft.fields[field.id]!;
    const before = startField(field);
    const chose = field.kind === 'choice' && (field.many || now.answered);
    return now.text.trim() !== before.text.trim() || (chose && JSON.stringify(now.chosen) !== JSON.stringify(before.chosen));
  });
}

/** The text of a field, without the space around it. */
export function textOf(values: Values, id: string): string {
  const value = values[id];
  return value && 'text' in value ? value.text.trim() : '';
}
