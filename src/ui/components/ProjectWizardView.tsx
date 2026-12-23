/**
 * ProjectWizardView - Interactive project setup wizard UI
 *
 * Multi-step wizard for creating ALLY.md configuration:
 * 1. Welcome screen
 * 2. Project name & description
 * 3. Primary language
 * 4. Development commands
 * 5. Code style preferences
 * 6. Completion screen
 */

import React, { useState } from 'react';
import { Box, Text } from 'ink';
import * as fs from 'fs/promises';
import * as path from 'path';
import { getProjectInstructionsFile } from '../../config/paths.js';
import { hint, KeyHints, listHints } from '../keys/KeyHints.js';
import { displayPath } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { useKeys } from '../keys/KeyRouter.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { SelectionIndicator } from './SelectionIndicator.js';
import { TextInput } from './TextInput.js';

enum WizardStep {
  WELCOME,
  PROJECT_NAME,
  DESCRIPTION,
  LANGUAGE,
  SETUP_COMMANDS,
  BUILD_COMMANDS,
  TEST_COMMANDS,
  FORMATTER,
  LINTER,
  GENERATING,
  COMPLETED,
}

interface ProjectWizardViewProps {
  onComplete: () => void;
  onSkip?: () => void;
}

export const ProjectWizardView: React.FC<ProjectWizardViewProps> = ({ onComplete, onSkip }) => {
  const [step, setStep] = useState<WizardStep>(WizardStep.WELCOME);
  const [welcomeChoiceIndex, setWelcomeChoiceIndex] = useState(0); // 0 = Continue, 1 = Skip
  const [projectName, setProjectName] = useState(path.basename(process.cwd()));
  const [projectNameBuffer, setProjectNameBuffer] = useState(path.basename(process.cwd()));
  const [projectNameCursor, setProjectNameCursor] = useState(path.basename(process.cwd()).length);
  const [description, setDescription] = useState('');
  const [descriptionBuffer, setDescriptionBuffer] = useState('');
  const [descriptionCursor, setDescriptionCursor] = useState(0);
  const [language, setLanguage] = useState('TypeScript');
  const [languageBuffer, setLanguageBuffer] = useState('TypeScript');
  const [languageCursor, setLanguageCursor] = useState('TypeScript'.length);
  const [setupCommands, setSetupCommands] = useState<string[]>([]);
  const [setupCommandBuffer, setSetupCommandBuffer] = useState('');
  const [setupCommandCursor, setSetupCommandCursor] = useState(0);
  const [buildCommands, setBuildCommands] = useState<string[]>([]);
  const [buildCommandBuffer, setBuildCommandBuffer] = useState('');
  const [buildCommandCursor, setBuildCommandCursor] = useState(0);
  const [testCommands, setTestCommands] = useState<string[]>([]);
  const [testCommandBuffer, setTestCommandBuffer] = useState('');
  const [testCommandCursor, setTestCommandCursor] = useState(0);
  const [formatter, setFormatter] = useState('');
  const [formatterBuffer, setFormatterBuffer] = useState('');
  const [formatterCursor, setFormatterCursor] = useState(0);
  const [linter, setLinter] = useState('');
  const [linterBuffer, setLinterBuffer] = useState('');
  const [linterCursor, setLinterCursor] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const theme = useTheme();

  // Submit handlers for each step
  const handleProjectNameSubmit = (value: string) => {
    setProjectName(value);
    setStep(WizardStep.DESCRIPTION);
  };

  const handleDescriptionSubmit = (value: string) => {
    setDescription(value);
    setStep(WizardStep.LANGUAGE);
  };

  const handleLanguageSubmit = (value: string) => {
    setLanguage(value);
    setStep(WizardStep.SETUP_COMMANDS);
  };

  const handleSetupCommandSubmit = (value: string) => {
    if (value.trim()) {
      setSetupCommands([...setupCommands, value.trim()]);
      setSetupCommandBuffer('');
      setSetupCommandCursor(0);
    } else {
      setStep(WizardStep.BUILD_COMMANDS);
    }
  };

  const handleBuildCommandSubmit = (value: string) => {
    if (value.trim()) {
      setBuildCommands([...buildCommands, value.trim()]);
      setBuildCommandBuffer('');
      setBuildCommandCursor(0);
    } else {
      setStep(WizardStep.TEST_COMMANDS);
    }
  };

  const handleTestCommandSubmit = (value: string) => {
    if (value.trim()) {
      setTestCommands([...testCommands, value.trim()]);
      setTestCommandBuffer('');
      setTestCommandCursor(0);
    } else {
      setStep(WizardStep.FORMATTER);
    }
  };

  const handleFormatterSubmit = (value: string) => {
    setFormatter(value);
    setStep(WizardStep.LINTER);
  };

  const handleLinterSubmit = (value: string) => {
    setLinter(value);
    generateAllyFile();
  };

  useKeys('surface', action => {
    if (action === 'back') onSkip?.();
    else if (step === WizardStep.WELCOME && action === 'up') setWelcomeChoiceIndex(0);
    else if (step === WizardStep.WELCOME && action === 'down') setWelcomeChoiceIndex(1);
    else if (step === WizardStep.WELCOME && action === 'select') {
      if (welcomeChoiceIndex === 0) setStep(WizardStep.PROJECT_NAME);
      else onSkip?.();
    } else if (step === WizardStep.COMPLETED && action === 'select') onComplete();
    else return false;
    return true;
  });

  const generateAllyFile = async () => {
    setStep(WizardStep.GENERATING);
    setError(null);

    try {
      const allyPath = getProjectInstructionsFile();

      let content = `# ALLY.md

This file provides project-specific guidance to Code Ally when working with this codebase.

## Project Information

**Name**: ${projectName}
**Primary Language**: ${language}
`;

      if (description) {
        content += `**Description**: ${description}\n`;
      }

      content += '\n## Development Commands\n';

      if (setupCommands.length > 0) {
        content += '\n### Environment Setup\n```bash\n';
        content += setupCommands.join('\n') + '\n';
        content += '```\n';
      }

      if (buildCommands.length > 0) {
        content += '\n### Build\n```bash\n';
        content += buildCommands.join('\n') + '\n';
        content += '```\n';
      }

      if (testCommands.length > 0) {
        content += '\n### Testing\n```bash\n';
        content += testCommands.join('\n') + '\n';
        content += '```\n';
      }

      content += '\n## Code Style & Standards\n';
      if (formatter) {
        content += `**Formatter**: ${formatter}\n`;
      }
      if (linter) {
        content += `**Linter**: ${linter}\n`;
      }

      content += `
## Notes for Code Ally

- Please follow the development commands and coding standards specified above when working with this project.
`;

      await fs.writeFile(allyPath, content, 'utf-8');
      setStep(WizardStep.COMPLETED);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create ALLY.md');
      setStep(WizardStep.COMPLETED);
    }
  };

  // Commands are entered one at a time; an empty one moves on.
  const entered = step === WizardStep.SETUP_COMMANDS ? setupCommandBuffer
    : step === WizardStep.BUILD_COMMANDS ? buildCommandBuffer
      : step === WizardStep.TEST_COMMANDS ? testCommandBuffer : '';
  const hints = step === WizardStep.GENERATING ? []
    : step === WizardStep.WELCOME ? listHints('select')
      : step === WizardStep.COMPLETED ? [hint('surface', 'select', 'close')]
        : [
            hint('surface', 'select', entered.trim() ? 'add command' : step === WizardStep.LINTER ? 'create ALLY.md' : 'continue'),
            hint('surface', 'back', 'cancel'),
          ];

  return (
    <InteractiveSurface scrollable title="Project setup" meta={WizardStep[step].toLowerCase().replaceAll('_', ' ')}
      footer={<KeyHints hints={hints}/>}>
        <Box width="100%" flexDirection="column">
      {step === WizardStep.WELCOME && (
        <>
          {/* Main description */}
          <Box marginBottom={1}>
            <Text>
              Create an ALLY.md file that tells Ally about your project.
            </Text>
          </Box>

          {/* Feature list header */}
          <Box marginBottom={1}>
            <Text dimColor>
              You can set:
            </Text>
          </Box>

          {/* Feature list */}
          <Box paddingLeft={2} marginBottom={1} flexDirection="column">
            <Text dimColor>{GLYPHS.bullet} Project name and description</Text>
            <Text dimColor>{GLYPHS.bullet} Primary programming language</Text>
            <Text dimColor>{GLYPHS.bullet} Setup, build, and test commands</Text>
            <Text dimColor>{GLYPHS.bullet} Code formatter and linter</Text>
          </Box>

          <SelectionIndicator isSelected={welcomeChoiceIndex === 0}>Continue</SelectionIndicator>
          <SelectionIndicator isSelected={welcomeChoiceIndex === 1}>Skip</SelectionIndicator>
        </>
      )}

      {step === WizardStep.PROJECT_NAME && (
        <>
          <Box marginBottom={1}>
            <Text>
              Enter a name for your project
            </Text>
          </Box>
          <Box marginBottom={1}>
            <TextInput
              label="Project name"
              value={projectNameBuffer}
              onValueChange={setProjectNameBuffer}
              cursorPosition={projectNameCursor}
              onCursorChange={setProjectNameCursor}
              onSubmit={handleProjectNameSubmit}
              isActive={true}
              multiline={false}
              placeholder="my-project"
            />
          </Box>
        </>
      )}

      {step === WizardStep.DESCRIPTION && (
        <>
          <Box marginBottom={1}>
            <Text>
              Enter a brief project description (optional)
            </Text>
          </Box>
          <Box marginBottom={1}>
            <TextInput
              label="Description"
              value={descriptionBuffer}
              onValueChange={setDescriptionBuffer}
              cursorPosition={descriptionCursor}
              onCursorChange={setDescriptionCursor}
              onSubmit={handleDescriptionSubmit}
              isActive={true}
              multiline={false}
              placeholder="A brief description"
            />
          </Box>
        </>
      )}

      {step === WizardStep.LANGUAGE && (
        <>
          <Box marginBottom={1}>
            <Text>
              Enter the primary programming language used in this project
            </Text>
          </Box>
          <Box marginBottom={1}>
            <TextInput
              label="Language"
              value={languageBuffer}
              onValueChange={setLanguageBuffer}
              cursorPosition={languageCursor}
              onCursorChange={setLanguageCursor}
              onSubmit={handleLanguageSubmit}
              isActive={true}
              multiline={false}
              placeholder="TypeScript"
            />
          </Box>
        </>
      )}

      {step === WizardStep.SETUP_COMMANDS && (
        <>
          <Box marginBottom={1}>
            <Text>
              Add commands to set up the development environment (e.g., npm install, pip install -r requirements.txt)
            </Text>
          </Box>
          {setupCommands.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              {setupCommands.map((cmd, i) => (
                <Box key={i}>
                  <Text dimColor>{GLYPHS.done} </Text>
                  <Text>{cmd}</Text>
                </Box>
              ))}
            </Box>
          )}
          <Box marginBottom={1}>
            <TextInput
              label="Command"
              value={setupCommandBuffer}
              onValueChange={setSetupCommandBuffer}
              cursorPosition={setupCommandCursor}
              onCursorChange={setSetupCommandCursor}
              onSubmit={handleSetupCommandSubmit}
              isActive={true}
              multiline={false}
              placeholder="npm install"
            />
          </Box>
        </>
      )}

      {step === WizardStep.BUILD_COMMANDS && (
        <>
          <Box marginBottom={1}>
            <Text>
              Add commands to build the project (e.g., npm run build, make)
            </Text>
          </Box>
          {buildCommands.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              {buildCommands.map((cmd, i) => (
                <Box key={i}>
                  <Text dimColor>{GLYPHS.done} </Text>
                  <Text>{cmd}</Text>
                </Box>
              ))}
            </Box>
          )}
          <Box marginBottom={1}>
            <TextInput
              label="Command"
              value={buildCommandBuffer}
              onValueChange={setBuildCommandBuffer}
              cursorPosition={buildCommandCursor}
              onCursorChange={setBuildCommandCursor}
              onSubmit={handleBuildCommandSubmit}
              isActive={true}
              multiline={false}
              placeholder="npm run build"
            />
          </Box>
        </>
      )}

      {step === WizardStep.TEST_COMMANDS && (
        <>
          <Box marginBottom={1}>
            <Text>
              Add commands to run tests (e.g., npm test, pytest)
            </Text>
          </Box>
          {testCommands.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              {testCommands.map((cmd, i) => (
                <Box key={i}>
                  <Text dimColor>{GLYPHS.done} </Text>
                  <Text>{cmd}</Text>
                </Box>
              ))}
            </Box>
          )}
          <Box marginBottom={1}>
            <TextInput
              label="Command"
              value={testCommandBuffer}
              onValueChange={setTestCommandBuffer}
              cursorPosition={testCommandCursor}
              onCursorChange={setTestCommandCursor}
              onSubmit={handleTestCommandSubmit}
              isActive={true}
              multiline={false}
              placeholder="npm test"
            />
          </Box>
        </>
      )}

      {step === WizardStep.FORMATTER && (
        <>
          <Box marginBottom={1}>
            <Text>
              Enter the code formatter used in this project (e.g., prettier, black)
            </Text>
          </Box>
          <Box marginBottom={1}>
            <TextInput
              label="Formatter"
              value={formatterBuffer}
              onValueChange={setFormatterBuffer}
              cursorPosition={formatterCursor}
              onCursorChange={setFormatterCursor}
              onSubmit={handleFormatterSubmit}
              isActive={true}
              multiline={false}
              placeholder="prettier"
            />
          </Box>
        </>
      )}

      {step === WizardStep.LINTER && (
        <>
          <Box marginBottom={1}>
            <Text>
              Enter the linter used in this project (e.g., eslint, ruff)
            </Text>
          </Box>
          <Box marginBottom={1}>
            <TextInput
              label="Linter"
              value={linterBuffer}
              onValueChange={setLinterBuffer}
              cursorPosition={linterCursor}
              onCursorChange={setLinterCursor}
              onSubmit={handleLinterSubmit}
              isActive={true}
              multiline={false}
              placeholder="eslint"
            />
          </Box>
        </>
      )}

      {step === WizardStep.GENERATING && (
        <>
          {/* Status message */}
          <Box marginBottom={1}>
            <Text>
              Creating your project configuration file
            </Text>
          </Box>
        </>
      )}

      {step === WizardStep.COMPLETED && (
        <>
          {error ? (
            <>
              <Text {...theme.danger} bold>Could not create ALLY.md</Text>
              <Text {...theme.danger}>{error}</Text>
            </>
          ) : (
            <>
              <Box marginBottom={1}><Text>{GLYPHS.done} Created {displayPath(getProjectInstructionsFile())}</Text></Box>

              {/* Configuration details */}
              <Box marginBottom={1} flexDirection="column">
                <Text dimColor>{GLYPHS.bullet} Project: {projectName}</Text>
                <Text dimColor>{GLYPHS.bullet} Language: {language}</Text>
                {setupCommands.length > 0 && (
                  <Text dimColor>{GLYPHS.bullet} Setup commands: {setupCommands.length}</Text>
                )}
                {buildCommands.length > 0 && (
                  <Text dimColor>{GLYPHS.bullet} Build commands: {buildCommands.length}</Text>
                )}
                {testCommands.length > 0 && (
                  <Text dimColor>{GLYPHS.bullet} Test commands: {testCommands.length}</Text>
                )}
              </Box>

              {/* Next steps */}
              <Box marginBottom={1} flexDirection="column">
                <Text dimColor>You can:</Text>
                <Text dimColor>{'  '}{GLYPHS.bullet} Edit ALLY.md manually for more details</Text>
                <Text dimColor>{'  '}{GLYPHS.bullet} Regenerate with /project init</Text>
                <Text dimColor>{'  '}{GLYPHS.bullet} View with /project view</Text>
              </Box>
            </>
          )}
        </>
      )}
        </Box>
    </InteractiveSurface>
  );
};
