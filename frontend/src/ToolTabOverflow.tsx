import { useEffect, useState, type RefObject } from 'react';
import { t } from './i18n';
import { SessionMenu } from './SessionMenu';
import type { WorkspaceToolTab } from './WorkspaceToolTabs';

/** Keep the native scrolling tablist and its keyboard and drag interactions intact. */
export function ToolTabOverflow({ strip, tabs, onSelect }: {
  strip: RefObject<HTMLDivElement | null>; tabs: WorkspaceToolTab[]; onSelect: (id: string) => void;
}) {
  const [outside, setOutside] = useState<string[]>([]);
  const signature = JSON.stringify(tabs);
  useEffect(() => {
    const row = strip.current;
    const list = row?.querySelector<HTMLElement>('[role=tablist]');
    if (!row || !list) return;
    const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>('[role=tab]'));
    const measure = () => {
      // Reserve the non-overlay scrollbar's height under the adjacent Desk controls.
      const scrollbar = list.offsetHeight - list.clientHeight;
      const extra = row.querySelector<HTMLElement>('.more-tools')?.offsetWidth ?? 0;
      const edge = list.getBoundingClientRect();
      const overflowing = list.scrollWidth > list.clientWidth + extra + 1;
      const hidden: string[] = [];
      for (const button of buttons) {
        const bounds = button.getBoundingClientRect();
        const cut = overflowing && (bounds.left < edge.left - 1 || bounds.right > edge.right + 1);
        button.toggleAttribute('data-cut', cut && bounds.width < edge.width);
        if (cut) hidden.push(button.id.slice('tool-tab-'.length));
      }
      row.style.setProperty('--tab-scrollbar', scrollbar + 'px');
      setOutside(prev => prev.join() === hidden.join() ? prev : hidden);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    buttons.forEach(button => observer.observe(button));
    list.addEventListener('scroll', measure);
    measure();
    return () => {
      observer.disconnect();
      list.removeEventListener('scroll', measure);
      row.style.removeProperty('--tab-scrollbar');
      buttons.forEach(button => button.removeAttribute('data-cut'));
    };
  }, [strip, signature]);
  if (!outside.length) return null;
  return <SessionMenu className="more-tools" label={t('session.moreTabs')} text={t('session.moreTabs')}>
    {tabs.filter(tab => outside.includes(tab.id)).map(tab =>
      <button key={tab.id} type="button" onClick={() => onSelect(tab.id)}>{tab.label}</button>)}
  </SessionMenu>;
}
