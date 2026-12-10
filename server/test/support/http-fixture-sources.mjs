import ts from 'typescript';

/** Locate direct fetch-backed HTTP fixtures that bypass the bound-listener probe. */
export function unprobedHttpListeners(source) {
  const tree = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
  const lines = source.split(/\r?\n/);
  const listeners = [];
  let http = false;
  let fetch = false;
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && ['node:http', 'node:https', 'http', 'https'].includes(node.moduleSpecifier.text)) http = true;
    if (ts.isCallExpression(node)) {
      const call = node.expression;
      if ((ts.isIdentifier(call) && call.text === 'fetch')
        || (ts.isPropertyAccessExpression(call) && call.name.text === 'fetch')) fetch = true;
      if (ts.isPropertyAccessExpression(call) && call.name.text === 'listen'
        && node.arguments[0] && ts.isNumericLiteral(node.arguments[0]) && Number(node.arguments[0].text) === 0) {
        const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line;
        // Mixed-client fixtures can retain origins used exclusively by node:http.
        // The exception must be attached to this listener, not to the whole file.
        if (!(lines[line - 1] || '').includes('node-http-only')) listeners.push(line + 1);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return http && fetch ? listeners : [];
}
