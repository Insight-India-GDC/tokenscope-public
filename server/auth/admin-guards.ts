import type { Session } from '../utils/auth'
import type { Role } from '../../shared/auth/roles'
import { isRetiredRole, isUngrantableRole } from '../../shared/auth/roles'

export interface RoleChangeTarget {
  id: string
  role: Role
}

export type RoleChangeVerdict =
  | { allowed: true }
  | { allowed: false; status: 400 | 403 | 409; reason: string }

export function evaluateRoleChange(
  callerSession: Pick<Session, 'role' | 'teammateId'>,
  target: RoleChangeTarget,
  newRole: Role,
): RoleChangeVerdict {
  if (
    callerSession.teammateId === target.id &&
    callerSession.role !== newRole
  ) {
    return { allowed: false, status: 400, reason: 'self-role-change-blocked' }
  }

  if (target.role === newRole) {
    return { allowed: false, status: 400, reason: 'same-role-noop' }
  }

  return { allowed: true }
}

export interface RevokeSessionsTarget {
  id: string
  regionId: string
  role: Role
}

export type RevokeSessionsVerdict =
  | { allowed: true }
  | { allowed: false; status: 400 | 403 | 409; reason: string }

export function evaluateRevokeSessions(
  callerSession: Pick<Session, 'role' | 'teammateId'>,
  target: RevokeSessionsTarget,
): RevokeSessionsVerdict {
  if (!canModifyHolderOf(callerSession.role, target.role)) {
    return { allowed: false, status: 403, reason: 'holder-outranks-caller' }
  }
  return { allowed: true }
}

// why(rbac): FinOps reads the whole organisation, so only an Admin may grant it or change its holder, as with Admin itself.
function isOrgWideGrant(role: Role): boolean {
  return role === 'platform-admin' || role === 'finops'
}

export function canModifyHolderOf(callerRole: Role, currentRole: Role): boolean {
  if (isRetiredRole(currentRole)) return callerRole === 'platform-admin'
  if (isOrgWideGrant(currentRole)) return callerRole === 'platform-admin'
  return true
}

export function canAssignRole(callerRole: Role, targetRole: Role): boolean {
  // why(rbac): a retired or ungrantable role is assignable by nobody, platform-admin included, or a region admin could mint it.
  if (isUngrantableRole(targetRole)) return false
  if (isOrgWideGrant(targetRole)) return callerRole === 'platform-admin'
  return true
}
