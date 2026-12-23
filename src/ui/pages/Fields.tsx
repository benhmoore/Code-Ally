/** The fields of a form, for a page of a surface and for a request of an agent alike. */
import React from 'react';
import { Box, Text } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import { truncateAnsiToWidth, wrapAnsiText } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { SelectionIndicator } from '../components/SelectionIndicator.js';
import { edit } from '../prompt/editor.js';
import { ErrorText, ERROR_GUTTER } from '../components/ErrorText.js';
import { TextInput } from '../prompt/TextInput.js';
import { typedText } from '../prompt/typedText.js';
import { useSurfaceFocus, useSurfaceRows } from '../contexts/SurfaceViewportContext.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { footerHints, hint, type Hint } from '../keys/KeyHints.js';
import { KeyScope, useKeys } from '../keys/KeyRouter.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { selectorText } from '../utils/formatters.js';
import {
  answerTo, enter, focusBy, focusOn, moveTo, onCustom, optionCount, toggle, typeInto, type FieldDraft, type FormDraft,
} from './formState.js';
import type { ChoiceField, Field, FormPage, TextField } from './page.js';
import { joined, type Facts } from '@utils/format.js';

/** Rows a text field shows before it scrolls. */
const TEXT_ROWS = 6;
/** Rows for the explanation of one option when there is no room for all of them. */
const DETAIL_ROWS = 2;
const CUSTOM = 'Type your own answer…';

type Form = Pick<FormPage, 'fields' | 'layout'>;
type FormScope = 'surface' | 'request';

const clean = (text: string) => stripVTControlCharacters(text);
const wrapped = (text: string | undefined, width: number): string[] => text ? wrapAnsiText(clean(text), width) : [];

/** Which step this is, for beside the title. */
export function stepOf({ fields, layout }: Form, { focus }: FormDraft): Facts | undefined {
  const field = fields[focus];
  return layout === 'steps' && fields.length > 1 && field
    ? [`${focus + 1} of ${fields.length}`, clean(field.step ?? field.label)]
    : undefined;
}

/** What the keys do now. `submit` is what Enter does on the last field. */
export function formHints({ fields, layout }: Form, { focus, fields: drafts }: FormDraft, scope: FormScope, { submit, leave }: { submit: string; leave: string }): Hint[] {
  const field = fields[focus];
  const choice = field?.kind === 'choice' ? field : undefined;
  const multiline = field?.kind === 'text' && field.multiline;
  return footerHints(scope, {
    move: choice ? optionCount(choice) > 1 : layout === 'stack' && fields.length > 1 && !multiline,
    enter: focus < fields.length - 1 ? 'next' : submit,
    keys: [
      // On the row that takes text, a space is part of it.
      ...(choice?.many && !onCustom(choice, drafts[choice.id]!) ? [{ ...hint(scope, 'toggle'), essential: true }] : []),
      ...(multiline ? [hint(scope, 'newline')] : []),
      ...(focus > 0 ? [hint(scope, 'previous', 'previous field')] : []),
    ],
    leave,
  });
}

export interface FieldsProps extends Form {
  /** Above the fields already, so a label does not say it again. */
  title: string;
  draft: FormDraft;
  scope: FormScope;
  /** Whether the keys work. */
  active: boolean;
  onChange(change: (draft: FormDraft) => FormDraft): void;
  onEnter(): void;
}

export function Fields({ fields, layout, title, draft, scope, active, onChange, onEnter }: FieldsProps) {
  const field = fields[draft.focus];
  // A text field is further in, so it takes the keys it can use first.
  useKeys(scope, (action, press) => {
    if (!field) return false;
    const choice = field.kind === 'choice' ? field : undefined;
    const go = (option: number) => onChange(now => moveTo(now, choice!, option));
    const option = draft.fields[field.id]!.option;
    switch (action) {
      case 'next':
      case 'previous':
        if (fields.length < 2) return false;
        onChange(now => focusBy(fields, now, action === 'next' ? 1 : -1));
        return true;
      case 'up':
      case 'down': {
        const step = action === 'up' ? -1 : 1;
        if (choice) go(option + step);
        else if (field.kind === 'text' && field.multiline) {
          // Its arrows never leave a text of several lines. From the first and the last they go to its ends.
          onChange(now => enter(now, field, edit(now.fields[field.id]!, { type: 'moveTo', cursor: action === 'up' ? 0 : Infinity })));
        } else if (layout === 'stack' && field.kind === 'text' && fields[draft.focus + step]) onChange(now => focusBy(fields, now, step));
        return true;
      }
      case 'first':
      case 'last':
        if (choice) go(action === 'first' ? 0 : optionCount(choice) - 1);
        return choice !== undefined;
      case 'toggle':
        if (!choice?.many) return false;
        onChange(now => toggle(now, choice));
        return true;
      case 'select':
        onEnter();
        return true;
      default: {
        const text = typedText(press);
        if (!choice?.custom || !text.trim()) return false;
        onChange(now => typeInto(now, choice, text));
        return true;
      }
    }
  }, active);

  const shown = layout === 'steps' ? fields.slice(draft.focus, draft.focus + 1) : fields;
  /** A click on an option does what the keys do: go there, then toggle it or answer with it. */
  const press = (item: Field, option: number) => {
    if (item.kind !== 'choice') return;
    onChange(now => {
      const there = moveTo(focusOn(fields, now, fields.indexOf(item)), item, option);
      return item.many ? toggle(there, item) : there;
    });
    // The row that takes text waits for it.
    if (!item.many && option < item.options.length) onEnter();
  };
  return (
    <Box flexDirection="column">
      <KeyScope>
        {shown.map((item, index) => (
          <Clickable key={item.id} marginTop={index > 0 ? 1 : 0} flexDirection="column"
            onPress={active && item !== field ? () => onChange(now => focusOn(fields, now, fields.indexOf(item))) : undefined}>
            <FieldView
              field={item}
              draft={draft.fields[item.id]!}
              title={title}
              focused={item === field}
              active={active && item === field}
              onChange={changes => onChange(now => enter(now, item, changes))}
              onEnter={onEnter}
              onPress={option => press(item, option)}
            />
          </Clickable>
        ))}
      </KeyScope>
    </Box>
  );
}

interface FieldViewProps<F extends Field = Field> {
  field: F;
  draft: FieldDraft;
  title: string;
  /** It is the field in use, even while the keys wait. */
  focused: boolean;
  active: boolean;
  onChange(changes: Partial<FieldDraft>): void;
  onEnter(): void;
  onPress(option: number): void;
}

function FieldView(props: FieldViewProps) {
  const { field, draft, title, focused } = props;
  const theme = useTheme();
  const width = Math.max(10, useContentWidth() - 2);
  const text = wrapped(field.text, width);
  const label = field.label === title ? [] : wrapped(joined(field.label, field.optional && 'optional'), width);
  const note = draft.error ?? (focused ? field.hint : undefined);
  // The label, the cursor and an error stay in view together.
  const ref = useSurfaceFocus(focused && field.kind === 'text');
  return (
    <Box ref={ref} flexDirection="column">
      {text.length > 0 && <Box marginBottom={1}><Text>{text.join('\n')}</Text></Box>}
      {label.length > 0 && <Text {...(focused ? { bold: true } : theme.muted)}>{label.join('\n')}</Text>}
      {field.kind === 'text'
        ? <TextValue {...props} field={field}/>
        : <Options {...props} field={field} width={width} above={text.length + (text.length && 1) + label.length + (note ? 1 : 0)}/>}
      {draft.error
        ? <ErrorText>{selectorText(clean(draft.error), width - ERROR_GUTTER, 2)}</ErrorText>
        : note && <Text {...theme.muted}>{selectorText(clean(note), width)}</Text>}
    </Box>
  );
}

function TextValue({ field, draft, active, onChange, onEnter }: FieldViewProps<TextField>) {
  return (
    <TextInput
      value={draft}
      isActive={active}
      mask={field.secret ? GLYPHS.bullet : undefined}
      multiline={field.multiline}
      maxVisibleRows={TEXT_ROWS}
      placeholder={field.example && `e.g. ${field.example}`}
      onChange={onChange}
      onSubmit={onEnter}
    />
  );
}

function Options({ field, draft, focused, active, onChange, onEnter, onPress, width, above }: FieldViewProps<ChoiceField> & {
  width: number;
  /** Rows the question takes. */
  above: number;
}) {
  const theme = useTheme();
  const available = useSurfaceRows() ?? Infinity;
  const box = (checked: boolean) => field.many ? `${checked ? GLYPHS.todoDone : GLYPHS.todo} ` : '';
  // The same place for every explanation, so that the options do not move with the selection.
  const details = field.options.map(({ detail }) => wrapped(detail, width - 4));
  const lines = details.reduce((sum, detail) => sum + detail.length, 0);
  const spare = available - above - optionCount(field);
  const all = lines <= spare;
  const reserved = all ? 0 : Math.max(0, Math.min(spare, DETAIL_ROWS, Math.max(...details.map(detail => detail.length))));
  const custom = onCustom(field, draft);

  if (!focused) {
    const answer = answerTo(field, draft);
    const labels = field.options.filter(({ id }) => answer.chosen.includes(id)).map(({ label }) => label);
    return <Text {...theme.muted}> {truncateAnsiToWidth(clean([...labels, answer.custom].filter(Boolean).join(', ')) || 'not answered', width - 1)}</Text>;
  }
  return (
    <Box flexDirection="column">
      {field.options.map((option, index) => (
        <Clickable key={option.id} onPress={active ? () => onPress(index) : undefined} flexDirection="column">
          <SelectionIndicator isSelected={index === draft.option}>
            {box(draft.chosen.includes(option.id))}{selectorText(clean(option.label), width - 4)}
          </SelectionIndicator>
          {all && details[index]!.length > 0 && <Box marginLeft={4}><Text {...theme.muted}>{details[index]!.join('\n')}</Text></Box>}
        </Clickable>
      ))}
      {field.custom && (custom ? (
        <TextInput
          value={draft}
          isActive={active}
          maxVisibleRows={2}
          showPrompt
          promptText={`${GLYPHS.selected} ${box(draft.text.trim() !== '')}`}
          tone={theme.focus}
          placeholder={CUSTOM}
          onChange={onChange}
          onSubmit={onEnter}
        />
      ) : (
        <Clickable onPress={active ? () => onPress(field.options.length) : undefined}>
          <SelectionIndicator isSelected={false}>
            {box(draft.text.trim() !== '')}{selectorText(clean(draft.text.trim() || CUSTOM), width - 4)}
          </SelectionIndicator>
        </Clickable>
      ))}
      {reserved > 0 && (
        <Box height={reserved} marginLeft={2} overflow="hidden">
          <Text {...theme.muted}>{selectorText(clean(field.options[draft.option]?.detail ?? ''), width - 2, reserved)}</Text>
        </Box>
      )}
    </Box>
  );
}
