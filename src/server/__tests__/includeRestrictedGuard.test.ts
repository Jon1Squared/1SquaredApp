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
  'src/server/informationBarrierServices.ts': { max: 21, maxUncommented: 9 },
  'src/server/keyDateCalendarSyncService.ts': { max: 4, maxUncommented: 4 },
  'src/server/moneyOnAccountServices.ts': { max: 7, maxUncommented: 7 },
  'src/server/notificationDeliveryServices.ts': { max: 7, maxUncommented: 7 },
  'src/server/pageLoaders.ts': { max: 2, maxUncommented: 0 },
  'src/server/services.ts': { max: 114, maxUncommented: 105 },
  'src/server/serviceSupport.ts': { max: 1, maxUncommented: 0 },
  'src/server/storePostgresImport.ts': { max: 2, maxUncommented: 0 },
};

const EXACT_TOTAL_INCLUDE_RESTRICTED = 203;

export interface PassThroughSpec {
  readonly file: string;
  readonly expr: string;
  readonly expectedCount: number;
  readonly expectedBindingExpr?: string;
}

/**
 * Explicit allow-list of plain pass-through `includeRestricted` forwards in repository helpers (`R932`).
 * Any new pass-through or change in count fails the guard immediately.
 */
const ALLOWED_INCLUDE_RESTRICTED_PASS_THROUGHS: readonly PassThroughSpec[] = [
  {
    file: 'core/src/tenancy/matterRepository.ts',
    expr: 'includeRestricted',
    expectedCount: 1,
    expectedBindingExpr:
      "typeof viewerOrOptions === 'object' && viewerOrOptions !== null ? Boolean(viewerOrOptions.includeRestricted) : false",
  },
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
  if (
    unwrapped.kind === ts.SyntaxKind.FalseKeyword ||
    unwrapped.kind === ts.SyntaxKind.NullKeyword
  ) {
    return 'literal_false';
  }
  if (ts.isIdentifier(unwrapped) && unwrapped.text === 'undefined') {
    return 'literal_false';
  }
  if (ts.isNumericLiteral(unwrapped)) {
    return Number(unwrapped.text) === 0 ? 'literal_false' : 'literal_true';
  }
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text === '' ? 'literal_false' : 'literal_true';
  }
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

const INCLUDE_RESTRICTED_ASSIGNMENT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function isIncludeRestrictedAssignmentTarget(lhs: ts.Expression): boolean {
  const target = unwrapTsExpression(lhs);
  if (ts.isIdentifier(target)) {
    return target.text === 'includeRestricted';
  }
  if (ts.isPropertyAccessExpression(target)) {
    return target.name.text === 'includeRestricted';
  }
  if (ts.isElementAccessExpression(target)) {
    const arg = unwrapTsExpression(target.argumentExpression);
    return (
      (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
      arg.text === 'includeRestricted'
    );
  }
  return false;
}

function getBindingElementPropertyName(node: ts.BindingElement): string | null {
  if (node.propertyName) {
    return getPropertyNameText(node.propertyName);
  }
  if (ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  return null;
}

function findEnclosingIncludeRestrictedBindingExpr(
  node: ts.Node,
  sourceFile: ts.SourceFile,
): string | null {
  const targetPos = node.getStart(sourceFile);
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      for (let i = cur.statements.length - 1; i >= 0; i -= 1) {
        const stmt = cur.statements[i]!;
        if (stmt.getStart(sourceFile) >= targetPos) continue;
        if (ts.isVariableStatement(stmt)) {
          const decls = stmt.declarationList.declarations;
          for (let j = decls.length - 1; j >= 0; j -= 1) {
            const decl = decls[j]!;
            if (
              ts.isIdentifier(decl.name) &&
              decl.name.text === 'includeRestricted' &&
              decl.initializer
            ) {
              return decl.initializer.getText(sourceFile).replace(/\s+/g, ' ').trim();
            }
          }
        }
      }
    }
    cur = cur.parent;
  }
  return null;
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
  const allowedByExpr = new Map(
    allowedPassThroughs
      .filter((p) => p.file === fileName)
      .map((p) => [p.expr, p] as const),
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
        if (allowedByExpr.has(exprText)) {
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
      const spec = allowedByExpr.get('includeRestricted');
      if (spec) {
        const bindingExpr = spec.expectedBindingExpr
          ? findEnclosingIncludeRestrictedBindingExpr(node, sourceFile)
          : null;
        if (!spec.expectedBindingExpr || bindingExpr === spec.expectedBindingExpr) {
          const lineIdx = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
          passThroughHits.push({ expr: 'includeRestricted', line: lineIdx + 1 });
        } else {
          recordCountedSite(node);
        }
      } else {
        recordCountedSite(node);
      }
    } else if (
      ts.isBinaryExpression(node) &&
      INCLUDE_RESTRICTED_ASSIGNMENT_OPERATORS.has(node.operatorToken.kind) &&
      isIncludeRestrictedAssignmentTarget(node.left)
    ) {
      const kind = classifyIncludeRestrictedInitializer(node.right);
      if (kind === 'literal_true') {
        recordCountedSite(node);
      } else if (kind === 'non_literal') {
        const exprText = node.right.getText(sourceFile).replace(/\s+/g, '');
        if (allowedByExpr.has(exprText)) {
          const lineIdx = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
          passThroughHits.push({ expr: exprText, line: lineIdx + 1 });
        } else {
          recordCountedSite(node);
        }
      }
    } else if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      getBindingElementPropertyName(node) === 'includeRestricted' &&
      node.initializer
    ) {
      const kind = classifyIncludeRestrictedInitializer(node.initializer);
      if (kind !== 'literal_false') {
        recordCountedSite(node);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { total, uncommentedLines, passThroughHits };
}

describe('includeRestricted AST ratchet guard (R922 / R932)', () => {
  it('detects literal, wrapped, !0, quoted, computed-key, shorthand, assignment, destructuring default, and non-allow-listed computed includeRestricted sites while allowing pinned pass-throughs and ignoring falsy literals', () => {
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
      'opts.includeRestricted = true;',
      "opts['includeRestricted'] ||= true;",
      'includeRestricted = someFlag;',
      'opts.includeRestricted = false;',
      'const { includeRestricted: irDefault = true } = opts;',
      'const { includeRestricted: irSafe = false } = opts;',
    ].join('\n');

    const res = scanIncludeRestrictedTrueInSource(sample, 'sample.ts', [
      { file: 'sample.ts', expr: 'options?.includeRestricted', expectedCount: 1 },
    ]);
    // Ignored: c (false), d (!1), l (explicit pass-through), line 17 (opts.includeRestricted = false),
    // line 19 ({ includeRestricted: irSafe = false }); b has // Reason: within window.
    expect(res.total).toBe(13);
    expect(res.uncommentedLines).toEqual([1, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16, 18]);
    expect(res.passThroughHits).toEqual([{ expr: 'options?.includeRestricted', line: 13 }]);

    const pinnedSample = [
      'function validPassThrough(opts?: { includeRestricted?: boolean }) {',
      '  const includeRestricted = Boolean(opts?.includeRestricted);',
      '  return { includeRestricted };',
      '}',
      'function mutatedBinding() {',
      '  const includeRestricted = true;',
      '  return { includeRestricted };',
      '}',
    ].join('\n');
    const pinnedRes = scanIncludeRestrictedTrueInSource(pinnedSample, 'pinned.ts', [
      {
        file: 'pinned.ts',
        expr: 'includeRestricted',
        expectedCount: 1,
        expectedBindingExpr: 'Boolean(opts?.includeRestricted)',
      },
    ]);
    expect(pinnedRes.passThroughHits).toEqual([{ expr: 'includeRestricted', line: 3 }]);
    expect(pinnedRes.uncommentedLines).toEqual([7]);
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
