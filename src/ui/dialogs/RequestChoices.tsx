/** The rows a permission or plan request is answered with. A row may take the text that goes with its answer. */
import React from 'react';
import { Text } from 'ink';
import { truncateAnsiToWidth } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { ERROR_GUTTER, ErrorText } from '../components/ErrorText.js';
import { SelectionIndicator } from '../components/SelectionIndicator.js';
import type { EditorState } from '../prompt/editor.js';
import { TextInput } from '../prompt/TextInput.js';
import { typedText } from '../prompt/typedText.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import type { Action, KeyPress } from '../keys/keymap.js';
import { enter, moveTo, onCustom, typeInto, type FieldDraft } from '../pages/formState.js';
import type { ChoiceField } from '../pages/page.js';
import { selectorText } from '../utils/formatters.js';
import { useRequestForm, type RequestForm } from './useRequestForm.js';

export interface RequestChoice<Id extends string> {
  id: Id;
  label: string;
  /** Lower case, for the footer. */
  verb: string;
  /** It loses something, and is shown in red as the rows of a page are. */
  danger?: boolean;
  /** It is answered in words. Only the last one can be. */
  takesText?: boolean;
}

export interface RequestChoicesState<Id extends string> extends Pick<RequestForm, 'back' | 'hasBack' | 'leaving' | 'stay' | 'submit'> {
  choices: readonly RequestChoice<Id>[];
  entry: FieldDraft;
  /** What Enter does with the selected row, if anything yet. */
  verb: string | undefined;
  write: (text: EditorState) => void;
  press: (index: number) => void;
  /** Handle the keys that move and answer. */
  handle: (action: Action<'request'> | undefined, press: KeyPress) => boolean;
}

/** One question to choose from or answer in words, which works as it does in a form. */
export function useRequestChoices<Id extends string>(
  choices: readonly RequestChoice<Id>[],
  answer: (id: Id, text: string) => void,
  onLeave: () => void,
): RequestChoicesState<Id> {
  const field: ChoiceField = {
    kind: 'choice', id: 'answer', label: 'Answer', options: choices.filter(({ takesText }) => !takesText), custom: choices.at(-1)?.takesText,
  };
  const { draft, change, ...form } = useRequestForm([field], ({ answer: value }) => {
    if (!value || 'text' in value) return;
    const { chosen: [chosen], custom = '' } = value;
    answer(choices.find(({ id }) => id === chosen)?.id ?? choices.at(-1)!.id, custom);
  }, onLeave);
  const entry = draft.fields[field.id]!;
  const move = (index: number) => change(now => moveTo(now, field, index));
  return {
    ...form,
    choices, entry,
    verb: onCustom(field, entry) && !entry.text.trim() ? undefined : choices[entry.option]?.verb,
    write: text => change(now => enter(now, field, text)),
    press: index => {
      move(index);
      // The row that takes text waits for it.
      if (!choices[index]?.takesText) form.submit();
    },
    handle: (action, press) => {
      const text = typedText(press);
      if (action === 'up') move(entry.option - 1);
      else if (action === 'down') move(entry.option + 1);
      else if (action === 'first') move(0);
      else if (action === 'last') move(choices.length - 1);
      else if (action === 'select') form.submit();
      else if (action === 'cancel') form.back();
      else if (field.custom && text.trim()) change(now => typeInto(now, field, text));
      else return false;
      return true;
    },
  };
}

/** Rows of the body that stay readable, and the one that says where they are in the whole. */
export const READABLE_ROWS = 2;

/** How many choices are drawn in the rows a request has for its body and its choices: all, or only the one Enter would take. */
export const shownChoices = (count: number, rows: number): number => rows - READABLE_ROWS < count ? 1 : count;

export function RequestChoices<Id extends string>({ state: { choices, entry, write, submit, press }, rows }: {
  state: RequestChoicesState<Id>;
  /** For the body and the choices. */
  rows: number;
}) {
  const theme = useTheme();
  const width = Math.max(1, useContentWidth() - 2);
  const selectedOnly = shownChoices(choices.length, rows) < choices.length;
  return (
    <>
      {choices.map((choice, index) => (!selectedOnly || index === entry.option) && (
        <Clickable key={choice.id} flexDirection="row" onPress={() => press(index)}>
          {choice.takesText && index === entry.option ? (
            <TextInput
              value={entry}
              onChange={write}
              onSubmit={submit}
              maxVisibleRows={1}
              availableWidth={width}
              showPrompt
              promptText={`${GLYPHS.selected} `}
              tone={theme.focus}
              placeholder={choice.label}
            />
          ) : (
            <SelectionIndicator isSelected={index === entry.option}>
              <Text {...(choice.danger && theme.danger)}>
                {truncateAnsiToWidth((choice.takesText && entry.text.trim()) || choice.label, Math.max(1, width - 2))}
              </Text>
            </SelectionIndicator>
          )}
        </Clickable>
      ))}
      {entry.error && <ErrorText>{selectorText(entry.error, width - ERROR_GUTTER)}</ErrorText>}
    </>
  );
}
