/** The surface the user opened. */
import React, { useState } from 'react';
import type { Config } from '@shared/index.js';
import type { OpenRequest } from '../pages/page.js';
import type { PageHost } from '../pages/pageStack.js';
import { PageView } from '../pages/PageView.js';
import { surfacePages } from '../surfaces/index.js';
import type { SurfaceContext } from '../surfaces/context.js';

export interface SurfaceViewProps extends PageHost {
  request: OpenRequest;
  context: SurfaceContext;
  config?: Partial<Config>;
}

export function SurfaceView({ request, context, config, ...host }: SurfaceViewProps) {
  const [sources] = useState(() => surfacePages(request, context));
  return <PageView sources={sources} config={config} {...host}/>;
}
