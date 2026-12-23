import React from 'react';
import { expect, it } from 'vitest';
import { stripAnsi } from '@utils/terminalText.js';
import { ErrorText } from '../ErrorText.js';
import { renderToString } from './helpers/keys.js';

it('marks a failure without colors, and keeps later lines behind the glyph', () => {
  expect(stripAnsi(renderToString(<ErrorText>{'Cannot connect\nto the server'}</ErrorText>)).split('\n').map(line => line.trimEnd()))
    .toEqual(['✕ Cannot connect', '  to the server']);
});
