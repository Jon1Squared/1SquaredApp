import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  createViewerBarrierContextInternal,
  evaluateTargetBarrierAccess,
  NO_BARRIERS_SYSTEM_CONTEXT,
} from '@platform/core';

const REPO_ROOT = path.resolve(__dirname, '../../..');

const TARGET_SYMBOL = 'NO_BARRIERS_SYSTEM_CONTEXT';
const INTERNAL_CTOR_SYMBOL = 'createViewerBarrierContextInternal';

/**
 * Files excluded because they define or re-export the internal system symbols themselves.
 */
const DEFINING_FILES = new Set([
  path.posix.join('core', 'src', 'domain', 'rbac', 'barriers.ts'),
  path.posix.join('core', 'src', 'domain', 'rbac', 'index.ts'),
]);

const INTERNAL_CTOR_DEFINING_FILES = new Set([
  ...DEFINING_FILES,
  path.posix.join('core', 'src', 'index.ts'),
]);

/**
 * Strictly bounded production call sites permitted to reference `NO_BARRIERS_SYSTEM_CONTEXT`
 * (ADR 0044 / S1-09a #1-#42). Adding any new caller requires explicit plan/security review.
 */
export const ALLOWED_NO_BARRIERS_SYSTEM_CONTEXT_FILES = new Set([
  'src/server/storePostgresImport.ts',
]);

/**
 * Strictly bounded production files permitted to reference or invoke
 * `createViewerBarrierContextInternal` (`R912`): only `TenantInformationBarrierRepository`
 * and `buildPerPersonBarrierContextLookup` in `informationBarrierServices.ts`.
 */
export const ALLOWED_CREATE_VIEWER_BARRIER_CONTEXT_INTERNAL_FILES = new Set([
  'core/src/tenancy/informationBarrierRepository.ts',
  'src/server/informationBarrierServices.ts',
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

export function scanSourceTextForCreateViewerBarrierContextInternal(
  relPath: string,
  sourceText: string,
): {
  readonly references: SystemBarrierContextFinding[];
  readonly hostCallsOutsideLookupHelper: SystemBarrierContextFinding[];
} {
  if (INTERNAL_CTOR_DEFINING_FILES.has(relPath)) {
    return { references: [], hostCallsOutsideLookupHelper: [] };
  }
  if (!sourceText.includes(INTERNAL_CTOR_SYMBOL)) {
    return { references: [], hostCallsOutsideLookupHelper: [] };
  }

  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const references: SystemBarrierContextFinding[] = [];
  const hostCallsOutsideLookupHelper: SystemBarrierContextFinding[] = [];
  const lines = sourceText.split(/\r?\n/);

  function isInsideBuildPerPersonLookupHelper(node: ts.Node): boolean {
    let current: ts.Node | undefined = node.parent;
    while (current) {
      if (
        ts.isFunctionDeclaration(current) &&
        current.name?.text === 'buildPerPersonBarrierContextLookup'
      ) {
        return true;
      }
      current = current.parent;
    }
    return false;
  }

  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && node.text === INTERNAL_CTOR_SYMBOL) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      const finding: SystemBarrierContextFinding = {
        file: relPath,
        line: line + 1,
        snippet: (lines[line] ?? '').trim(),
      };
      references.push(finding);
      if (
        relPath === 'src/server/informationBarrierServices.ts' &&
        ts.isCallExpression(node.parent) &&
        node.parent.expression === node &&
        !isInsideBuildPerPersonLookupHelper(node.parent)
      ) {
        hostCallsOutsideLookupHelper.push(finding);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { references, hostCallsOutsideLookupHelper };
}

describe('S1-09a R885/R886/R912 AST guard: NO_BARRIERS_SYSTEM_CONTEXT & internal constructor restriction', () => {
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

    const unapprovedInternalCtor = scanSourceTextForCreateViewerBarrierContextInternal(
      'src/server/fakeHandler.ts',
      "import { createViewerBarrierContextInternal } from '@platform/core';\nconst ctx = createViewerBarrierContextInternal({ tenantId: 't1', viewerId: 'P-1' });",
    );
    expect(unapprovedInternalCtor.references.length).toBeGreaterThanOrEqual(2);

    const ctorCommentOnly = scanSourceTextForCreateViewerBarrierContextInternal(
      'src/server/commentOnly.ts',
      '// Never call createViewerBarrierContextInternal in route handlers.',
    );
    expect(ctorCommentOnly.references).toEqual([]);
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

  it('R912: restricts createViewerBarrierContextInternal to repository and buildPerPersonBarrierContextLookup and ignores forged isSystemNoBarriers', () => {
    const files = [
      ...walkProductionSourceFiles(path.join(REPO_ROOT, 'core', 'src')),
      ...walkProductionSourceFiles(path.join(REPO_ROOT, 'src')),
    ];
    const violations: SystemBarrierContextFinding[] = [];
    const outsideHelperCalls: SystemBarrierContextFinding[] = [];
    const seenAllowed = new Set<string>();

    for (const absPath of files) {
      const rel = normalizeRelPath(absPath);
      const sourceText = fs.readFileSync(absPath, 'utf8');
      const scan = scanSourceTextForCreateViewerBarrierContextInternal(rel, sourceText);
      outsideHelperCalls.push(...scan.hostCallsOutsideLookupHelper);
      if (scan.references.length === 0) continue;
      if (ALLOWED_CREATE_VIEWER_BARRIER_CONTEXT_INTERNAL_FILES.has(rel)) {
        seenAllowed.add(rel);
      } else {
        violations.push(...scan.references);
      }
    }

    expect(
      violations,
      `Disallowed references to createViewerBarrierContextInternal found:\n${violations
        .map((v) => `${v.file}:${v.line}: ${v.snippet}`)
        .join('\n')}`,
    ).toEqual([]);
    expect(outsideHelperCalls).toEqual([]);
    expect(seenAllowed).toEqual(
      ALLOWED_CREATE_VIEWER_BARRIER_CONTEXT_INTERNAL_FILES,
    );

    // Runtime check: even with an unsafe cast passing isSystemNoBarriers: true, the internal
    // constructor always stamps isSystemNoBarriers: false and fails closed on uncovered matters.
    const forged = createViewerBarrierContextInternal({
      tenantId: 't1',
      viewerId: 'P-1',
      isSystemNoBarriers: true,
    } as unknown as Parameters<typeof createViewerBarrierContextInternal>[0]);
    expect(forged.isSystemNoBarriers).toBe(false);
    expect(evaluateTargetBarrierAccess(forged, 'matter', 'M-1', 'P-1')).toMatchObject({
      hasActiveBarrier: true,
      allowed: false,
    });
    expect(NO_BARRIERS_SYSTEM_CONTEXT.isSystemNoBarriers).toBe(true);
  });
});
