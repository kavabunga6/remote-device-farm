import { Icon } from './icons';
import './AdminSearch.css';

type Props = {
  className?: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
} & ({ label: string; id?: never } | { id: string; label?: never });

export function AdminSearch({ className, label, id, placeholder, value, onChange }: Props) {
  // A field with a visible, external label already has an accessible name.
  const Wrapper = id ? 'span' : 'label';
  return <Wrapper className={className ? 'admin-search ' + className : 'admin-search'}>
    <Icon name="search" size={17}/>
    <input id={id} type="search" aria-label={label} placeholder={placeholder}
      value={value} onChange={event => onChange(event.target.value)}/>
  </Wrapper>;
}
