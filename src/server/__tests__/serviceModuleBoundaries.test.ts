import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SERVER_DIR = path.join(REPO_ROOT, 'src', 'server');
const SERVICES_TS_PATH = path.join(SERVER_DIR, 'services.ts');
const INFORMATION_BARRIER_SERVICES_PATH = path.join(SERVER_DIR, 'informationBarrierServices.ts');
const BARRIER_TASK_ASSIGNMENT_SERVICES_PATH = path.join(
  SERVER_DIR,
  'barrierTaskAssignmentServices.ts',
);

/**
 * Extracted service modules in `src/server/` that must obey the one-way dependency
 * rule (never import `./services` or `@/server/services`) and form an acyclic graph.
 */
export const EXTRACTED_SERVICE_MODULES = [
  'serviceSupport.ts',
  'informationBarrierServices.ts',
  'barrierTaskAssignmentServices.ts',
  'notificationDeliveryServices.ts',
  'taskReminderServices.ts',
  'matterStageHelpers.ts',
  'conflictSearchGraphServices.ts',
  'keyDateCalendarSyncService.ts',
  'moneyOnAccountServices.ts',
  'communicationChaseServices.ts',
  'engagementServices.ts',
  'outboxAdminServices.ts',
  'financeServices.ts',
  'documentStoreServices.ts',
  'documentGenerationServices.ts',
  'registerWorkspaceServices.ts',
  'keyDateQueryServices.ts',
  'homeQueryServices.ts',
  'matterClosureServices.ts',
  'undertakingServices.ts',
  'handoverBarrierCancellation.ts',
  'matterHandoverServices.ts',
  'leaverHandoverServices.ts',
  'correspondenceServices.ts',
  'estimateRevisionServices.ts',
] as const;

/**
 * Line-count ratchet for `src/server/services.ts` captured at S1-14 (`P14`) and tightened in S1-09a / S1-09b.
 * This ceiling may only move down in future slices; any intentional increase requires
 * an explicit ratchet update with a documented reason in the commit message.
 */
export const MAX_SERVICES_TS_LINE_COUNT = 40977;

/**
 * Line-count ratchet for `src/server/informationBarrierServices.ts` established in `R940`.
 * This ceiling may only move down in future slices unless an explicit ratchet update is approved.
 */
export const MAX_INFORMATION_BARRIER_SERVICES_LINE_COUNT = 6274;

/**
 * Line-count ratchet for `src/server/barrierTaskAssignmentServices.ts` established in `R940`.
 * This ceiling may only move down in future slices unless an explicit ratchet update is approved.
 */
export const MAX_BARRIER_TASK_ASSIGNMENT_SERVICES_LINE_COUNT = 1566;

interface ServerModuleEdge {
  readonly specifier: string;
  readonly line: number;
  readonly resolvedPath: string | null;
}

function normalizePosix(p: string): string {
  return path.resolve(p).replace(/\\/g, '/');
}

function resolveServerSpecifier(fromFile: string, specifier: string): string | null {
  let rawTarget: string | null = null;
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    rawTarget = path.resolve(path.dirname(fromFile), specifier);
  } else if (specifier.startsWith('@/server/')) {
    rawTarget = path.join(SERVER_DIR, specifier.slice('@/server/'.length));
  } else {
    return null;
  }

  const candidates = [
    rawTarget,
    `${rawTarget}.ts`,
    `${rawTarget}.tsx`,
    path.join(rawTarget, 'index.ts'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return rawTarget;
}

function isServicesModuleSpecifier(fromFile: string, specifier: string): boolean {
  const normalizedSpec = specifier.replace(/\\/g, '/').replace(/\.tsx?$/, '');
  if (normalizedSpec === '@/server/services') return true;
  const resolved = resolveServerSpecifier(fromFile, specifier);
  if (!resolved) return false;
  return normalizePosix(resolved) === normalizePosix(SERVICES_TS_PATH);
}

function collectServerDependencies(filePath: string): ServerModuleEdge[] {
  const content = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const edges: ServerModuleEdge[] = [];

  const recordEdge = (specifier: string, node: ts.Node) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const isServerRel =
      specifier.startsWith('./') ||
      specifier.startsWith('../') ||
      specifier.startsWith('@/server/');
    if (!isServerRel) return;
    edges.push({
      specifier,
      line,
      resolvedPath: resolveServerSpecifier(filePath, specifier),
    });
  };

  function walk(node: ts.Node): void {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      recordEdge(node.moduleSpecifier.text, node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const firstArg = node.arguments[0];
      const isDynImportOrRequire =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require');
      if (isDynImportOrRequire && ts.isStringLiteralLike(firstArg)) {
        recordEdge(firstArg.text, firstArg);
      }
    }
    ts.forEachChild(node, walk);
  }

  walk(sourceFile);
  return edges;
}

function countLines(filePath: string): number {
  const content = fs.readFileSync(filePath, 'utf8');
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

describe('S1-14 (P14): Server service module boundaries & services.ts line-count ratchet', () => {
  it('enforces one-way dependencies: extracted server modules never import ./services or @/server/services directly or transitively', () => {
    const violations: string[] = [];
    const visited = new Set<string>();
    const queue: Array<{ filePath: string; chain: string[] }> = EXTRACTED_SERVICE_MODULES.map(
      (fileName) => ({
        filePath: path.join(SERVER_DIR, fileName),
        chain: [fileName],
      }),
    );

    for (const item of queue) {
      expect(
        fs.existsSync(item.filePath),
        `Expected extracted module ${item.filePath} to exist`,
      ).toBe(true);
    }

    while (queue.length > 0) {
      const current = queue.shift()!;
      const normCurrent = normalizePosix(current.filePath);
      if (visited.has(normCurrent)) continue;
      visited.add(normCurrent);

      for (const edge of collectServerDependencies(current.filePath)) {
        const fromRel = path.relative(REPO_ROOT, current.filePath).replace(/\\/g, '/');
        if (isServicesModuleSpecifier(current.filePath, edge.specifier)) {
          violations.push(
            `${fromRel}:${edge.line} imports '${edge.specifier}' (trace: ${current.chain.join(' -> ')} -> services.ts)`,
          );
          continue;
        }
        if (
          edge.resolvedPath &&
          normalizePosix(edge.resolvedPath).startsWith(normalizePosix(SERVER_DIR) + '/')
        ) {
          const nextName = path.relative(SERVER_DIR, edge.resolvedPath).replace(/\\/g, '/');
          queue.push({
            filePath: edge.resolvedPath,
            chain: [...current.chain, nextName],
          });
        }
      }
    }

    expect(
      violations,
      `Extracted server modules must never import services.ts directly or transitively:\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('has zero import cycles among extracted server modules and their internal server dependencies', () => {
    const graph = new Map<string, string[]>();
    const toScan = EXTRACTED_SERVICE_MODULES.map((fileName) =>
      path.join(SERVER_DIR, fileName),
    );
    const scanned = new Set<string>();

    while (toScan.length > 0) {
      const filePath = toScan.pop()!;
      const norm = normalizePosix(filePath);
      if (scanned.has(norm)) continue;
      scanned.add(norm);

      const deps: string[] = [];
      for (const edge of collectServerDependencies(filePath)) {
        if (!edge.resolvedPath) continue;
        const resolvedNorm = normalizePosix(edge.resolvedPath);
        if (!resolvedNorm.startsWith(normalizePosix(SERVER_DIR) + '/')) continue;
        if (!fs.existsSync(edge.resolvedPath)) continue;
        deps.push(resolvedNorm);
        if (!scanned.has(resolvedNorm)) {
          toScan.push(edge.resolvedPath);
        }
      }
      graph.set(norm, deps);
    }

    // Standard 3-colour DFS (0 = unvisited, 1 = visiting, 2 = done)
    const state = new Map<string, 0 | 1 | 2>();
    const cycles: string[] = [];

    function dfs(node: string, stack: string[]): void {
      state.set(node, 1);
      for (const next of graph.get(node) ?? []) {
        const nextState = state.get(next) ?? 0;
        if (nextState === 1) {
          const cycleStart = stack.indexOf(next);
          const cycleNodes = [...stack.slice(cycleStart), next].map((p) =>
            path.relative(SERVER_DIR, p).replace(/\\/g, '/'),
          );
          cycles.push(cycleNodes.join(' -> '));
        } else if (nextState === 0) {
          dfs(next, [...stack, next]);
        }
      }
      state.set(node, 2);
    }

    for (const rootFile of EXTRACTED_SERVICE_MODULES) {
      const rootNorm = normalizePosix(path.join(SERVER_DIR, rootFile));
      if ((state.get(rootNorm) ?? 0) === 0) {
        dfs(rootNorm, [rootNorm]);
      }
    }

    expect(
      cycles,
      `Circular imports detected among server service modules:\n${cycles.join('\n')}`,
    ).toEqual([]);
  });

  it('prevents src/server/services.ts from growing past the S1-14 line-count ratchet', () => {
    const actualLines = countLines(SERVICES_TS_PATH);
    expect(
      actualLines,
      `src/server/services.ts grew to ${actualLines} lines (ratchet ceiling is ${MAX_SERVICES_TS_LINE_COUNT}). ` +
        'Place new server logic in an extracted module (`serviceSupport`, `moneyOnAccountServices`, `communicationChaseServices`, `engagementServices`, `outboxAdminServices`, or a new domain module) rather than growing services.ts.',
    ).toBeLessThanOrEqual(MAX_SERVICES_TS_LINE_COUNT);
  });

  it('prevents src/server/informationBarrierServices.ts from growing past the R940 line-count ratchet', () => {
    const actualLines = countLines(INFORMATION_BARRIER_SERVICES_PATH);
    expect(
      actualLines,
      `src/server/informationBarrierServices.ts grew to ${actualLines} lines (ratchet ceiling is ${MAX_INFORMATION_BARRIER_SERVICES_LINE_COUNT}).`,
    ).toBeLessThanOrEqual(MAX_INFORMATION_BARRIER_SERVICES_LINE_COUNT);
  });

  it('prevents src/server/barrierTaskAssignmentServices.ts from growing past the R940 line-count ratchet', () => {
    const actualLines = countLines(BARRIER_TASK_ASSIGNMENT_SERVICES_PATH);
    expect(
      actualLines,
      `src/server/barrierTaskAssignmentServices.ts grew to ${actualLines} lines (ratchet ceiling is ${MAX_BARRIER_TASK_ASSIGNMENT_SERVICES_LINE_COUNT}).`,
    ).toBeLessThanOrEqual(MAX_BARRIER_TASK_ASSIGNMENT_SERVICES_LINE_COUNT);
  });
});
