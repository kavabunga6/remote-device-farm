export type InspectedElement = {
  index: number; depth: number; parent: number; type: string; name: string; label: string;
  rect: string; children: boolean; uniqueName: boolean; xpath: string;
};

function xpathLiteral(s: string) {
  if (!s.includes("'")) return "'" + s + "'";
  if (!s.includes('"')) return '"' + s + '"';
  return 'concat(' + s.split("'").map(part => "'" + part + "'").join(', "\'", ') + ')';
}

export function inspectElements(xml: string): InspectedElement[] {
  if (xml.length > 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Invalid source');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid source');
  const result: InspectedElement[] = [], names = new Map<string, number>();
  const types = new Map<string, number>(), expressions = new Map<string, number>();
  const indices = new Map<Element, number>();
  for (const element of Array.from(doc.getElementsByTagName('*'))) {
    if (!/^XCUIElementType[A-Za-z0-9]+$/.test(element.tagName)) continue;
    if (result.length >= 10000) throw new Error('Snapshot too large');
    const type = element.tagName;
    const name = element.getAttribute('name') ?? '', label = element.getAttribute('label') ?? '';
    const ordinal = (types.get(type) ?? 0) + 1;
    types.set(type, ordinal);
    let path = '//' + type;
    let position = ordinal;
    if (name) {
      names.set(name, (names.get(name) ?? 0) + 1);
      path += '[@name=' + xpathLiteral(name) + ']';
      position = (expressions.get(path) ?? 0) + 1;
      expressions.set(path, position);
    }
    const parent = element.parentElement ? indices.get(element.parentElement) ?? -1 : -1;
    const depth = parent < 0 ? 0 : result[parent].depth + 1;
    if (parent >= 0) result[parent].children = true;
    const coords = ['x','y','width','height'].map(k => element.getAttribute(k));
    indices.set(element, result.length);
    result.push({ index: result.length, depth, parent, type, name, label, children: false, uniqueName: false,
      rect: coords.every(v => v !== null) ? coords.join(', ') : '', xpath: '(' + path + ')[' + position + ']' });
  }
  for (const node of result) node.uniqueName = Boolean(node.name && names.get(node.name) === 1);
  return result;
}
