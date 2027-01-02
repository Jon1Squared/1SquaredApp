import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  ALL_NOTIFICATION_KINDS,
  CLIENT_FACING_OUTBOX_TEMPLATE_KEYS,
  INTERNAL_OUTBOX_TEMPLATE_KEYS,
  isInternalOutboxTemplateKey,
} from '@platform/core';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');

const INTERNAL_OUTBOX_TEMPLATE_KEY_SET: ReadonlySet<string> = new Set(
  INTERNAL_OUTBOX_TEMPLATE_KEYS.map((key) => key.trim().toLowerCase()),
);

const CLIENT_FACING_OUTBOX_TEMPLATE_KEY_SET: ReadonlySet<string> = new Set(
  CLIENT_FACING_OUTBOX_TEMPLATE_KEYS.map((key) => key.trim().toLowerCase()),
);

export interface InternalOutboxEnqueueFinding {
  readonly file: string;
  readonly line: number;
  readonly callName: string;
  readonly reason: string;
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

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function hasObjectProperty(
  obj: ts.ObjectLiteralExpression,
  propName: string,
): ts.ObjectLiteralElementLike | null {
  for (const prop of obj.properties) {
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop;
    }
    if (ts.isPropertyAssignment(prop)) {
      const nameText = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : null;
      if (nameText === propName) {
        return prop;
      }
    }
  }
  return null;
}

function resolveEnclosingConstStringLiterals(
  identifierName: string,
  node: ts.Node,
): string[] | null {
  let cursor: ts.Node | undefined = node.parent;
  while (cursor) {
    if (ts.isBlock(cursor) || ts.isSourceFile(cursor)) {
      for (const stmt of cursor.statements) {
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.name.text === identifierName &&
            decl.initializer &&
            decl.pos < node.pos
          ) {
            const extracted: string[] = [];
            const visitInit = (sub: ts.Node): boolean => {
              if (ts.isStringLiteral(sub) || ts.isNoSubstitutionTemplateLiteral(sub)) {
                extracted.push(sub.text.trim().toLowerCase());
                return true;
              }
              if (ts.isParenthesizedExpression(sub)) {
                return visitInit(sub.expression);
              }
              if (ts.isConditionalExpression(sub)) {
                return visitInit(sub.whenTrue) && visitInit(sub.whenFalse);
              }
              return false;
            };
            if (visitInit(decl.initializer) && extracted.length > 0) {
              return extracted;
            }
          }
        }
      }
    }
    cursor = cursor.parent;
  }
  return null;
}

type TemplateClassification =
  | { readonly kind: 'internal' }
  | { readonly kind: 'client' }
  | { readonly kind: 'chase_delegate' }
  | { readonly kind: 'unlisted'; readonly detail: string };

function classifyOutboxTemplateExpression(expr: ts.Expression): TemplateClassification {
  const unwrapped = unwrapParens(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    const key = unwrapped.text.trim().toLowerCase();
    if (INTERNAL_OUTBOX_TEMPLATE_KEY_SET.has(key)) {
      return { kind: 'internal' };
    }
    if (CLIENT_FACING_OUTBOX_TEMPLATE_KEY_SET.has(key)) {
      return { kind: 'client' };
    }
    return { kind: 'unlisted', detail: `Unlisted templateKey '${key}'` };
  }

  if (ts.isTemplateExpression(unwrapped)) {
    if (
      unwrapped.head.text === 'notification.' &&
      unwrapped.templateSpans.length === 1 &&
      unwrapped.templateSpans[0].literal.text === ''
    ) {
      const missingKind = ALL_NOTIFICATION_KINDS.find(
        (kind) => !INTERNAL_OUTBOX_TEMPLATE_KEY_SET.has(`notification.${kind}`),
      );
      if (missingKind) {
        return {
          kind: 'unlisted',
          detail: `Notification kind '${missingKind}' missing from INTERNAL_OUTBOX_TEMPLATE_KEYS`,
        };
      }
      return { kind: 'internal' };
    }
    return {
      kind: 'unlisted',
      detail: `Dynamic template literal starting with '${unwrapped.head.text}' is not covered by an explicit template list`,
    };
  }

  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    unwrapped.expression.getText() === 'emailPayload' &&
    unwrapped.name.text === 'templateKey'
  ) {
    return { kind: 'chase_delegate' };
  }

  if (ts.isIdentifier(unwrapped)) {
    const resolved = resolveEnclosingConstStringLiterals(unwrapped.text, unwrapped);
    if (resolved && resolved.length > 0) {
      const unlisted = resolved.filter(
        (key) =>
          !INTERNAL_OUTBOX_TEMPLATE_KEY_SET.has(key) &&
          !CLIENT_FACING_OUTBOX_TEMPLATE_KEY_SET.has(key),
      );
      if (unlisted.length > 0) {
        return {
          kind: 'unlisted',
          detail: `Unlisted templateKey value(s) in '${unwrapped.text}': ${unlisted.join(', ')}`,
        };
      }
      if (resolved.every((key) => CLIENT_FACING_OUTBOX_TEMPLATE_KEY_SET.has(key))) {
        return { kind: 'client' };
      }
      if (resolved.every((key) => INTERNAL_OUTBOX_TEMPLATE_KEY_SET.has(key))) {
        return { kind: 'internal' };
      }
      return {
        kind: 'unlisted',
        detail: `Mixed internal and client-facing templateKeys in '${unwrapped.text}'`,
      };
    }
  }

  return {
    kind: 'unlisted',
    detail: `Unverifiable templateKey expression '${unwrapped.getText()}'`,
  };
}

export function scanSourceTextForMissingInternalRecipient(
  relPath: string,
  sourceText: string,
): InternalOutboxEnqueueFinding[] {
  const findings: InternalOutboxEnqueueFinding[] = [];
  if (
    !sourceText.includes('enqueueEmail') &&
    !sourceText.includes('enqueueTeamsActivity')
  ) {
    return findings;
  }

  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  function checkEnqueueCall(node: ts.CallExpression): void {
    let callName: string | null = null;
    if (ts.isPropertyAccessExpression(node.expression)) {
      callName = node.expression.name.text;
    } else if (ts.isIdentifier(node.expression)) {
      callName = node.expression.text;
    }
    if (
      callName !== 'enqueueEmail' &&
      callName !== 'enqueueEmailInTx' &&
      callName !== 'enqueueTeamsActivity'
    ) {
      return;
    }
    if (ts.isPropertyAccessExpression(node.expression) && node.expression.expression.kind === ts.SyntaxKind.ThisKeyword) {
      return;
    }

    if (
      relPath === 'src/server/correspondenceServices.ts' &&
      callName === 'enqueueEmailInTx' &&
      sourceText.includes('isInternalOutboxTemplateKey(input.outbox.templateKey)')
    ) {
      return;
    }

    const inputArgIndex = callName === 'enqueueEmailInTx' ? 2 : 1;
    const inputArg = node.arguments[inputArgIndex];
    if (!inputArg) return;

    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const unwrappedArg = unwrapParens(inputArg);
    if (!ts.isObjectLiteralExpression(unwrappedArg)) {
      findings.push({
        file: relPath,
        line: line + 1,
        callName,
        reason: 'Enqueue input must be an explicit object literal so recipientPersonId can be verified.',
      });
      return;
    }

    const recipientProp = hasObjectProperty(unwrappedArg, 'recipientPersonId');
    if (callName === 'enqueueTeamsActivity') {
      if (!recipientProp) {
        findings.push({
          file: relPath,
          line: line + 1,
          callName,
          reason: 'Teams outbox enqueue must specify recipientPersonId.',
        });
      }
      return;
    }

    const tplProp = hasObjectProperty(unwrappedArg, 'templateKey');
    if (!tplProp) {
      if (!recipientProp) {
        findings.push({
          file: relPath,
          line: line + 1,
          callName,
          reason: 'Email outbox enqueue has unverifiable templateKey and no recipientPersonId.',
        });
      }
      return;
    }

    const tplExpr = ts.isPropertyAssignment(tplProp)
      ? tplProp.initializer
      : ts.isShorthandPropertyAssignment(tplProp)
        ? tplProp.name
        : null;
    if (!tplExpr) {
      findings.push({
        file: relPath,
        line: line + 1,
        callName,
        reason: 'Unsupported templateKey property form in outbox enqueue.',
      });
      return;
    }

    const classification = classifyOutboxTemplateExpression(tplExpr);
    if (classification.kind === 'unlisted') {
      findings.push({
        file: relPath,
        line: line + 1,
        callName,
        reason: `${classification.detail}: add every outbox template to INTERNAL_OUTBOX_TEMPLATE_KEYS or CLIENT_FACING_OUTBOX_TEMPLATE_KEYS.`,
      });
      return;
    }

    if (classification.kind === 'internal' && !recipientProp) {
      findings.push({
        file: relPath,
        line: line + 1,
        callName,
        reason: 'Internal email template enqueue must set recipientPersonId so barrier re-checks can attribute the recipient.',
      });
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      checkEnqueueCall(node);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return findings;
}

describe('S1-09a R909 AST guard: internal outbox enqueue recipient attribution', () => {
  it('enforces disjoint explicit INTERNAL_OUTBOX_TEMPLATE_KEYS and CLIENT_FACING_OUTBOX_TEMPLATE_KEYS lists', () => {
    expect(INTERNAL_OUTBOX_TEMPLATE_KEYS.length).toBeGreaterThan(0);
    expect(CLIENT_FACING_OUTBOX_TEMPLATE_KEYS.length).toBeGreaterThan(0);

    for (const key of [...INTERNAL_OUTBOX_TEMPLATE_KEYS, ...CLIENT_FACING_OUTBOX_TEMPLATE_KEYS]) {
      expect(key).toBe(key.trim().toLowerCase());
    }

    expect(INTERNAL_OUTBOX_TEMPLATE_KEY_SET.size).toBe(INTERNAL_OUTBOX_TEMPLATE_KEYS.length);
    expect(CLIENT_FACING_OUTBOX_TEMPLATE_KEY_SET.size).toBe(
      CLIENT_FACING_OUTBOX_TEMPLATE_KEYS.length,
    );

    for (const internalKey of INTERNAL_OUTBOX_TEMPLATE_KEYS) {
      expect(CLIENT_FACING_OUTBOX_TEMPLATE_KEY_SET.has(internalKey)).toBe(false);
      expect(isInternalOutboxTemplateKey(internalKey)).toBe(true);
    }

    for (const clientKey of CLIENT_FACING_OUTBOX_TEMPLATE_KEYS) {
      expect(INTERNAL_OUTBOX_TEMPLATE_KEY_SET.has(clientKey)).toBe(false);
      expect(isInternalOutboxTemplateKey(clientKey)).toBe(false);
    }

    expect(isInternalOutboxTemplateKey('notification.unlisted_kind')).toBe(true);
    expect(isInternalOutboxTemplateKey('notification-digest-monthly')).toBe(true);
    expect(isInternalOutboxTemplateKey('custom.unknown_template')).toBe(true);
    expect(isInternalOutboxTemplateKey('internal_custom_template')).toBe(true);
    expect(isInternalOutboxTemplateKey('')).toBe(true);
  });

  it('flags synthetic internal enqueue sites that omit recipientPersonId or use unlisted template keys', () => {
    const missingInternalEmail = scanSourceTextForMissingInternalRecipient(
      'src/server/synthetic.ts',
      "await outboxRepo.enqueueEmail(ctx, { templateKey: 'notification.task_assigned', recipients: { to: ['a@b.test'] }, subject: 'x', htmlBody: '<p>x</p>', textBody: 'x' });",
    );
    expect(missingInternalEmail).toHaveLength(1);

    const missingDigest = scanSourceTextForMissingInternalRecipient(
      'src/server/synthetic.ts',
      "await outboxRepo.enqueueEmail(ctx, { templateKey: 'notification-digest-daily', recipients: { to: ['a@b.test'] }, subject: 'x', htmlBody: '<p>x</p>', textBody: 'x' });",
    );
    expect(missingDigest).toHaveLength(1);

    const missingTeams = scanSourceTextForMissingInternalRecipient(
      'src/server/synthetic.ts',
      "await outboxRepo.enqueueTeamsActivity(ctx, { activityType: 'taskAssigned', previewText: 'x', deepLinkPath: '/tasks/1' });",
    );
    expect(missingTeams).toHaveLength(1);

    const unlistedEvenWithRecipient = scanSourceTextForMissingInternalRecipient(
      'src/server/synthetic.ts',
      "await outboxRepo.enqueueEmail(ctx, { templateKey: 'notification.unlisted_kind', recipientPersonId: 'P-000001', recipients: { to: ['a@b.test'] }, subject: 'x', htmlBody: '<p>x</p>', textBody: 'x' });",
    );
    expect(unlistedEvenWithRecipient).toHaveLength(1);
    expect(unlistedEvenWithRecipient[0]?.reason).toContain('INTERNAL_OUTBOX_TEMPLATE_KEYS');

    const unlistedClientLike = scanSourceTextForMissingInternalRecipient(
      'src/server/synthetic.ts',
      "await outboxRepo.enqueueEmail(ctx, { templateKey: 'custom.unknown_template', recipients: { to: ['client@ext.test'] }, subject: 'x', htmlBody: '<p>x</p>', textBody: 'x' });",
    );
    expect(unlistedClientLike).toHaveLength(1);

    const allowedClientFacing = scanSourceTextForMissingInternalRecipient(
      'src/server/synthetic.ts',
      "await outboxRepo.enqueueEmail(ctx, { templateKey: 'enquiry.email', recipients: { to: ['client@ext.test'] }, subject: 'x', htmlBody: '<p>x</p>', textBody: 'x' });",
    );
    expect(allowedClientFacing).toEqual([]);
  });

  it('verifies every production internal email and Teams enqueue site sets recipientPersonId and uses known template keys', () => {
    const files = [
      ...walkProductionSourceFiles(path.join(REPO_ROOT, 'core', 'src')),
      ...walkProductionSourceFiles(path.join(REPO_ROOT, 'src')),
    ];
    expect(files.length).toBeGreaterThan(20);

    const violations: InternalOutboxEnqueueFinding[] = [];
    for (const absPath of files) {
      const rel = normalizeRelPath(absPath);
      const sourceText = fs.readFileSync(absPath, 'utf8');
      violations.push(...scanSourceTextForMissingInternalRecipient(rel, sourceText));
    }

    // Verify communicationChaseServices adapters remain strictly listed client-facing templates
    const chasePath = path.join(REPO_ROOT, 'src', 'server', 'communicationChaseServices.ts');
    const chaseText = fs.readFileSync(chasePath, 'utf8');
    const chaseAst = ts.createSourceFile(
      'src/server/communicationChaseServices.ts',
      chaseText,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const chaseTemplateKeys: string[] = [];
    const visitChase = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'templateKey'
      ) {
        const collectStrings = (expr: ts.Expression): void => {
          const unwrapped = unwrapParens(expr);
          if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
            chaseTemplateKeys.push(unwrapped.text.trim().toLowerCase());
          } else if (ts.isConditionalExpression(unwrapped)) {
            collectStrings(unwrapped.whenTrue);
            collectStrings(unwrapped.whenFalse);
          } else {
            throw new Error(`Unsupported chase templateKey expression: ${unwrapped.getText()}`);
          }
        };
        collectStrings(node.initializer);
      }
      ts.forEachChild(node, visitChase);
    };
    visitChase(chaseAst);
    expect(chaseTemplateKeys.length).toBe(6);
    for (const key of chaseTemplateKeys) {
      expect(CLIENT_FACING_OUTBOX_TEMPLATE_KEY_SET.has(key)).toBe(true);
      expect(isInternalOutboxTemplateKey(key)).toBe(false);
    }

    expect(
      violations,
      `Internal outbox enqueue violations:\n${violations
        .map((v) => `${v.file}:${v.line} (${v.callName}): ${v.reason}`)
        .join('\n')}`,
    ).toEqual([]);
  });
});
