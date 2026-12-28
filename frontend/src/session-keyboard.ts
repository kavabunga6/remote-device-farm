import type { ClipboardEvent, KeyboardEvent } from 'react';

const keys: Readonly<Record<string, number>> = {
  Escape: 4, Backspace: 67, Delete: 112, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
};

type SendInput = (input: Record<string, unknown>) => boolean;

// Bind only to the focusable device surface. Browser shortcuts, Tab focus
// traversal, the Desk escape action and local text fields remain local.
export function sessionKeyboard(send: SendInput, ready: boolean, desk: boolean, tv: boolean) {
  const deviceKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!ready || event.defaultPrevented || event.nativeEvent?.isComposing || event.keyCode === 229 ||
        (desk && event.key === 'Escape') || event.metaKey ||
        ((event.ctrlKey || event.altKey) && !event.getModifierState?.('AltGraph'))) return;
    const { key } = event;
    const keyCode = key === 'Enter' ? (tv ? 23 : 66) : keys[key];
    if (typeof keyCode === 'number') {
      event.preventDefault();
      send({ kind: 'key', keyCode });
    } else if (/^[^\p{Cc}\p{Cs}]$/u.test(key)) {
      event.preventDefault();
      send({ kind: 'text', text: key });
    }
  };

  const devicePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!ready || event.defaultPrevented) return;
    const text = event.clipboardData.getData('text/plain');
    if (!text || text.length > 1000 || /[\r\n\0\p{Cs}]/u.test(text)) return;
    event.preventDefault();
    send({ kind: 'text', text });
  };
  return { deviceKeyDown, devicePaste };
}
