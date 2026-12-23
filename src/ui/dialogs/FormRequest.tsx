/** Answer the questions of a tool. What the fields are is up to the tool; they work as they do on any page. */
import React, { useState } from 'react';
import { Box, Text } from 'ink';
import type { FormField, FormRequest as Request, FormSchema, FormValue, FormValues } from '@shared/index.js';
import { InteractiveSurface } from '../components/InteractiveSurface.js';
import { useKeys } from '../keys/KeyRouter.js';
import { Fields, formHints, stepOf } from '../pages/Fields.js';
import type { Field, Value } from '../pages/page.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { wrapAnsiText } from '@utils/terminalText.js';
import { DiscardQuestion } from './DiscardQuestion.js';
import { queueFacts } from './requestInbox.js';
import { useRequestForm } from './useRequestForm.js';
import { plural } from '@utils/format.js';
import { parseInline } from '../transcript/markdown/inline.js';
import type { RequestAnswer } from './DialogController.js';

/** A model writes its questions in Markdown. They read as text here, without the marks. */
const plain = (text: string) => parseInline(text).map(segment => segment.text).join('');

/** Why an entered value cannot be used, going by the rules of the tool. */
function problemOf({ type, validation: rules = {} }: FormField, text: string): string | undefined {
  if (type === 'number') {
    const value = parseFloat(text);
    if (Number.isNaN(value)) return 'Enter a number';
    if (rules.min !== undefined && value < rules.min) return `Enter ${rules.min} or more`;
    if (rules.max !== undefined && value > rules.max) return `Enter ${rules.max} or less`;
    return undefined;
  }
  if (rules.minLength !== undefined && text.length < rules.minLength) return `Enter at least ${plural(rules.minLength, 'character')}`;
  if (rules.maxLength !== undefined && text.length > rules.maxLength) return `Enter at most ${plural(rules.maxLength, 'character')}`;
  if (rules.pattern && !matches(rules.pattern, text)) return 'This does not have the expected format';
  return undefined;
}

/** A pattern that is not a valid expression is a mistake of the tool, and must not make it impossible to answer. */
function matches(pattern: string, text: string): boolean {
  try {
    return new RegExp(pattern).test(text);
  } catch {
    return true;
  }
}

/** The fields to fill in. A label has nothing to enter, so it is read together with the field after it. */
function fieldsOf(schema: FormSchema, initialValues: FormValues = {}): Field[] {
  const fields: Field[] = [];
  let text: string[] = [];
  for (const field of schema.fields) {
    if (field.type === 'label') {
      const note = field.description || (field.default == null ? '' : String(field.default));
      if (note) text.push(plain(note));
      continue;
    }
    const step = field.label || field.name;
    const initial = initialValues[field.name] ?? field.default;
    const base = {
      id: field.name, step, label: plain(field.description || step), optional: !field.required,
      ...(text.length && { text: text.join('\n\n') }),
    };
    text = [];
    if (field.type === 'boolean') {
      fields.push({ ...base, kind: 'choice', initial: [initial ? 'yes' : 'no'],
        options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] });
    } else if (field.type === 'choice') {
      const wanted = (Array.isArray(initial) ? initial : [initial]).map(String);
      fields.push({
        ...base, kind: 'choice', many: field.multiSelect, custom: field.allowCustom,
        initial: field.choices?.filter(({ value }) => wanted.includes(value)).map(({ value }) => value),
        options: field.choices?.map(({ value, label, description }) => ({ id: value, label: plain(label), detail: description && plain(description) })) ?? [],
      });
    } else {
      fields.push({
        ...base, kind: 'text', secret: field.secret, multiline: field.type === 'textarea',
        initial: initial == null ? undefined : String(initial),
        validate: entered => problemOf(field, entered),
      });
    }
  }
  const last = fields.at(-1);
  if (last && text.length) last.text = [last.text, ...text].filter(Boolean).join('\n\n');
  return fields;
}

/** The value as the tool expects it. */
function answerOf(field: FormField, value: Value): FormValue {
  if ('text' in value) {
    if (!value.text.trim()) return undefined;
    return field.type === 'number' ? parseFloat(value.text) : value.text;
  }
  const { chosen, custom } = value;
  if (field.type === 'boolean') return chosen.includes('yes');
  const answers = [...chosen, ...(custom ? [custom] : [])];
  return field.multiSelect && answers.length ? answers : answers[0];
}

export interface FormRequestProps {
  request: Request;
  /** Agent requests waiting, this one included. */
  queueLength: number;
  /** Whether answers are taken yet; see useArmed. */
  armed?: boolean;
  onAnswer: (answer: RequestAnswer['form']) => void;
}

export function FormRequest({ request: { schema, initialValues }, queueLength, armed = true, onAnswer }: FormRequestProps) {
  const [fields] = useState(() => fieldsOf(schema, initialValues));
  const width = Math.max(1, useContentWidth() - 2);
  const terminalRows = useTerminalRows();
  const cancel = () => onAnswer({ cancelled: true });
  const { draft, change, submit, back, hasBack, leaving, stay } = useRequestForm(fields, values => onAnswer({ data: {
    ...initialValues,
    ...Object.fromEntries(schema.fields.filter(({ name }) => name in values).map(field => [field.name, answerOf(field, values[field.name]!)])),
  } }), cancel);
  useKeys('request', action => {
    if (action !== 'cancel') return false;
    back();
    return true;
  }, !leaving);

  const form = { fields, layout: 'steps' as const };
  const field = fields[draft.focus];
  const step = stepOf(form, draft) ?? [field?.step !== schema.title && field?.step];
  // A single question is often the description of its form as well.
  const about = plain(schema.description ?? '');
  const description = about && about !== field?.label ? wrapAnsiText(about, width) : [];
  // A long one is read by scrolling, so that the fields keep their place.
  const pinned = description.length <= Math.max(2, Math.floor(terminalRows / 4));
  const text = description.length > 0 && <Text>{description.join('\n')}</Text>;
  if (leaving) return <DiscardQuestion effect="The agent gets no answer." verb="Discard" onStay={stay} onDiscard={cancel}/>;
  return (
    <InteractiveSurface
      title={schema.title}
      meta={[...step, ...queueFacts(queueLength, fields.length > 1)]}
      head={pinned && text}
      dimmed={!armed}
      hints={formHints(form, draft, 'request', { submit: 'submit', leave: hasBack ? 'back' : 'cancel' })}
    >
      {!pinned && <Box marginBottom={1}>{text}</Box>}
      <Fields {...form} title={schema.title} draft={draft} scope="request" active
        onChange={change} onEnter={submit}/>
    </InteractiveSurface>
  );
}
