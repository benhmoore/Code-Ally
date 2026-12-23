/** The rows a permission or plan request is answered with. A row may take the text that goes with its answer. */
import React, { useRef, useState } from 'react';
import { UI_SYMBOLS } from '@config/uiSymbols.js';
import { truncateAnsiToWidth } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { SelectionIndicator } from '../components/SelectionIndicator.js';
import { TextInput } from '../components/TextInput.js';
import { UI_COLORS } from '../constants/colors.js';
import type { Action, KeyPress } from '../keys/keymap.js';
import { editableText } from '../utils/inputInteraction.js';

export interface RequestChoice<Id extends string> {
  id: Id;
  label: string;
  takesText?: boolean;
}

export interface RequestChoicesState<Id extends string> {
  choices: readonly RequestChoice<Id>[];
  selected: number;
  text: string;
  cursor: number;
  setText: (text: string) => void;
  setCursor: (cursor: number) => void;
  /** Answer with the selected row, unless it still needs text. */
  submit: (text?: string) => void;
  press: (index: number) => void;
  /** Handle the keys that move and answer. */
  handle: (action: Action<'request'> | undefined, press: KeyPress) => boolean;
}

export function useRequestChoices<Id extends string>(
  choices: readonly RequestChoice<Id>[],
  answer: (id: Id, text: string) => void
): RequestChoicesState<Id> {
  const [selected, setSelected] = useState(0);
  // Keys can arrive together, before the selection they changed is rendered.
  const current = useRef(selected);
  const [{ text, cursor }, setDraft] = useState({ text: '', cursor: 0 });
  const select = (index: number) => {
    current.current = Math.max(0, Math.min(choices.length - 1, index));
    setSelected(current.current);
  };
  const submit = (entered = text) => {
    const choice = choices[current.current];
    if (choice && (!choice.takesText || entered.trim())) answer(choice.id, entered.trim());
  };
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
    setDraft(draft => ({ text: draft.text + added, cursor: draft.text.length + added.length }));
    return true;
  };
  return {
    choices, selected, text, cursor, submit,
    setText: value => setDraft(draft => ({ ...draft, text: value })),
    setCursor: position => setDraft(draft => ({ ...draft, cursor: position })),
    press: index => {
      select(index);
      submit();
    },
    handle: (action, press) => {
      if (action === 'up') select(current.current - 1);
      else if (action === 'down') select(current.current + 1);
      else if (action === 'select') submit();
      else return startText(press);
      return true;
    },
  };
}

export function RequestChoices<Id extends string>({ state, width, selectedOnly = false }: {
  state: RequestChoicesState<Id>;
  width: number;
  /** Too short for the list: show only the row Enter would take. */
  selectedOnly?: boolean;
}) {
  return state.choices.map((choice, index) => (!selectedOnly || index === state.selected) && (
    <Clickable key={choice.id} flexDirection="row" onPress={() => state.press(index)}>
      {choice.takesText && index === state.selected ? (
        <TextInput
          value={state.text}
          onValueChange={state.setText}
          cursorPosition={state.cursor}
          onCursorChange={state.setCursor}
          onSubmit={state.submit}
          maxVisibleRows={1}
          availableWidth={width}
          showPrompt
          promptText={`${UI_SYMBOLS.NAVIGATION.CHEVRON_RIGHT} `}
          promptColor={UI_COLORS.PRIMARY}
          placeholder={choice.label}
        />
      ) : (
        <SelectionIndicator isSelected={index === state.selected}>
          {truncateAnsiToWidth(choice.label, Math.max(1, width - 2), '…')}
        </SelectionIndicator>
      )}
    </Clickable>
  ));
}
