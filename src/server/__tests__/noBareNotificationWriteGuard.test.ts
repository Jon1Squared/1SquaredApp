import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCAN_DIRS = [path.join(REPO_ROOT, 'src'), path.join(REPO_ROOT, 'core', 'src')];
const FORBIDDEN_CALL_NAMES = new Set([
  'putNotification',
  'putNotifications',
  'upsertNotificationInTx',
]);
const ALLOWED_FILES = new Set([
  'core/src/tenancy/taskWorkflowRepository.ts',
  'src/server/storePostgresImport.ts',
  'src/server/notificationDeliveryServices.ts',
]);

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      walkTsFiles(full, out);
      continue;
    }
    if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx') &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

describe('S2-01: No bare notification write guard', () => {
  it('allows putNotification / putNotifications / upsertNotificationInTx only in approved modules', () => {
    const violations: string[] = [];
    for (const dir of SCAN_DIRS) {
      for (const filePath of walkTsFiles(dir)) {
        const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, '/');
        if (ALLOWED_FILES.has(rel)) continue;
        const source = fs.readFileSync(filePath, 'utf8');
        if (
          !source.includes('putNotification') &&
          !source.includes('upsertNotificationInTx')
        ) {
          continue;
        }
        const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node): void => {
          if (ts.isCallExpression(node)) {
            let calledName: string | null = null;
            if (ts.isPropertyAccessExpression(node.expression)) {
              calledName = node.expression.name.text;
            } else if (ts.isIdentifier(node.expression)) {
              calledName = node.expression.text;
            }
            if (calledName && FORBIDDEN_CALL_NAMES.has(calledName)) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              violations.push(`${rel}:${line} calls ${calledName}(...)`);
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }
    }

    expect(
      violations,
      `Bare notification writes bypass email/Teams outbox delivery. Use enqueueNotificationInTx / pushNotification from src/server/notificationDeliveryServices.ts:\n${violations.join('\n')}`,
    ).toEqual([]);
  });
});
