import { useEffect, useRef, type ClipboardEvent, type CompositionEvent, type FocusEvent, type KeyboardEvent } from 'react';
import { BROWSER_KEYS, type BrowserKey } from './browser-api';

type Job = { kind: 'text'; value: string } | { kind: 'key'; value: BrowserKey };
type Options = { enabled: boolean; healthy: () => boolean; text: (value: string, ready?: () => boolean) => Promise<void>;
  key: (value: BrowserKey, ready?: () => boolean) => Promise<void>; scope: string; deskActive: boolean };
const validText = (value: string) => value.length > 0 && [...value].length <= 1000 &&
  !/[\x00-\x09\x0b-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(value);
const freshState = (scope: string) => ({ scope, closed: false, epoch: 0, flight: false, composing: false,
  target: null as HTMLElement | null, jobs: [] as Job[] });

/** Props for the focused desktop button only; never a document-wide key listener. */
export function useBrowserKeyboard(options: Options) {
  const latest = useRef(options), context = useRef(freshState(options.scope));
  if (latest.current.enabled && !options.enabled) {
    context.current.epoch++; context.current.jobs = []; context.current.composing = false;
  }
  latest.current = options;
  if (context.current.scope !== options.scope) {
    context.current.closed = true; context.current.jobs = [];
    context.current = freshState(options.scope);
  }
  useEffect(() => {
    // Strict Effects replay creates a new generation rather than reviving old work.
    if (context.current.closed) context.current = freshState(options.scope);
    const state = context.current;
    return () => { state.closed = true; state.epoch++; state.jobs = []; };
  }, [options.scope]);

  const ready = (state: ReturnType<typeof freshState>, target: HTMLElement | null) => Boolean(!state.closed &&
    context.current === state && latest.current.enabled && document.visibilityState === 'visible' && latest.current.healthy() &&
    target?.isConnected && (document.activeElement === target || target.contains(document.activeElement)));
  const pump = (state: ReturnType<typeof freshState>) => {
    if (state.flight || !state.jobs.length) return;
    const target = state.target, epoch = state.epoch;
    if (!ready(state, target)) { state.jobs = []; return; }
    const job = state.jobs.shift()!; state.flight = true;
    void Promise.resolve().then(() => {
      if (state.epoch !== epoch || !ready(state, target)) return;
      const eligible = () => state.epoch === epoch && ready(state, target);
      return job.kind === 'text' ? latest.current.text(job.value, eligible) : latest.current.key(job.value, eligible);
    }).catch(() => { if (state.epoch === epoch) state.jobs = []; }).finally(() => { state.flight = false; pump(state); });
  };
  const accepts = (event: { currentTarget: HTMLElement; target: EventTarget }) => {
    const state = context.current;
    const editable = (event.target as Element)?.closest?.('input,textarea,select,[contenteditable=true],[contenteditable=""]');
    return !editable && ready(state, event.currentTarget);
  };
  const enqueue = (target: HTMLElement, job: Job) => {
    const state = context.current; state.target = target;
    const tail = state.jobs.at(-1);
    if (job.kind === 'text' && tail?.kind === 'text' && [...tail.value, ...job.value].length <= 1000) tail.value += job.value;
    else if (state.jobs.length < 32) state.jobs.push(job);
    pump(state);
  };
  const consume = (event: { preventDefault: () => void; stopPropagation: () => void }) => { event.preventDefault(); event.stopPropagation(); };
  return {
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (!accepts(event) || event.defaultPrevented || event.nativeEvent.isComposing || context.current.composing ||
          event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'Escape' && (latest.current.deskActive || document.fullscreenElement)) return;
      if (BROWSER_KEYS.includes(event.key as BrowserKey)) {
        if (event.shiftKey) return;
        consume(event); enqueue(event.currentTarget, { kind: 'key', value: event.key as BrowserKey });
      } else if ([...event.key].length === 1 && validText(event.key)) {
        consume(event); enqueue(event.currentTarget, { kind: 'text', value: event.key });
      }
    },
    onCompositionStart(event: CompositionEvent<HTMLElement>) { if (accepts(event)) context.current.composing = true; },
    onCompositionEnd(event: CompositionEvent<HTMLElement>) {
      context.current.composing = false;
      if (accepts(event) && typeof event.data === 'string' && validText(event.data)) {
        consume(event); enqueue(event.currentTarget, { kind: 'text', value: event.data });
      }
    },
    onPaste(event: ClipboardEvent<HTMLElement>) {
      if (!accepts(event)) return;
      const value = event.clipboardData.getData('text/plain');
      if (validText(value)) { consume(event); enqueue(event.currentTarget, { kind: 'text', value }); }
    },
    onBlur(event: FocusEvent<HTMLElement>) {
      if (event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
      const state = context.current; state.epoch++; state.jobs = []; state.composing = false; state.target = null;
    },
  };
}
