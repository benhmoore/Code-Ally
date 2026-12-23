/**
 * ToolFormWizard - Interactive tool form UI
 *
 * Schema-driven form for collecting tool parameters with interactive navigation.
 * Supports multiple field types (string, number, boolean, choice, textarea, label)
 * with Tab/Shift+Tab navigation and validation.
 *
 * Features tab-based navigation for multi-field forms, showing completion status
 * for each field and allowing quick navigation between them.
 */

import React, { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import { FormRequest, FormField, FormValue, FormValues } from '../../types/index.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { SelectionIndicator } from './SelectionIndicator.js';
import { TextInput } from './TextInput.js';
import { hint, KeyHints } from '../keys/KeyHints.js';
import { plural } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useKeyGuard, useKeys } from '../keys/KeyRouter.js';

interface ToolFormWizardProps {
  request: FormRequest;
  /** Agent requests waiting, this one included. */
  queueLength: number;
  /** Whether answers are taken yet; see useArmed. */
  armed?: boolean;
  onComplete: (data: FormValues) => void;
  onCancel: () => void;
}

export const ToolFormWizard: React.FC<ToolFormWizardProps> = ({
  request,
  queueLength,
  armed = true,
  onComplete,
  onCancel,
}) => {
  const [fieldIndex, setFieldIndex] = useState(0);
  const [values, setValues] = useState<FormValues>(request.initialValues ?? {});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const setError = (field: string, error: string | null) => setErrors(previous => {
    const { [field]: _, ...rest } = previous;
    return error === null ? rest : { ...rest, [field]: error };
  });
  const setValue = (field: string, value: FormValue) => {
    setValues(previous => ({ ...previous, [field]: value }));
    setError(field, null);
  };
  const { schema } = request;
  const theme = useTheme();
  const fields = schema.fields;
  const currentField = fields[fieldIndex];

  // Input state for text fields
  const [inputBuffer, setInputBuffer] = useState('');
  const [inputCursor, setInputCursor] = useState(0);

  // Selection state for boolean/choice fields
  const [booleanIndex, setBooleanIndex] = useState(1); // 0 = Yes, 1 = No
  const [choiceIndex, setChoiceIndex] = useState(0); // Current cursor position
  const [multiSelectValues, setMultiSelectValues] = useState<Set<string>>(new Set()); // Selected values for multi-select

  // "Other" custom input state for inline choice input
  const [otherInputBuffer, setOtherInputBuffer] = useState('');
  const [otherInputCursor, setOtherInputCursor] = useState(0);

  // Tab bar focus state (for multi-field forms)
  const [tabBarFocused, setTabBarFocused] = useState(false);

  // Track previous field index to detect field navigation
  const [prevFieldIndex, setPrevFieldIndex] = useState(fieldIndex);
  const fieldChanged = fieldIndex !== prevFieldIndex;

  // Initialize input buffer when field changes or values change
  useEffect(() => {
    if (!currentField) return;

    // Update tracking
    if (fieldChanged) {
      setPrevFieldIndex(fieldIndex);
      setOtherInputBuffer('');
      setOtherInputCursor(0);
      // Don't reset tabBarFocused here - it's managed by navigation handlers
    }

    if (currentField.type === 'boolean') {
      const currentValue = values[currentField.name] ?? currentField.default ?? false;
      setBooleanIndex(currentValue ? 0 : 1);
      setInputBuffer('');
      setInputCursor(0);
    } else if (currentField.type === 'choice') {
      const currentValue = values[currentField.name] ?? currentField.default;

      // For multi-select, initialize from array value
      if (currentField.multiSelect) {
        const arrayValue = Array.isArray(currentValue) ? currentValue : [];
        setMultiSelectValues(new Set(arrayValue));
        setChoiceIndex(0);
      } else {
        // Single select - find the index
        const idx = currentField.choices?.findIndex(c => c.value === currentValue) ?? 0;
        setChoiceIndex(idx >= 0 ? idx : 0);
      }
      setInputBuffer('');
      setInputCursor(0);
    } else if (currentField.type === 'label') {
      // Label fields have no editable state
      setInputBuffer('');
      setInputCursor(0);
    } else {
      // string, number, textarea
      const currentValue = values[currentField.name] ?? currentField.default ?? '';
      const strValue = String(currentValue);
      // Always update buffer when field changes, or when values change and buffer matches
      if (fieldChanged || inputBuffer === '' || inputBuffer === strValue) {
        setInputBuffer(strValue);
        setInputCursor(strValue.length);
      }
    }
  }, [fieldIndex, currentField, values, fieldChanged, inputBuffer]);

  // Check if "Other" option is currently selected
  const isOtherSelected = currentField?.type === 'choice' &&
    currentField.choices?.[choiceIndex]?.value === '__other__';

  // Check if a field has a value (label fields always "have" a value since they're static)
  const fieldHasValue = (field: FormField): boolean => {
    if (field.type === 'label') return true;
    const value = values[field.name];
    return value !== undefined && value !== null && value !== '';
  };

  // Validate a field value
  const validateField = (field: FormField, value: FormValue): string | null => {
    // Label fields have no user input, skip validation
    if (field.type === 'label') return null;

    // Check required
    if (field.required && (value === undefined || value === null || value === '')) {
      return 'This field is required';
    }

    // Skip validation for optional empty fields
    if (!field.required && (value === undefined || value === null || value === '')) {
      return null;
    }

    // Type-specific validation
    if (field.type === 'number') {
      const numValue = typeof value === 'number' ? value : parseFloat(String(value));
      if (isNaN(numValue)) {
        return 'Please enter a valid number';
      }
      if (field.validation?.min !== undefined && numValue < field.validation.min) {
        return `Value must be at least ${field.validation.min}`;
      }
      if (field.validation?.max !== undefined && numValue > field.validation.max) {
        return `Value must be at most ${field.validation.max}`;
      }
    }

    if (field.type === 'string' || field.type === 'textarea') {
      const strValue = String(value);
      if (field.validation?.minLength !== undefined && strValue.length < field.validation.minLength) {
        return `Must be at least ${plural(field.validation.minLength, 'character')}`;
      }
      if (field.validation?.maxLength !== undefined && strValue.length > field.validation.maxLength) {
        return `Must be at most ${plural(field.validation.maxLength, 'character')}`;
      }
      if (field.validation?.pattern) {
        try {
          const regex = new RegExp(field.validation.pattern);
          if (!regex.test(strValue)) {
            return 'Invalid format';
          }
        } catch {
          // Invalid regex pattern in schema - skip validation rather than crash
        }
      }
    }

    return null;
  };

  // Handle field submission (Enter or moving to next field)
  const handleFieldSubmit = (value: FormValue) => {
    if (!currentField) return;

    // Process value based on type
    let processedValue = value;
    if (currentField.type === 'number') {
      processedValue = value === '' ? undefined : parseFloat(String(value));
    }

    // Validate
    const error = validateField(currentField, processedValue);
    if (error) {
      setError(currentField.name, error);
      return;
    }

    // Clear error and update value
    setError(currentField.name, null);
    const finalValue = processedValue === '' ? undefined : processedValue;
    setValue(currentField.name, finalValue);

    // Move to next field or submit
    if (fieldIndex < fields.length - 1) {
      setFieldIndex(fieldIndex + 1);
    } else {
      // Last field - validate all and submit
      // Pass current field value since state update is async
      handleFormSubmit(currentField.name, finalValue);
    }
  };

  // Handle form submission (validates all fields)
  const handleFormSubmit = (currentFieldName?: string, currentFieldValue?: FormValue) => {
    const allErrors: Record<string, string> = {};
    const finalValues: FormValues = { ...values };

    // Include the current field's value (may not be in values yet due to async state)
    if (currentFieldName !== undefined) {
      finalValues[currentFieldName] = currentFieldValue;
    }

    // Validate all fields
    for (const field of fields) {
      const value = finalValues[field.name];
      const error = validateField(field, value);
      if (error) {
        allErrors[field.name] = error;
      }
    }

    // If there are errors, focus first error field
    if (Object.keys(allErrors).length > 0) {
      const firstErrorField = fields.findIndex(f => allErrors[f.name]);
      if (firstErrorField >= 0) {
        setFieldIndex(firstErrorField);
        Object.entries(allErrors).forEach(([field, error]) => {
          setError(field, error);
        });
      }
      return;
    }

    // All valid - submit
    onComplete(finalValues);
  };

  /** Labels hold no value, so they only lead on. */
  const advance = () => {
    if (fieldIndex < fields.length - 1) setFieldIndex(fieldIndex + 1);
    else handleFormSubmit();
  };
  const focusField = (index: number) => {
    setFieldIndex((index + fields.length) % fields.length);
    return true;
  };
  const submitChoice = (other = otherInputBuffer) => {
    if (!currentField) return;
    const custom = other.trim();
    if (currentField.multiSelect) {
      const chosen = [...multiSelectValues, ...(custom ? [custom] : [])];
      if (chosen.length === 0) setError(currentField.name, 'Please select at least one option');
      else handleFieldSubmit(chosen);
    } else if (!isOtherSelected) handleFieldSubmit(currentField.choices?.[choiceIndex]?.value);
    // The typed text is the answer, not the option it was typed on.
    else if (custom) handleFieldSubmit(custom);
    else setError(currentField.name, 'Please enter a custom value');
  };
  const toggleChoice = () => {
    const value = currentField?.choices?.[choiceIndex]?.value;
    if (value === undefined) return;
    setMultiSelectValues(previous => {
      const next = new Set(previous);
      if (!next.delete(value)) next.add(value);
      return next;
    });
  };

  // Typing still reaches the field below the tab bar.
  useKeyGuard('request', action => {
    if (action === 'left' || action === 'right') return focusField(fieldIndex + (action === 'left' ? -1 : 1));
    if (action !== 'down' && action !== 'select') return false;
    setTabBarFocused(false);
    return true;
  }, tabBarFocused);
  // An active text field takes its own keys first; Up arrives from its first line.
  useKeys('request', action => {
    if (action === 'cancel') {
      onCancel();
      return true;
    }
    if (fields.length > 1 && (action === 'next' || action === 'previous')) {
      setTabBarFocused(false);
      return focusField(fieldIndex + (action === 'next' ? 1 : -1));
    }
    // The options of a choice; Yes and No count as two.
    const options = currentField?.type === 'boolean' ? 2 : currentField?.type === 'choice' ? currentField.choices?.length ?? 0 : 0;
    const [option, setOption] = currentField?.type === 'boolean' ? [booleanIndex, setBooleanIndex] : [choiceIndex, setChoiceIndex];
    switch (action) {
      case 'up':
        if (options > 0 && option > 0) setOption(option - 1);
        else if (fields.length > 1) setTabBarFocused(true);
        return true;
      case 'down':
        if (options > 0) setOption(Math.min(options - 1, option + 1));
        else if (currentField?.type === 'label') advance();
        return true;
      case 'toggle':
        if (currentField?.type !== 'choice' || !currentField.multiSelect || isOtherSelected) return false;
        toggleChoice();
        return true;
      case 'select':
        if (currentField?.type === 'boolean') handleFieldSubmit(booleanIndex === 0);
        else if (currentField?.type === 'choice') submitChoice();
        else if (currentField?.type === 'label') advance();
        return true;
      default:
        return false;
    }
  });

  // Render tab bar for multi-field forms
  const renderTabBar = () => {
    if (fields.length <= 1) return null;

    return (
      <Box marginBottom={1} flexDirection="row" flexWrap="wrap">
        {fields.map((field, index) => {
          const isActive = index === fieldIndex;
          const hasValue = fieldHasValue(field);
          const isLabel = field.type === 'label';
          const isLast = index === fields.length - 1;

          return (
            <Box key={field.name} marginRight={1}>
              <Text
                {...(isActive && theme.focus)}
                inverse={isActive && tabBarFocused}
                dimColor={!isActive && !hasValue}
              >
                {' '}{isLabel ? GLYPHS.bullet : hasValue ? GLYPHS.done : GLYPHS.waiting} {field.label || field.name}{' '}
              </Text>
              {!isLast && <Text dimColor> </Text>}
            </Box>
          );
        })}
      </Box>
    );
  };

  // Render current field
  const renderField = () => {
    if (!currentField) {
      return (
        <Box>
          <Text {...theme.danger}>This form has no fields</Text>
        </Box>
      );
    }

    const fieldError = errors[currentField.name];

    return (
      <>
        {/* Field label/header */}
        {currentField.type === 'label' ? (
          /* Label field: show description as static content */
          <>
            {currentField.label && (
              <Box marginBottom={1}>
                <Text bold>{currentField.label}</Text>
              </Box>
            )}
            <Box marginBottom={1}>
              <Text>{currentField.description || currentField.default || ''}</Text>
            </Box>
          </>
        ) : currentField.type === 'choice' ? (
          /* Choice field: show description as question */
          <>
            <Box marginBottom={1}>
              <Text bold>{currentField.description || currentField.label}</Text>
            </Box>
          </>
        ) : (
          /* Other fields: standard label + description */
          <>
            {(fields.length !== 1 || (currentField.label || currentField.name) !== schema.title) && (
              <Box marginBottom={1}>
                <Text bold>{currentField.label || currentField.name}</Text>
                {currentField.required && <Text dimColor> · required</Text>}
              </Box>
            )}
            {currentField.description && (
              <Box marginBottom={1}>
                <Text dimColor>{currentField.description}</Text>
              </Box>
            )}
          </>
        )}

        {/* Field error (not shown for label fields) */}
        {fieldError && currentField.type !== 'label' && (
          <Box marginBottom={1}>
            <Text {...theme.danger}>{fieldError}</Text>
          </Box>
        )}

        {/* Field input (label fields have no input, just the text above) */}
        {currentField.type === 'label' ? null : currentField.type === 'boolean' ? (
          <Box marginBottom={1} flexDirection="column">
            <SelectionIndicator isSelected={booleanIndex === 0}>
              Yes
            </SelectionIndicator>
            <SelectionIndicator isSelected={booleanIndex === 1}>
              No
            </SelectionIndicator>
          </Box>
        ) : currentField.type === 'choice' ? (
          <Box marginBottom={1} flexDirection="column">
            {currentField.choices?.map((choice, index) => {
              const isCursor = index === choiceIndex;
              const isOtherOption = choice.value === '__other__';
              const isMultiSelect = currentField.multiSelect === true;
              const isChecked = isMultiSelect && (multiSelectValues.has(choice.value) || (isOtherOption && otherInputBuffer.length > 0));

              return (
                <Box key={index} flexDirection="column" marginBottom={choice.description && !isOtherOption ? 1 : 0}>
                  <Box>
                    {/* Inline TextInput for "Other" when cursor is on it */}
                    {isOtherOption && isCursor ? (
                      <TextInput
                        value={otherInputBuffer}
                        onValueChange={setOtherInputBuffer}
                        cursorPosition={otherInputCursor}
                        onCursorChange={setOtherInputCursor}
                        onSubmit={submitChoice}
                        showPrompt
                        tone={theme.focus}
                        placeholder="Type your own answer…"
                      />
                    ) : (
                      <SelectionIndicator isSelected={isCursor}>
                        {isMultiSelect && `${isChecked ? GLYPHS.todoDone : GLYPHS.todo} `}
                        {isOtherOption && otherInputBuffer ? otherInputBuffer : choice.label}
                      </SelectionIndicator>
                    )}
                  </Box>
                  {choice.description && !isOtherOption && (
                    <Box marginLeft={3}>
                      <Text dimColor>{choice.description}</Text>
                    </Box>
                  )}
                </Box>
              );
            })}
          </Box>
        ) : (
          <Box marginBottom={1}>
            <TextInput
              value={inputBuffer}
              onValueChange={setInputBuffer}
              cursorPosition={inputCursor}
              onCursorChange={setInputCursor}
              onSubmit={handleFieldSubmit}
              multiline={currentField.type === 'textarea'}
              mask={currentField.secret ? GLYPHS.bullet : undefined}
              placeholder={currentField.default !== undefined ? String(currentField.default) : ''}
            />
          </Box>
        )}
      </>
    );
  };

  const multiSelect = currentField?.type === 'choice' && currentField.multiSelect;
  const listed = currentField?.type === 'boolean' || currentField?.type === 'choice';
  const hints = [
    hint('request', 'select', listed && !tabBarFocused ? multiSelect ? 'confirm' : 'select' : 'continue'),
    ...(multiSelect ? [hint('request', 'toggle')] : []),
    ...(tabBarFocused ? [hint('request', ['left', 'right'], 'move')]
      : fields.length > 1 ? [hint('request', 'next', 'next field')]
        : queueLength > 1 ? [hint('request', 'next', 'next request')] : []),
    ...(listed && !tabBarFocused ? [hint('request', ['up', 'down'])] : []),
    hint('request', 'cancel'),
  ];

  return (
    <InteractiveSurface scrollable footer={<KeyHints hints={hints} dimmed={!armed}/>}>
        <Box width="100%" flexDirection="column">
          {/* Tab bar for multi-field forms */}
          {renderTabBar()}

          {/* Header (only show if single field or has explicit title) */}
          {(fields.length === 1 || schema.title !== 'Questions') && (
            <Box marginBottom={1}>
              <Text wrap="truncate-end">
                <Text bold>{schema.title}</Text>
                {queueLength > 1 && <Text dimColor> · {queueLength} pending</Text>}
              </Text>
            </Box>
          )}

          {/* Description (only for single-field forms without choice/label type) */}
          {schema.description && schema.description !== currentField?.description && fields.length === 1 && currentField?.type !== 'choice' && currentField?.type !== 'label' && (
            <Box marginBottom={1}>
              <Text>{schema.description}</Text>
            </Box>
          )}

          {/* Current field */}
          {renderField()}
        </Box>
    </InteractiveSurface>
  );
};
