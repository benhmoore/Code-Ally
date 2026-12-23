import eslint from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';

const ONE_KEY_LISTENER = {
  name: 'ink',
  importNames: ['useInput', 'usePaste'],
  message: 'A second listener gives a key two owners. Use useKeys from src/ui/keys/KeyRouter.tsx.',
};

const NO_INTERFACE = {
  regex: '^(@ui|(\\.{1,2}/)+ui)/',
  message: 'The interface depends on the core, never the other way round. Put what both need in src/utils, src/config or src/types.',
};

export default [
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**'],
  },
  eslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2023,
        sourceType: 'module',
      },
      globals: {
        Buffer: 'readonly',
        NodeJS: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        clearInterval: 'readonly',
        clearTimeout: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        global: 'readonly',
        process: 'readonly',
        setImmediate: 'readonly',
        setInterval: 'readonly',
        setTimeout: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
      'react-hooks': reactHooks,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      'no-constant-condition': ['error', { checkLoops: false }],
      'no-case-declarations': 'warn',
      'no-control-regex': 'off',
      'no-empty': 'warn',
      'no-regex-spaces': 'warn',
      'no-undef': 'off',
      'no-useless-catch': 'warn',
      'no-useless-escape': 'warn',
      'no-unused-vars': 'off',
      'prefer-const': 'warn',
      'react-hooks/exhaustive-deps': 'warn',
      'react-hooks/rules-of-hooks': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/ui/keys/KeyRouter.tsx'],
    rules: {
      'no-restricted-imports': ['error', { paths: [ONE_KEY_LISTENER] }],
    },
  },
  {
    // What starts the interface is the one place that knows it.
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/ui/**', 'src/cli/interactive.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [ONE_KEY_LISTENER], patterns: [NO_INTERFACE] }],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/ui/theme/**', 'src/utils/terminal*.ts', 'src/utils/format.ts', '**/__tests__/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: ['JSXAttribute[name.name=', 'Property[key.name=']
            .map(owner => owner + '/^(color|backgroundColor|borderColor)$/] Literal[raw=/^["\']/]').join(', '),
          message: 'Colors follow the terminal and can be off. Use a role from useTheme() in src/ui/theme.',
        },
        {
          selector: ['Literal[value=', 'TemplateElement[value.cooked=']
            .map(text => text + '/\\x1b\\[[0-9;]*m/]').join(', '),
          message: 'Text styles belong to src/ui/theme and src/utils/terminal.ts, which know when colors are off.',
        },
        {
          selector: ['JSXAttribute[name.name=', 'Property[key.name='].map(owner => owner + '"dimColor"]').join(', '),
          message: 'Secondary text has a role: muted, from useTheme() in src/ui/theme.',
        },
        {
          selector: ['Literal[value=', 'TemplateElement[value.cooked=', 'JSXText[value=']
            .map(text => text + '/ · /]').join(', '),
          message: 'Put facts beside each other with joined() or SEPARATOR from src/utils/format.ts.',
        },
      ],
    },
  },
  prettier,
];
