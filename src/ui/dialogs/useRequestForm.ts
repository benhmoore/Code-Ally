/** What is entered in a request of an agent so far, and how someone gets out of it without losing that by accident. */
import { useRef, useState } from 'react';
import { isChanged, proceed, startForm, stepBack, valuesOf, type FormDraft } from '../pages/formState.js';
import type { Field, Values } from '../pages/page.js';

export interface RequestForm {
  draft: FormDraft;
  change: (change: (draft: FormDraft) => FormDraft) => void;
  /** Go on to the next question, or give the answers after the last one. */
  submit: () => void;
  /** One step back. From the first step it leaves the request, and asks before that loses anything. */
  back: () => void;
  /** Whether there is a step to go back to. */
  hasBack: boolean;
  /** What Esc would lose is asked about now. */
  leaving: boolean;
  stay: () => void;
}

export function useRequestForm(fields: readonly Field[], onSubmit: (values: Values) => void, onLeave: () => void): RequestForm {
  const [draft, setDraft] = useState(() => startForm(fields));
  const [leaving, setLeaving] = useState(false);
  // A click both changes and submits before the next render.
  const latest = useRef(draft);
  const write = (next: FormDraft) => {
    latest.current = next;
    setDraft(next);
  };
  const stepFrom = (from: FormDraft) => stepBack({ fields, layout: 'steps' }, from);
  return {
    draft,
    change: change => write(change(latest.current)),
    submit: () => {
      const { draft: checked, ready } = proceed(fields, latest.current);
      write(checked);
      if (ready) onSubmit(valuesOf(fields, checked));
    },
    back: () => {
      const step = stepFrom(latest.current);
      if (step) write(step);
      else if (isChanged(fields, latest.current)) setLeaving(true);
      else onLeave();
    },
    hasBack: stepFrom(draft) !== undefined,
    leaving,
    stay: () => setLeaving(false),
  };
}
