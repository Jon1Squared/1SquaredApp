import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');

const CLIENT_FACING_TEMPLATE_PREFIXES = [
  'enquiry.',
  'quote.',
  'engagement.',
  'money_on_account.',
  'communication.chase.',
];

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

function extractStaticTemplateText(expr: ts.Expression): string | null {
  const unwrapped = unwrapParens(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  if (ts.isTemplateExpression(unwrapped)) {
    return unwrapped.head.text;
  }
  return null;
}

function isClientFacingTemplateKeyText(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return CLIENT_FACING_TEMPLATE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isInternalOrUnknownTemplateKey(expr: ts.Expression, sourceText: string): boolean {
  const unwrapped = unwrapParens(expr);
  const staticText = extractStaticTemplateText(unwrapped);
  if (staticText !== null) {
    return !isClientFacingTemplateKeyText(staticText);
  }
  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    unwrapped.expression.getText() === 'emailPayload' &&
    unwrapped.name.text === 'templateKey'
  ) {
    return false;
  }
  if (ts.isIdentifier(unwrapped) && unwrapped.text === 'templateKey') {
    return /'notification-digest-(?:daily|weekly)'/.test(sourceText);
  }
  return true;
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

    const needsRecipient = ts.isPropertyAssignment(tplProp)
      ? isInternalOrUnknownTemplateKey(tplProp.initializer, sourceText)
      : /'notification-digest-(?:daily|weekly)'/.test(sourceText);

    if (needsRecipient && !recipientProp) {
      findings.push({
        file: relPath,
        line: line + 1,
        callName,
        reason: 'Internal/unknown email template enqueue must set recipientPersonId so barrier re-checks can attribute the recipient.',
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
  it('flags synthetic internal enqueue sites that omit recipientPersonId', () => {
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

    const allowedClientFacing = scanSourceTextForMissingInternalRecipient(
      'src/server/synthetic.ts',
      "await outboxRepo.enqueueEmail(ctx, { templateKey: 'enquiry.email', recipients: { to: ['client@ext.test'] }, subject: 'x', htmlBody: '<p>x</p>', textBody: 'x' });",
    );
    expect(allowedClientFacing).toEqual([]);
  });

  it('verifies every production internal email and Teams enqueue site sets recipientPersonId', () => {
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

    // Verify communicationChaseServices adapters remain strictly client-facing templates
    const chasePath = path.join(REPO_ROOT, 'src', 'server', 'communicationChaseServices.ts');
    const chaseText = fs.readFileSync(chasePath, 'utf8');
    const chaseTplMatches = Array.from(chaseText.matchAll(/templateKey\s*:\s*([^,\n]+)/g));
    expect(chaseTplMatches.length).toBeGreaterThan(0);
    expect(chaseText).not.toMatch(/notification\.|notification-digest-/);

    expect(
      violations,
      `Internal outbox enqueue call sites missing recipientPersonId:\n${violations
        .map((v) => `${v.file}:${v.line} (${v.callName}): ${v.reason}`)
        .join('\n')}`,
    ).toEqual([]);
  });
});
