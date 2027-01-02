import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SERVER_DIR = path.join(REPO_ROOT, 'src', 'server');

/**
 * Explicit allow-list of files permitted to invoke `enqueueEmail` or `enqueueEmailInTx`
 * directly (`ADR 0048 §2.4`, `S2-09a`).
 *
 * Every client-facing email MUST go through `enqueueClientEmailWithCorrespondenceInTx` in
 * `src/server/correspondenceServices.ts` so its permanent correspondence log entry is written
 * in the same PostgreSQL transaction. Only internal notification delivery routes are exempt.
 */
const ALLOWED_DIRECT_ENQUEUE_CALLERS = new Map<string, readonly string[] | 'ALL'>([
  ['src/server/correspondenceServices.ts', 'ALL'],
  ['src/server/notificationDeliveryServices.ts', 'ALL'],
  ['src/server/services.ts', ['executeNotificationDigestsForTenant']],
]);

const ENQUEUE_METHOD_NAMES = new Set(['enqueueEmail', 'enqueueEmailInTx']);

function normalizeRelPath(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, '/');
}

function collectServerSourceFiles(dirAbs: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...collectServerSourceFiles(full));
    } else if (
      entry.isFile() &&
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|spec|d)\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

function enclosingFunctionName(node: ts.Node): string | null {
  let curr: ts.Node | undefined = node.parent;
  while (curr) {
    if (ts.isFunctionDeclaration(curr) && curr.name) {
      return curr.name.text;
    }
    if (
      ts.isVariableDeclaration(curr) &&
      ts.isIdentifier(curr.name) &&
      curr.initializer &&
      (ts.isArrowFunction(curr.initializer) ||
        ts.isFunctionExpression(curr.initializer))
    ) {
      return curr.name.text;
    }
    curr = curr.parent;
  }
  return null;
}

describe('S2-09a AST guard: all client-facing emails must use enqueueClientEmailWithCorrespondenceInTx', () => {
  it('blocks direct enqueueEmail / enqueueEmailInTx calls outside correspondenceServices.ts and internal notification routes', () => {
    const violations: string[] = [];

    for (const filePath of collectServerSourceFiles(SERVER_DIR)) {
      const rel = normalizeRelPath(filePath);
      const sourceText = fs.readFileSync(filePath, 'utf8');
      const sourceFile = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      );

      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          let methodName: string | null = null;
          if (ts.isPropertyAccessExpression(node.expression)) {
            methodName = node.expression.name.text;
          } else if (ts.isIdentifier(node.expression)) {
            methodName = node.expression.text;
          }

          if (methodName && ENQUEUE_METHOD_NAMES.has(methodName)) {
            const rule = ALLOWED_DIRECT_ENQUEUE_CALLERS.get(rel);
            const fnName = enclosingFunctionName(node) ?? '<top-level>';
            const allowed =
              rule === 'ALL' || (Array.isArray(rule) && rule.includes(fnName));
            if (!allowed) {
              const { line } = sourceFile.getLineAndCharacterOfPosition(
                node.getStart(sourceFile),
              );
              violations.push(`${rel}:${line + 1} (${fnName}) calls ${methodName}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };

      visit(sourceFile);
    }

    expect(
      violations,
      `Direct enqueueEmail* calls found outside correspondenceServices.ts / internal notification routes:\n${violations.join('\n')}`,
    ).toEqual([]);
  });
});
