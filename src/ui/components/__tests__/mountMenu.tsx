import React from 'react';
import { KeyScope } from '../../keys/KeyRouter.js';
import { mount as mountElement } from './helpers/keys.js';

/** Render a surface the way the app does: with its text fields in the surface scope. */
export const mount = (element: React.ReactElement, geometry?: { columns: number; rows: number }) =>
  mountElement(<KeyScope scope="surface">{element}</KeyScope>, geometry);
