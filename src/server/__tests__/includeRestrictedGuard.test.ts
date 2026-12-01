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
 * Exact per-file guard for `includeRestricted` bypasses in production code (`R922` / `R932`).
 *
 * Detects every truthy or non-literal `includeRestricted` property (including `!0`,
 * `as` / `satisfies` / parenthesised expressions, quoted keys, shorthand `{ includeRestricted }`,
 * and computed expressions) unless explicitly allow-listed as a plain pass-through.
 * Any counted use requires a justification comment (`// Reason: ...`) within 2 lines
 * above or on the same line, and counts must match the exact baseline (lower the caps
 * whenever occurrences are removed).
 */
const MAX_INCLUDE_RESTRICTED_BY_FILE: Readonly<Record<string, IncludeRestrictedCap>> = {
  'core/src/integrations/teams/allowList.ts': { max: 1, maxUncommented: 0 },
  'core/src/tenancy/intakeQuoteRepository.ts': { max: 2, maxUncommented: 2 },
  'core/src/tenancy/keyDateRepository.ts': { max: 1, maxUncommented: 0 },
  'core/src/tenancy/partyRepository.ts': { max: 10, maxUncommented: 0 },
  'core/src/tenancy/taskWorkflowRepository.ts': { max: 3, maxUncommented: 3 },
  'src/app/api/documents/download/route.ts': { max: 1, maxUncommented: 1 },
  'src/server/communicationChaseServices.ts': { max: 9, maxUncommented: 9 },
  'src/server/conflictSearchGraphServices.ts': { max: 10, maxUncommented: 0 },
  'src/server/documentGenerationServices.ts': { max: 5, maxUncommented: 4 },
  'src/server/documentStoreServices.ts': { max: 2, maxUncommented: 0 },
  'src/server/engagementServices.ts': { max: 1, maxUncommented: 1 },
  'src/server/informationBarrierServices.ts': { max: 22, maxUncommented: 12 },
  'src/server/keyDateCalendarSyncService.ts': { max: 4, maxUncommented: 4 },
  'src/server/moneyOnAccountServices.ts': { max: 7, maxUncommented: 7 },
  'src/server/pageLoaders.ts': { max: 2, maxUncommented: 0 },
  'src/server/services.ts': { max: 119, maxUncommented: 113 },
  'src/server/storePostgresImport.ts': { max: 2, maxUncommented: 0 },
};

const EXACT_TOTAL_INCLUDE_RESTRICTED = 201;

export interface PassThroughSpec {
  readonly file: string;
  readonly expr: string;
  readonly expectedCount: number;
}

/**
 * Explicit allow-list of plain pass-through `includeRestricted` forwards in repository helpers (`R932`).
 * Any new pass-through or change in count fails the guard immediately.
 */
const ALLOWED_INCLUDE_RESTRICTED_PASS_THROUGHS: readonly PassThroughSpec[] = [
  { file: 'core/src/tenancy/matterRepository.ts', expr: 'includeRestricted', expectedCount: 1 },
  { file: 'core/src/tenancy/partyRepository.ts', expr: 'options?.includeRestricted', expectedCount: 2 },
  { file: 'core/src/tenancy/rateOverrideRepository.ts', expr: 'params.includeRestricted', expectedCount: 1 },
];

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

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isComputedPropertyName(name)) {
    const inner = unwrapTsExpression(name.expression);
    if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
      return inner.text;
    }
    return null;
  }
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  return null;
}

function unwrapTsExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function classifyIncludeRestrictedInitializer(
  expr: ts.Expression,
): 'literal_true' | 'literal_false' | 'non_literal' {
  const unwrapped = unwrapTsExpression(expr);
  if (unwrapped.kind === ts.SyntaxKind.TrueKeyword) return 'literal_true';
  if (unwrapped.kind === ts.SyntaxKind.FalseKeyword) return 'literal_false';
  if (
    ts.isPrefixUnaryExpression(unwrapped) &&
    unwrapped.operator === ts.SyntaxKind.ExclamationToken
  ) {
    const operand = unwrapTsExpression(unwrapped.operand);
    if (operand.kind === ts.SyntaxKind.FalseKeyword) return 'literal_true';
    if (operand.kind === ts.SyntaxKind.TrueKeyword) return 'literal_false';
    if (ts.isNumericLiteral(operand)) {
      return Number(operand.text) === 0 ? 'literal_true' : 'literal_false';
    }
  }
  return 'non_literal';
}

export function scanIncludeRestrictedTrueInSource(
  sourceText: string,
  fileName = 'sample.ts',
  allowedPassThroughs: readonly PassThroughSpec[] = ALLOWED_INCLUDE_RESTRICTED_PASS_THROUGHS,
): {
  readonly total: number;
  readonly uncommentedLines: readonly number[];
  readonly passThroughHits: readonly { readonly expr: string; readonly line: number }[];
} {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const lines = sourceText.split(/\r?\n/);
  let total = 0;
  const uncommentedLines: number[] = [];
  const passThroughHits: Array<{ expr: string; line: number }> = [];
  const allowedExprSet = new Set(
    allowedPassThroughs.filter((p) => p.file === fileName).map((p) => p.expr),
  );

  const recordCountedSite = (node: ts.Node) => {
    total += 1;
    const lineIdx = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
    const windowText = lines
      .slice(Math.max(0, lineIdx - 2), lineIdx + 1)
      .join('\n');
    if (!/\/\/\s*Reason:/i.test(windowText)) {
      uncommentedLines.push(lineIdx + 1);
    }
  };

  function visit(node: ts.Node): void {
    if (
      ts.isPropertyAssignment(node) &&
      getPropertyNameText(node.name) === 'includeRestricted'
    ) {
      const kind = classifyIncludeRestrictedInitializer(node.initializer);
      if (kind === 'literal_true') {
        recordCountedSite(node);
      } else if (kind === 'non_literal') {
        const exprText = node.initializer.getText(sourceFile).replace(/\s+/g, '');
        if (allowedExprSet.has(exprText)) {
          const lineIdx = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
          passThroughHits.push({ expr: exprText, line: lineIdx + 1 });
        } else {
          recordCountedSite(node);
        }
      }
    } else if (
      ts.isShorthandPropertyAssignment(node) &&
      node.name.text === 'includeRestricted'
    ) {
      if (allowedExprSet.has('includeRestricted')) {
        const lineIdx = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
        passThroughHits.push({ expr: 'includeRestricted', line: lineIdx + 1 });
      } else {
        recordCountedSite(node);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { total, uncommentedLines, passThroughHits };
}

describe('includeRestricted AST ratchet guard (R922 / R932)', () => {
  it('detects literal, wrapped, !0, quoted, computed-key, shorthand, and non-allow-listed computed includeRestricted sites while allowing explicit pass-throughs and ignoring false/!1', () => {
    const sample = [
      'const a = repo.getPerson(ctx, id, { includeRestricted: true });',
      '// Reason: conflict resolver redacts before returning to caller',
      'const b = repo.getPerson(ctx, id, { includeRestricted: true });',
      'const c = repo.getPerson(ctx, id, { includeRestricted: false });',
      'const d = repo.getPerson(ctx, id, { includeRestricted: !1 });',
      'const e = repo.getPerson(ctx, id, { includeRestricted: !0 });',
      'const f = repo.getPerson(ctx, id, { includeRestricted: (true as const) satisfies boolean });',
      "const g = repo.getPerson(ctx, id, { 'includeRestricted': true });",
      'const h = repo.getPerson(ctx, id, { "includeRestricted": !0 });',
      'const i = repo.getPerson(ctx, id, { [`includeRestricted`]: !0 });',
      'const j = repo.getPerson(ctx, id, { includeRestricted });',
      'const k = repo.getPerson(ctx, id, { includeRestricted: this.isSystemReminderSchedulerContext(ctx) });',
      'const l = repo.getPerson(ctx, id, { includeRestricted: options?.includeRestricted });',
    ].join('\n');

    const res = scanIncludeRestrictedTrueInSource(sample, 'sample.ts', [
      { file: 'sample.ts', expr: 'options?.includeRestricted', expectedCount: 1 },
    ]);
    // Ignored: c (false), d (!1), l (explicit pass-through); b has // Reason: within window.
    expect(res.total).toBe(9);
    expect(res.uncommentedLines).toEqual([1, 6, 7, 8, 9, 10, 11, 12]);
    expect(res.passThroughHits).toEqual([{ expr: 'options?.includeRestricted', line: 13 }]);
  });

  it('keeps production includeRestricted counts at exact per-file baselines, enforces explicit pass-throughs, and rejects unlisted files', () => {
    const files = [
      ...collectProductionSourceFiles(path.join(REPO_ROOT, 'core', 'src')),
      ...collectProductionSourceFiles(path.join(REPO_ROOT, 'src')),
    ].sort();

    let observedTotal = 0;
    const violations: string[] = [];
    const observedCountsByFile: Record<string, { total: number; uncommented: number }> = {};
    const observedPassThroughCounts = new Map<string, number>();

    for (const fullPath of files) {
      const sourceText = fs.readFileSync(fullPath, 'utf8');
      if (!sourceText.includes('includeRestricted')) continue;
      const relPath = path.relative(REPO_ROOT, fullPath).replace(/\\/g, '/');
      const { total, uncommentedLines, passThroughHits } = scanIncludeRestrictedTrueInSource(
        sourceText,
        relPath,
      );
      for (const hit of passThroughHits) {
        const key = `${relPath}::${hit.expr}`;
        observedPassThroughCounts.set(key, (observedPassThroughCounts.get(key) ?? 0) + 1);
      }
      if (total === 0) continue;

      observedCountsByFile[relPath] = { total, uncommented: uncommentedLines.length };
      observedTotal += total;
      const cap = MAX_INCLUDE_RESTRICTED_BY_FILE[relPath];
      if (!cap) {
        violations.push(
          `${relPath}: unlisted file has ${total} includeRestricted occurrence(s) (expected 0)`,
        );
        continue;
      }
      if (total !== cap.max) {
        violations.push(
          `${relPath}: total=${total} does not match exact baseline cap=${cap.max}`,
        );
      }
      if (uncommentedLines.length !== cap.maxUncommented) {
        violations.push(
          `${relPath}: uncommented=${uncommentedLines.length} (lines ${uncommentedLines.join(', ')}) does not match exact maxUncommented=${cap.maxUncommented}`,
        );
      }
    }

    for (const [trackedPath, cap] of Object.entries(MAX_INCLUDE_RESTRICTED_BY_FILE)) {
      expect(fs.existsSync(path.join(REPO_ROOT, trackedPath))).toBe(true);
      const observed = observedCountsByFile[trackedPath];
      if (!observed) {
        violations.push(
          `${trackedPath}: observed total=0, lower exact baseline cap=${cap.max}`,
        );
      }
    }

    const expectedPassThroughMap = new Map(
      ALLOWED_INCLUDE_RESTRICTED_PASS_THROUGHS.map((p) => [`${p.file}::${p.expr}`, p.expectedCount]),
    );
    expect(Object.fromEntries(observedPassThroughCounts)).toEqual(
      Object.fromEntries(expectedPassThroughMap),
    );
    expect(violations).toEqual([]);
    expect(observedTotal).toBe(EXACT_TOTAL_INCLUDE_RESTRICTED);
  });
});
