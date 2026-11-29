import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');

const TARGET_SYMBOL = 'NO_BARRIERS_SYSTEM_CONTEXT';

/**
 * Files excluded because they define or re-export the internal system symbol itself.
 */
const DEFINING_FILES = new Set([
  path.posix.join('core', 'src', 'domain', 'rbac', 'barriers.ts'),
  path.posix.join('core', 'src', 'domain', 'rbac', 'index.ts'),
]);

/**
 * Strictly bounded production call sites permitted to reference `NO_BARRIERS_SYSTEM_CONTEXT`
 * (ADR 0044 / S1-09a #1-#42). Adding any new caller requires explicit plan/security review.
 */
export const ALLOWED_NO_BARRIERS_SYSTEM_CONTEXT_FILES = new Set([
  'src/server/storePostgresImport.ts',
]);

export interface SystemBarrierContextFinding {
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
}

function normalizeRelPath(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, '/');
}

function isProductionSourceFile(absPath: string, entryName: string): boolean {
  if (!/\.(ts|tsx)$/.test(entryName) || /\.d\.ts$/.test(entryName)) {
    return false;
  }
  if (/\.test\.(ts|tsx)$/.test(entryName) || /\.spec\.(ts|tsx)$/.test(entryName)) {
    return false;
  }
  const rel = normalizeRelPath(absPath);
  if (
    rel.includes('/__tests__/') ||
    rel.includes('/tests/') ||
    rel.startsWith('src/seed/')
  ) {
    return false;
  }
  return true;
}

function walkProductionSourceFiles(dirAbs: string): string[] {
  if (!fs.existsSync(dirAbs)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.next' ||
        entry.name === '.git' ||
        entry.name === '__tests__'
      ) {
        continue;
      }
      out.push(...walkProductionSourceFiles(full));
    } else if (entry.isFile() && isProductionSourceFile(full, entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

export function scanSourceTextForNoBarriersSystemContext(
  relPath: string,
  sourceText: string,
): SystemBarrierContextFinding[] {
  if (DEFINING_FILES.has(relPath)) return [];
  if (!sourceText.includes(TARGET_SYMBOL)) return [];

  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    relPath.endsWith('.tsx') ? ts.ScriptTarget.Latest : ts.ScriptTarget.Latest,
    true,
    relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const findings: SystemBarrierContextFinding[] = [];
  const lines = sourceText.split(/\r?\n/);

  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && node.text === TARGET_SYMBOL) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      findings.push({
        file: relPath,
        line: line + 1,
        snippet: (lines[line] ?? '').trim(),
      });
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return findings;
}

describe('S1-09a R885/R886 AST guard: NO_BARRIERS_SYSTEM_CONTEXT production restriction', () => {
  it('flags synthetic unapproved usage or import in production code', () => {
    const unapprovedImport = scanSourceTextForNoBarriersSystemContext(
      'src/server/fakeHandler.ts',
      "import { NO_BARRIERS_SYSTEM_CONTEXT } from '@platform/core';\nconst x = NO_BARRIERS_SYSTEM_CONTEXT;",
    );
    expect(unapprovedImport.length).toBeGreaterThanOrEqual(2);
    expect(unapprovedImport[0]?.file).toBe('src/server/fakeHandler.ts');

    const commentOnly = scanSourceTextForNoBarriersSystemContext(
      'src/server/commentOnly.ts',
      '// Never use NO_BARRIERS_SYSTEM_CONTEXT in request handlers.',
    );
    expect(commentOnly).toEqual([]);
  });

  it('allows NO_BARRIERS_SYSTEM_CONTEXT only in explicitly allow-listed non-request files', () => {
    const files = [
      ...walkProductionSourceFiles(path.join(REPO_ROOT, 'core', 'src')),
      ...walkProductionSourceFiles(path.join(REPO_ROOT, 'src')),
    ];
    expect(files.length).toBeGreaterThan(20);

    const violations: SystemBarrierContextFinding[] = [];
    const seenAllowed = new Set<string>();

    for (const absPath of files) {
      const rel = normalizeRelPath(absPath);
      const sourceText = fs.readFileSync(absPath, 'utf8');
      const hits = scanSourceTextForNoBarriersSystemContext(rel, sourceText);
      if (hits.length === 0) continue;
      if (ALLOWED_NO_BARRIERS_SYSTEM_CONTEXT_FILES.has(rel)) {
        seenAllowed.add(rel);
      } else {
        violations.push(...hits);
      }
    }

    expect(
      violations,
      `Disallowed references to NO_BARRIERS_SYSTEM_CONTEXT found:\n${violations
        .map((v) => `${v.file}:${v.line}: ${v.snippet}`)
        .join('\n')}`,
    ).toEqual([]);
    expect(seenAllowed).toEqual(ALLOWED_NO_BARRIERS_SYSTEM_CONTEXT_FILES);
  });
});
