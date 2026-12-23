/** The rows a permission or plan request is answered with. A row may take the text that goes with its answer. */
import React, { useState } from 'react';
import { truncateAnsiToWidth } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { SelectionIndicator } from '../components/SelectionIndicator.js';
import { EMPTY_EDITOR, edit, editableText, type EditorState } from '../prompt/editor.js';
import { TextInput } from '../prompt/TextInput.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import type { Action, KeyPress } from '../keys/keymap.js';

export interface RequestChoice<Id extends string> {
  id: Id;
  label: string;
  /** Lower case, for the footer. */
  verb: string;
  takesText?: boolean;
}

export interface RequestChoicesState<Id extends string> {
  choices: readonly RequestChoice<Id>[];
  selected: number;
  /** What Enter does with the selected row, if anything yet. */
  verb: string | undefined;
  /** What is written on the row that takes text. */
  draft: EditorState;
  setDraft: (draft: EditorState) => void;
  /** Answer with the selected row, unless it still needs text. */
  submit: () => void;
  press: (index: number) => void;
  /** Handle the keys that move and answer. */
  handle: (action: Action<'request'> | undefined, press: KeyPress) => boolean;
}

export function useRequestChoices<Id extends string>(
  choices: readonly RequestChoice<Id>[],
  answer: (id: Id, text: string) => void
): RequestChoicesState<Id> {
  const [selected, setSelected] = useState(0);
  const [draft, setDraft] = useState(EMPTY_EDITOR);
  const select = (index: number) => setSelected(Math.max(0, Math.min(choices.length - 1, index)));
  const text = draft.text.trim();
  const isReady = (choice: RequestChoice<Id>) => !choice.takesText || text !== '';
  const submit = (index = selected) => {
    const choice = choices[index];
    if (choice && isReady(choice)) answer(choice.id, text);
  };
  const current = choices[selected];
  /**
   * Text typed on another row is an answer in words. Dropping it would leave
   * the Enter that follows to approve what the user was objecting to.
   */
  const startText = ({ input, key, pasted }: KeyPress): boolean => {
    const textRow = choices.findIndex(choice => choice.takesText);
    const typed = pasted || !(key.ctrl || key.meta || key.return || key.tab || key.escape || key.backspace || key.delete);
    const added = editableText(input);
    if (textRow < 0 || !typed || !added.trim()) return false;
    select(textRow);
    setDraft(current => edit(edit(current, { type: 'moveTo', cursor: current.text.length }), { type: 'insert', text: added }));
    return true;
  };
  return {
    choices, selected, draft, setDraft,
    verb: current && isReady(current) ? current.verb : undefined,
    submit: () => submit(),
    press: index => {
      select(index);
      submit(index);
    },
    handle: (action, press) => {
      if (action === 'up') select(selected - 1);
      else if (action === 'down') select(selected + 1);
      else if (action === 'select') submit();
      else return startText(press);
      return true;
    },
  };
}

/** Rows of the body that stay readable, and the one that says where they are in the whole. */
export const READABLE_ROWS = 2;

/** How many choices are drawn in the rows a request has for its body and its choices: all, or only the one Enter would take. */
export const shownChoices = (count: number, rows: number): number => rows - READABLE_ROWS < count ? 1 : count;

export function RequestChoices<Id extends string>({ state, rows }: {
  state: RequestChoicesState<Id>;
  /** For the body and the choices. */
  rows: number;
}) {
  const theme = useTheme();
  const width = Math.max(1, useContentWidth() - 2);
  const selectedOnly = shownChoices(state.choices.length, rows) < state.choices.length;
  return state.choices.map((choice, index) => (!selectedOnly || index === state.selected) && (
    <Clickable key={choice.id} flexDirection="row" onPress={() => state.press(index)}>
      {choice.takesText && index === state.selected ? (
        <TextInput
          value={state.draft}
          onChange={state.setDraft}
          onSubmit={state.submit}
          maxVisibleRows={1}
          availableWidth={width}
          showPrompt
          promptText={`${GLYPHS.selected} `}
          tone={theme.focus}
          placeholder={choice.label}
        />
      ) : (
        <SelectionIndicator isSelected={index === state.selected}>
          {truncateAnsiToWidth(choice.label, Math.max(1, width - 2))}
        </SelectionIndicator>
      )}
    </Clickable>
  ));
}
