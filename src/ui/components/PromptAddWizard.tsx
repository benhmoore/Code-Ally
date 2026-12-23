/**
 * PromptAddWizard - Interactive form for creating new prompts
 *
 * Provides a simple three-field form:
 * - Title: Brief name for the prompt
 * - Content: The actual prompt text
 * - Tags: Comma-separated tags (optional)
 */

import React, { useState } from 'react';
import { Box } from 'ink';
import { InteractiveSurface } from './InteractiveSurface.js';
import { KeyboardHintFooter } from './KeyboardHintFooter.js';
import { TextInput } from './TextInput.js';
import { UI_COLORS } from '../constants/colors.js';
import { useKeys } from '../keys/KeyRouter.js';

const FIELDS = ['title', 'content', 'tags'] as const;

interface PromptAddWizardProps {
  title: string;
  content: string;
  tags: string;
  focusedField: 'title' | 'content' | 'tags';
  onFieldChange: (field: 'title' | 'content' | 'tags', value: string) => void;
  onFieldFocus: (field: 'title' | 'content' | 'tags') => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export const PromptAddWizard: React.FC<PromptAddWizardProps> = ({
  title,
  content,
  tags,
  focusedField,
  onFieldChange,
  onFieldFocus,
  onSubmit,
  onCancel,
}) => {
  // Detect edit mode by checking if initial values are provided
  const [isEditMode] = useState(() => title.trim().length > 0 && content.trim().length > 0);

  // Cursor positions for each field
  const [titleCursor, setTitleCursor] = useState(title.length);
  const [contentCursor, setContentCursor] = useState(content.length);
  const [tagsCursor, setTagsCursor] = useState(tags.length);

  // Submit handler for TextInput
  const handleSubmit = () => {
    if (focusedField !== 'content') {
      onSubmit();
    }
  };

  const focusBy = (step: 1 | -1) => {
    onFieldFocus(FIELDS[(FIELDS.indexOf(focusedField) + step + FIELDS.length) % FIELDS.length]!);
    return true;
  };
  useKeys('surface', action => {
    switch (action) {
      case 'next': return focusBy(1);
      case 'previous': return focusBy(-1);
      // The content editor keeps the arrows, also at its first and last line.
      case 'down': return focusedField !== 'content' && focusBy(1);
      case 'up': return focusedField !== 'content' && focusBy(-1);
      case 'back': onCancel(); return true;
      default: return false;
    }
  });

  const renderField = (
    label: string,
    value: string,
    fieldName: 'title' | 'content' | 'tags',
    placeholder: string,
    isMultiline: boolean = false
  ) => {
    const isFocused = focusedField === fieldName;
    const cursor = fieldName === 'title' ? titleCursor : fieldName === 'content' ? contentCursor : tagsCursor;
    const setCursor = fieldName === 'title' ? setTitleCursor : fieldName === 'content' ? setContentCursor : setTagsCursor;

    return (
      <Box marginBottom={1}>
        <TextInput
          label={`${label}:`}
          labelColor={isFocused ? UI_COLORS.PRIMARY : UI_COLORS.TEXT_DEFAULT}
          value={value}
          onValueChange={(newValue) => onFieldChange(fieldName, newValue)}
          cursorPosition={cursor}
          onCursorChange={setCursor}
          onSubmit={handleSubmit}
          isActive={isFocused}
          multiline={isMultiline}
          placeholder={placeholder}
        />
      </Box>
    );
  };

  // Check if form is valid
  const isValid = title.trim().length > 0 && content.trim().length > 0;

  return (
    <InteractiveSurface scrollable
      title={isEditMode ? 'Edit prompt' : 'Add prompt'}
      description={isEditMode ? 'Update the saved prompt.' : 'Create a reusable prompt.'}
      footer={<KeyboardHintFooter hints={[{ key: 'tab', label: 'move' }, { key: 'enter', label: isValid ? 'save' : 'save (fields required)' }, { key: 'esc', label: 'cancel' }]} />}
    >

        {/* Form fields */}
        <Box flexDirection="column">
          {renderField('Title', title, 'title', 'Enter a brief title', false)}
          {renderField('Content', content, 'content', 'Enter the prompt content', true)}
          {renderField('Tags', tags, 'tags', 'Optional: comma-separated tags', false)}
        </Box>

    </InteractiveSurface>
  );
};
