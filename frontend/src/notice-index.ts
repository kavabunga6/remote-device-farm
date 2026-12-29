export type Params = Record<string, string | number | boolean | null | undefined>;
type Notice<Key> = { key: Key; params: Params };
type Template<Key> = { key: Key; parts: string[]; weight: number };

const MAX_HISTORY = 5000;
const MAX_TEMPLATE_INPUT = 2000;
const PREFIX_LENGTH = 3;
const trailing = /[\s.]/;

// A failed match against a long run of dots in device logs must take linear time.
function withoutEnding(text: string): string {
  let end = text.length;
  while (end && trailing.test(text[end - 1])) end--;
  return end === text.length ? text : text.slice(0, end);
}

function matchTemplate(value: string, parts: string[]): Params | undefined {
  if (!value.startsWith(parts[0])) return undefined;
  let cursor = parts[0].length;
  const params: Params = Object.create(null);
  for (let index = 1; index < parts.length; index += 2) {
    const delimiter = parts[index + 1];
    const end = delimiter ? value.indexOf(delimiter, cursor) : value.length;
    if (end < 0) return undefined;
    const name = parts[index].slice(1, -1);
    const parameter = value.slice(cursor, end);
    if (name in params && params[name] !== parameter) return undefined;
    params[name] = parameter;
    cursor = end + delimiter.length;
  }
  return cursor === value.length ? params : undefined;
}

/** Recognize stored UI notices in any loaded language without translating arbitrary device output. */
export class NoticeIndex<Key extends string> {
  private readonly rendered = new Map<string, Notice<Key>>();
  private readonly exact = new Map<string, Key>();
  private readonly byPrefix = new Map<string, Template<Key>[]>();

  add(copy: Record<Key, string>): void {
    const touched = new Set<Template<Key>[]>();
    for (const key of Object.keys(copy) as Key[]) {
      const value = copy[key];
      const parts = value.split(/(\{\w+\})/g);
      if (parts.length === 1) {
        this.exact.set(value, key);
        this.exact.set(withoutEnding(value), key);
        continue;
      }
      // A template needs a literal prefix and delimiters between consecutive parameters.
      if (parts[0].length < PREFIX_LENGTH || parts.slice(1, -1).includes('')) continue;
      const prefix = parts[0].slice(0, PREFIX_LENGTH);
      const group = this.byPrefix.get(prefix) ?? [];
      if (group.length === 0) this.byPrefix.set(prefix, group);
      const weight = parts.reduce((sum, part, index) => index % 2 ? sum : sum + part.length, 0);
      group.push({ key, parts, weight });
      touched.add(group);
    }
    // Preserve insertion order on ties when another language is loaded.
    for (const group of touched) group.sort((left, right) => right.weight - left.weight);
  }

  remember(value: string, key: Key, params: Params): void {
    if (this.rendered.size >= MAX_HISTORY && !this.rendered.has(value)) {
      this.rendered.delete(this.rendered.keys().next().value!);
    }
    this.rendered.set(value, { key, params: { ...params } });
  }

  resolve(value: string): Notice<Key> | undefined {
    const saved = this.rendered.get(value);
    if (saved) return saved;
    const key = this.exact.get(value) ?? this.exact.get(withoutEnding(value));
    if (key !== undefined) return { key, params: {} };
    if (value.length > MAX_TEMPLATE_INPUT) return undefined;
    const group = this.byPrefix.get(value.slice(0, PREFIX_LENGTH));
    if (!group) return undefined;
    for (const template of group) {
      const params = matchTemplate(value, template.parts);
      if (params) return { key: template.key, params };
    }
    return undefined;
  }
}
