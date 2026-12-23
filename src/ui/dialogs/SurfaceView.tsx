/** The surface the user opened. Most are pages; the ones with several fields bring their own form. */
import React, { useState } from 'react';
import type { Config } from '@shared/index.js';
import { ProjectWizardView } from '../components/ProjectWizardView.js';
import { PromptEditor } from '../components/PromptEditor.js';
import { SetupWizardView } from '../components/SetupWizardView.js';
import type { SurfaceRequest } from '../pages/page.js';
import type { PageHost } from '../pages/pageStack.js';
import { PageView } from '../pages/PageView.js';
import { surfacePages } from '../surfaces/index.js';
import type { SurfaceContext } from '../surfaces/context.js';

export interface SurfaceViewProps extends PageHost {
  request: SurfaceRequest;
  context: SurfaceContext;
  config?: Partial<Config>;
}

export function SurfaceView({ request, context, config, ...host }: SurfaceViewProps) {
  const closeWith = (notice: string) => () => {
    host.close();
    host.notify(notice);
  };
  switch (request.kind) {
    case 'setup':
      return <SetupWizardView onComplete={closeWith('Settings saved')} onSkip={closeWith('Setup closed')}/>;
    case 'project':
      return <ProjectWizardView onComplete={closeWith('Created ALLY.md')} onSkip={closeWith('Project setup skipped')}/>;
    case 'promptEditor':
      return <PromptEditor {...request} library={context.registry.getRequired('prompt_library_manager')} {...host}/>;
    default:
      return <Pages request={request} context={context} config={config} {...host}/>;
  }
}

function Pages({ request, context, config, ...host }: SurfaceViewProps & { request: Parameters<typeof surfacePages>[0] }) {
  const [sources] = useState(() => surfacePages(request, context));
  return <PageView sources={sources} config={config} {...host}/>;
}
