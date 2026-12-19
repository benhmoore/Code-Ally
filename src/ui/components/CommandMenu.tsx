import React from 'react';
import type { CommandHandler } from '@agent/CommandHandler.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { CommandMenuRequest } from '../hooks/useModalState.js';
import { CatalogCommandMenu } from './CatalogCommandMenu.js';
import { ConfigMenu } from './ConfigMenu.js';
import { helpPage } from './helpPage.js';
import { ListCommandMenu } from './ListCommandMenu.js';
import { ManagementMenu } from './ManagementMenu.js';

interface Props {
  request: CommandMenuRequest;
  registry: ServiceRegistry;
  handler?: CommandHandler | null;
  child?: boolean;
  runCommand?: (input: string) => Promise<void>;
  onClose: () => void;
}

export function CommandMenu({ request, registry, handler, child, onClose, runCommand }: Props) {
  const launch = (input: string) => {
    onClose();
    void runCommand?.(input);
  };
  switch (request.menu) {
    case 'confirm':
      return <ManagementMenu onClose={onClose} root={() => ({
        title: 'Confirm command',
        body: request.description,
        rows: [
          { id: 'cancel', label: 'Cancel', back: true },
          { id: 'confirm', label: 'Confirm', danger: true, run: async () => {
            onClose();
            await request.accept();
            return '';
          } },
        ],
      })}/>;
    case 'help':
      return <ManagementMenu root={() => helpPage(child, handler?.registry)} onClose={onClose}/>;
    case 'config':
      return <ConfigMenu registry={registry} onClose={onClose} launch={launch}/>;
    case 'run':
    case 'task':
    case 'todo':
    case 'memory':
    case 'schedule':
      return <ListCommandMenu menu={request.menu} registry={registry} onClose={onClose}/>;
    default:
      return <CatalogCommandMenu menu={request.menu} registry={registry} onClose={onClose}
        execute={args => launch(['/' + request.menu, ...args].join(' '))}/>;
  }
}
