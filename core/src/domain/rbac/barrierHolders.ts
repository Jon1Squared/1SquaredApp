import type { PermissionKey, RbacConfiguration } from '../../api/index';

const BARRIER_PROTECTED_PERMISSIONS: readonly PermissionKey[] = [
  'barrier:view',
  'barrier:manage',
];

function canonicalBarrierPermissionFingerprint(
  config: RbacConfiguration,
  perm: PermissionKey,
): string {
  const rolesWithPerm = new Set<string>();
  for (const [roleKey, roleDef] of Object.entries(config.roles ?? {})) {
    if (roleDef?.permissions?.includes(perm)) {
      rolesWithPerm.add(roleKey);
    }
  }

  const depts = Object.entries(config.departmentGrants ?? {})
    .filter(([, perms]) => (perms ?? []).includes(perm))
    .map(([deptId]) => deptId)
    .sort();

  const rels = (config.relationshipGrants ?? [])
    .filter((rule) => rule?.permissions?.includes(perm))
    .map((rule) => rule.relationship)
    .sort();

  const appRoleMappings: string[] = [];
  for (const [appRole, roleKeys] of Object.entries(
    config.identityMapping?.entraAppRoleToRoleKey ?? {},
  )) {
    for (const rk of roleKeys ?? []) {
      if (rolesWithPerm.has(rk)) {
        appRoleMappings.push(`${appRole}=>${rk}`);
      }
    }
  }
  appRoleMappings.sort();

  const groupMappings: string[] = [];
  for (const [groupKey, roleKeys] of Object.entries(
    config.identityMapping?.entraGroupToRoleKey ?? {},
  )) {
    for (const rk of roleKeys ?? []) {
      if (rolesWithPerm.has(rk)) {
        groupMappings.push(`${groupKey}=>${rk}`);
      }
    }
  }
  groupMappings.sort();

  const defaultRoles = (config.identityMapping?.defaultRoleKeys ?? [])
    .filter((rk) => rolesWithPerm.has(rk))
    .sort();

  const authorityMode =
    appRoleMappings.length > 0 || groupMappings.length > 0
      ? (config.identityMapping?.authorityMode ?? 'hybrid')
      : '';

  return JSON.stringify({
    roles: Array.from(rolesWithPerm).sort(),
    depts,
    rels,
    appRoleMappings,
    groupMappings,
    defaultRoles,
    authorityMode,
  });
}

/**
 * Returns true if any effective grant or Entra mapping path for `barrier:view` or
 * `barrier:manage` differs between `before` and `after` (`R973`, D5).
 */
export function haveBarrierPermissionHoldersChanged(
  before: RbacConfiguration,
  after: RbacConfiguration,
): boolean {
  return BARRIER_PROTECTED_PERMISSIONS.some(
    (perm) =>
      canonicalBarrierPermissionFingerprint(before, perm) !==
      canonicalBarrierPermissionFingerprint(after, perm),
  );
}
