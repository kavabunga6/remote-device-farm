import { useState, type ReactNode } from 'react';
import { Icon } from './icons';
import './SettingsSection.css';

type Props = {
  headingId: string;
  title: string;
  level?: 'h2' | 'h3';
  className: string;
  children: ReactNode;
};

// Keep controls mounted so collapsing a group never drops edits. Reveal native
// validation failures synchronously, before the browser tries to focus a field.
export function SettingsSection({ headingId, title, level: Heading = 'h2', className, children }: Props) {
  const [open, setOpen] = useState(true);
  return <details className={'settings-disclosure ' + className} aria-labelledby={headingId} open={open}
    onToggle={event => setOpen(event.currentTarget.open)}
    onInvalidCapture={event => { event.currentTarget.open = true; }}>
    <summary>
      <Heading id={headingId}>{title}<Icon name="chevronDown" size={18}/></Heading>
    </summary>
    <div className="settings-disclosure-body">{children}</div>
  </details>;
}

export function revealSettingsField(field: HTMLElement | null) {
  const section = field?.closest<HTMLDetailsElement>('details.settings-disclosure');
  if (section) section.open = true;
  field?.focus();
}
