/** Where a message is written: the text, its history, its suggestions and the keys that send it. */
import React, { useMemo, useRef } from 'react';
import { Box, useBoxMetrics, type DOMElement } from 'ink';
import type { Agent } from '@agent/Agent.js';
import { IMAGE_PREVIEW } from '@config/constants.js';
import type { CommandHistory } from '@services/CommandHistory.js';
import type { CompletionProvider } from '@services/CompletionProvider.js';
import { attachDroppedImages, imageTokenSpans } from '@services/ImageAttachments.js';
import type { PermissionMode } from '../../security/PermissionMode.js';
import { useBottomLayout } from '../components/BottomAlignedLayout.js';
import { ImageStrip } from '../components/ImageStrip.js';
import { useTerminalDimensions } from '../contexts/TerminalContext.js';
import { useAttachedImages } from '../hooks/useAttachedImages.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { useKeyGuard, useKeys } from '../keys/KeyRouter.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { CompletionList } from './CompletionList.js';
import { useDraft, type Drafts } from './drafts.js';
import { EMPTY_EDITOR, type EditorState } from './editor.js';
import { parsePrompt, type ParsedPrompt } from '@utils/parsePrompt.js';
import type { SubmitIntent } from './submit.js';
import { TextInput } from './TextInput.js';
import { useCompletions } from './useCompletions.js';
import { usePromptHistory } from './usePromptHistory.js';

/** Short terminals omit the rows framing the draft. */
const FRAME_ROWS = 14;
/** The status and the footer around the prompt, the end of the conversation, and the last row of the terminal. */
const ROWS_AROUND = 7;

export interface ComposerProps {
  draft: EditorState;
  onDraftChange: (next: EditorState) => void;
  /** Send a prompt. False when it could not be sent, so that it stays here. */
  onSubmit: (intent: SubmitIntent, prompt: ParsedPrompt) => boolean;
  /** Enter on an empty prompt. */
  onEmptySubmit?: () => void;
  /** Down from an empty prompt. */
  onOpenFleet?: () => void;
  history?: CommandHistory;
  completions?: CompletionProvider;
  /** Its messages say which image numbers are taken. */
  agent?: Agent;
  /** The conversation is one of a delegated agent. */
  child?: boolean;
  /** The agent has finished, so there is nobody to write to. What was being written stays. */
  finished?: boolean;
  /** The keys are elsewhere for now; text still ends up here. */
  focused?: boolean;
  /** Preview only. Browsing the queue does not put a second copy in the draft. */
  queuedPreview?: string;
  permissionMode?: PermissionMode;
  /** The draft was put here, by a rewind, and is not edited yet. */
  inserted?: boolean;
}

/** The composer with the draft of a conversation. */
export function DraftComposer({ drafts, conversationId, onWrite, ...props }: Omit<ComposerProps, 'draft' | 'onDraftChange' | 'inserted'> & {
  drafts: Drafts;
  conversationId: string;
  onWrite: () => void;
}) {
  return <Composer {...props} draft={useDraft(drafts, conversationId)} inserted={drafts.isInserted(conversationId)}
    onDraftChange={next => {
      onWrite();
      drafts.set(conversationId, next);
    }}/>;
}

export function Composer({
  draft, onDraftChange, onSubmit, onEmptySubmit, onOpenFleet, history, completions, agent,
  child = false, finished = false, focused = true, queuedPreview, permissionMode = 'manual', inserted = false,
}: ComposerProps) {
  const theme = useTheme();
  const layout = useBottomLayout();
  const rows = useTerminalRows();
  const { innerWidth } = useTerminalDimensions();
  const input = useRef<DOMElement>(null);
  const { height: inputRows } = useBoxMetrics(input);
  const attachedImages = useAttachedImages(draft.text);
  // Looking for mentions reads the disk, and a reply streaming in renders the prompt again and again.
  const { mode } = useMemo(() => parsePrompt(draft.text), [draft.text]);

  const recall = usePromptHistory(history, draft, onDraftChange);
  const submit = (intent: SubmitIntent, text = draft.text): void => {
    const prompt = parsePrompt(text);
    if (!text.trim()) {
      onEmptySubmit?.();
      return;
    }
    if (!onSubmit(intent, prompt)) return;
    layout?.transcript.current?.followLatest();
    onDraftChange(recall.leave() ?? { ...EMPTY_EDITOR, kill: draft.kill });
    menu.close();
  };
  const menu = useCompletions({
    provider: completions, draft, child, enabled: !recall.untouched && !finished,
    onChange: onDraftChange, onSend: text => submit('send', text),
  });

  // Ahead of the editor.
  useKeyGuard('composer', action => {
    switch (action) {
      case 'backgroundAndSend': submit('background-and-send'); return true;
      case 'queue': submit('queue'); return true;
      case 'complete': void menu.load(); return true;
      // The arrows go on through the history until the recalled prompt is edited.
      case 'up': if (recall.untouched) recall.older(); return recall.untouched;
      case 'down': return recall.untouched && recall.newer();
      default: return false;
    }
  });
  // Behind it: the arrows arrive here from the first and the last row.
  useKeys('composer', action => {
    if (action === 'up') {
      // An earlier prompt has nobody to go to.
      if (!finished) recall.older();
      return true;
    }
    if (action !== 'down') return false;
    if (!recall.newer() && !draft.text) onOpenFleet?.();
    return true;
  });

  const paste = (text: string): string | undefined => {
    // A shell command needs the path itself.
    if (mode === 'shell') return undefined;
    return attachDroppedImages(text, [draft.text, ...(agent?.getMessages() ?? []).map(message => message.content)]);
  };

  // Unrestricted approval stays visible whatever is being typed.
  const tone = permissionMode === 'allow-all' ? theme.danger
    : inserted ? theme.accent
      : mode === 'shell' ? theme.info : undefined;

  const framed = rows >= FRAME_ROWS;
  if (finished && !draft.text) return null;
  return (
    <Box flexDirection="column" width="100%">
      {/* Above the text that names them, aligned with it in the editor */}
      {rows >= IMAGE_PREVIEW.MIN_PROMPT_TERMINAL_ROWS && (
        <ImageStrip expandable={false} images={attachedImages} width={innerWidth} paddingLeft={3} marginTop={1}/>
      )}
      <Box ref={input} paddingLeft={1} borderStyle={framed ? 'single' : undefined}
        borderLeft={false} borderRight={false} borderDimColor>
        <TextInput
          value={draft}
          onChange={onDraftChange}
          onSubmit={() => submit('send')}
          transformPaste={paste}
          atoms={imageTokenSpans}
          showCursor={focused}
          multiline
          placeholder={queuedPreview?.replace(/\s+/g, ' ') ?? 'Type a message…'}
          tone={tone}
          maxVisibleRows={Math.max(1, Math.floor(rows / 3))}
          showPrompt
        />
      </Box>
      {menu.menu && <CompletionList menu={menu.menu} room={rows - inputRows - ROWS_AROUND}/>}
    </Box>
  );
}
