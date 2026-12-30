// Shared synthetic tenant tokens extracted verbatim from core/tests/isolation.test.ts (S2-03).
export const tenantAToken = {
  __verifiedByOidcMiddleware: true as const,
  sub: 'user-a1',
  tenantId: 'not-a-law-firm',
  email: 'partner@notalawfirm.example',
  name: 'Alice Vance',
  roles: ['partner', 'admin'],
  mfaVerified: true,
};

export const tenantBToken = {
  __verifiedByOidcMiddleware: true as const,
  sub: 'user-b1',
  tenantId: 'fictional-chambers-uk',
  email: 'partner@fictionalchambers.co.uk',
  name: 'Bernard Sterling',
  roles: ['partner'],
  mfaVerified: true,
};
