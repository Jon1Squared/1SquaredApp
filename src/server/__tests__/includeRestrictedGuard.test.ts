import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

interface IncludeRestrictedCap {
  readonly max: number;
  readonly maxUncommented: number;
}

/**
 * Per-file ratchet for `includeRestricted: true` in production code (`R922`).
 *
 * Counts may ONLY fall over time. Any new occurrence requires a justification
 * comment (`// Reason: ...`) within +/-2 lines and cannot exceed the file's cap
 * (unlisted files have an implicit cap of 0).
 */
const MAX_INCLUDE_RESTRICTED_BY_FILE: Readonly<Record<string, IncludeRestrictedCap>> = {
  'core/src/integrations/teams/allowList.ts': { max: 1, maxUncommented: 0 },
  'core/src/tenancy/intakeQuoteRepository.ts': { max: 2, maxUncommented: 2 },
  'core/src/tenancy/partyRepository.ts': { max: 10, maxUncommented: 0 },
  'core/src/tenancy/taskWorkflowRepository.ts': { max: 3, maxUncommented: 3 },
  'src/app/api/documents/download/route.ts': { max: 1, maxUncommented: 1 },
  'src/server/communicationChaseServices.ts': { max: 9, maxUncommented: 9 },
  'src/server/conflictSearchGraphServices.ts': { max: 10, maxUncommented: 0 },
  'src/server/documentGenerationServices.ts': { max: 5, maxUncommented: 4 },
  'src/server/documentStoreServices.ts': { max: 2, maxUncommented: 0 },
  'src/server/engagementServices.ts': { max: 1, maxUncommented: 1 },
  'src/server/informationBarrierServices.ts': { max: 24, maxUncommented: 12 },
  'src/server/keyDateCalendarSyncService.ts': { max: 4, maxUncommented: 4 },
  'src/server/moneyOnAccountServices.ts': { max: 7, maxUncommented: 7 },
  'src/server/pageLoaders.ts': { max: 2, maxUncommented: 0 },
  'src/server/services.ts': { max: 123, maxUncommented: 114 },
  'src/server/storePostgresImport.ts': { max: 2, maxUncommented: 0 },
};

const MAX_TOTAL_INCLUDE_RESTRICTED = 206;

function collectProductionSourceFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.next' ||
        entry.name === '__tests__' ||
        entry.name === 'testSupport' ||
        entry.name === 'e2e'
      ) {
        continue;
      }
      results.push(...collectProductionSourceFiles(fullPath));
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name)
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

export function scanIncludeRestrictedTrueInSource(
  sourceText: string,
  fileName = 'sample.ts',
): { readonly total: number; readonly uncommentedLines: readonly number[] } {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const lines = sourceText.split(/\r?\n/);
  let total = 0;
  const uncommentedLines: number[] = [];

  function visit(node: ts.Node): void {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'includeRestricted' &&
      node.initializer.kind === ts.SyntaxKind.TrueKeyword
    ) {
      total += 1;
      const lineIdx = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
      const windowText = lines
        .slice(Math.max(0, lineIdx - 2), lineIdx + 1)
        .join('\n');
      if (!/\/\/\s*Reason:/i.test(windowText)) {
        uncommentedLines.push(lineIdx + 1);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { total, uncommentedLines };
}

describe('includeRestricted: true AST ratchet guard (R922)', () => {
  it('detects both total and uncommented includeRestricted: true property assignments via AST', () => {
    const sample = [
      'const a = repo.getPerson(ctx, id, { includeRestricted: true });',
      '// Reason: conflict resolver redacts before returning to caller',
      'const b = repo.getPerson(ctx, id, { includeRestricted: true });',
      'const c = repo.getPerson(ctx, id, { includeRestricted: false });',
    ].join('\n');

    const res = scanIncludeRestrictedTrueInSource(sample, 'sample.ts');
    expect(res.total).toBe(2);
    expect(res.uncommentedLines).toEqual([1]);
  });

  it('keeps production includeRestricted: true counts within per-file ratchets and rejects unlisted files', () => {
    const files = [
      ...collectProductionSourceFiles(path.join(REPO_ROOT, 'core', 'src')),
      ...collectProductionSourceFiles(path.join(REPO_ROOT, 'src')),
    ].sort();

    let observedTotal = 0;
    const violations: string[] = [];

    for (const fullPath of files) {
      const sourceText = fs.readFileSync(fullPath, 'utf8');
      if (!sourceText.includes('includeRestricted')) continue;
      const relPath = path.relative(REPO_ROOT, fullPath).replace(/\\/g, '/');
      const { total, uncommentedLines } = scanIncludeRestrictedTrueInSource(
        sourceText,
        relPath,
      );
      if (total === 0) continue;

      observedTotal += total;
      const cap = MAX_INCLUDE_RESTRICTED_BY_FILE[relPath];
      if (!cap) {
        violations.push(
          `${relPath}: unlisted file has ${total} includeRestricted: true occurrence(s) (cap is 0)`,
        );
        continue;
      }
      if (total > cap.max) {
        violations.push(
          `${relPath}: total=${total} exceeds ratchet max=${cap.max}`,
        );
      }
      if (uncommentedLines.length > cap.maxUncommented) {
        violations.push(
          `${relPath}: uncommented=${uncommentedLines.length} (lines ${uncommentedLines.join(', ')}) exceeds maxUncommented=${cap.maxUncommented}; add a \`// Reason:\` comment`,
        );
      }
    }

    for (const [trackedPath] of Object.entries(MAX_INCLUDE_RESTRICTED_BY_FILE)) {
      expect(fs.existsSync(path.join(REPO_ROOT, trackedPath))).toBe(true);
    }

    expect(violations).toEqual([]);
    expect(observedTotal).toBeLessThanOrEqual(MAX_TOTAL_INCLUDE_RESTRICTED);
  });
});
