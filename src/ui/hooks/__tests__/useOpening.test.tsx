import React, { useState } from 'react';
import { expect, it, vi } from 'vitest';
import type { SurfaceRequest } from '@shared/surface.js';
import { mount, settle } from '../../components/__tests__/helpers/keys.js';
import { useOpening } from '../useOpening.js';

const SETUP: SurfaceRequest = { kind: 'setup' };

function setup() {
  const onReady = vi.fn();
  const open = vi.fn();
  let close!: () => void;
  function View({ surface, isLoaded }: { surface?: SurfaceRequest; isLoaded: boolean }) {
    const [isCovered, cover] = useState(false);
    const [show] = useState(() => (request: SurfaceRequest) => { open(request); cover(true); });
    close = () => cover(false);
    useOpening({ surface, isLoaded, isCovered, open: show, onReady });
    return null;
  }
  const press = mount(<View isLoaded={false}/>);
  return {
    onReady, open,
    close: async () => { close(); await settle(); },
    show: async (props: React.ComponentProps<typeof View>) => { press.rerender(<View {...props}/>); await settle(); },
  };
}

it('is ready once everything is there, and says so once', async () => {
  const { onReady, show } = setup();
  await settle();
  expect(onReady).not.toHaveBeenCalled();
  await show({ isLoaded: true });
  await show({ isLoaded: false });
  await show({ isLoaded: true });
  expect(onReady).toHaveBeenCalledOnce();
});

it('waits until what the session opens with is closed', async () => {
  const { onReady, open, close, show } = setup();
  await show({ surface: SETUP, isLoaded: true });
  expect(open).toHaveBeenCalledExactlyOnceWith(SETUP);
  expect(onReady).not.toHaveBeenCalled();
  await close();
  expect(onReady).toHaveBeenCalledOnce();
});
