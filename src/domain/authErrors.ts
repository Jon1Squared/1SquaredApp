export const AUTH_ERROR_CODE_MFA_REQUIRED = 'mfa_required';

export const AUTH_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  [AUTH_ERROR_CODE_MFA_REQUIRED]:
    'Your firm requires multi-factor authentication. Set it up on your Microsoft account, then sign in again. If you need help, contact your system administrator.',
};

export function resolveAuthErrorMessage(
  authErrorCode: string | null | undefined,
  authError: string | null | undefined,
): string | null {
  if (authErrorCode && authErrorCode in AUTH_ERROR_MESSAGES) {
    return AUTH_ERROR_MESSAGES[authErrorCode]!;
  }
  const trimmed = authError?.trim();
  return trimmed ? trimmed : null;
}
