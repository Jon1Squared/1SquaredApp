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

  const authorityMode = config.identityMapping?.authorityMode ?? 'hybrid';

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
 * `barrier:manage` differs between `before` and `after` (`R973`, `R993`, D5).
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

/**
 * Returns true if `roleKey`'s resolved definition in `rbacConfig.roles` carries
 * either `barrier:view` or `barrier:manage` (`R992`, D5). Compares stable role keys
 * and resolved permissions only, never display labels.
 */
export function doesRoleCarryBarrierPermission(
  roleKey: string,
  rbacConfig: RbacConfiguration,
): boolean {
  const roleDef = rbacConfig.roles?.[roleKey];
  if (!roleDef?.permissions?.length) {
    return false;
  }
  return BARRIER_PROTECTED_PERMISSIONS.some((perm) =>
    roleDef.permissions.includes(perm),
  );
}

/**
 * Returns true if any role added or removed between `previousRoles` and `nextRoles`
 * carries `barrier:view` or `barrier:manage` (`R992`, D5).
 */
export function doesRoleChangeAffectBarrierPermissions(params: {
  readonly previousRoles: readonly string[];
  readonly nextRoles: readonly string[];
  readonly rbacConfig: RbacConfiguration;
}): boolean {
  const prev = new Set(params.previousRoles);
  const next = new Set(params.nextRoles);
  for (const rk of next) {
    if (!prev.has(rk) && doesRoleCarryBarrierPermission(rk, params.rbacConfig)) {
      return true;
    }
  }
  for (const rk of prev) {
    if (!next.has(rk) && doesRoleCarryBarrierPermission(rk, params.rbacConfig)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if any change to `grant` or `revoke` overrides adds or removes
 * `barrier:view` or `barrier:manage` (`R992`, D5).
 */
export function doesOverrideChangeAffectBarrierPermissions(params: {
  readonly previousGrant: readonly PermissionKey[];
  readonly previousRevoke: readonly PermissionKey[];
  readonly nextGrant: readonly PermissionKey[];
  readonly nextRevoke: readonly PermissionKey[];
}): boolean {
  const prevGrant = new Set(params.previousGrant);
  const nextGrant = new Set(params.nextGrant);
  const prevRevoke = new Set(params.previousRevoke);
  const nextRevoke = new Set(params.nextRevoke);
  return BARRIER_PROTECTED_PERMISSIONS.some(
    (perm) =>
      prevGrant.has(perm) !== nextGrant.has(perm) ||
      prevRevoke.has(perm) !== nextRevoke.has(perm),
  );
}
