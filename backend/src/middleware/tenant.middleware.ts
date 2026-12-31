// ============================================================
// src/middleware/tenant.middleware.ts
// Hardened tenant isolation middleware.
// ============================================================

import type { Request, Response, NextFunction } from 'express';
import { AuthenticationError, ForbiddenError } from '../shared/errors/AppError';
import { ROLES } from '../types/rbac.types';

/**
 * Ensures that the request is scoped to a valid tenant.
 * TRUSTS ONLY the tenantId from the verified JWT context.
 * Rejects requests if tenantId is missing (except for super_admin).
 */
export function tenantContext(req: Request, _res: Response, next: NextFunction): void {
  if (!req.context) {
    return next(new AuthenticationError('Authentication context missing'));
  }

  // Super admins can bypass tenant scoping for global operations,
  // but if they are acting on a specific tenant, they should provide it.
  if (req.context.role === ROLES.SUPER_ADMIN) {
    return next();
  }

  if (!req.context.tenantId) {
    console.error(`[tenantContext] 403 FORBIDDEN. User ${req.context.userId} is not associated with any tenant.`);
    return next(new ForbiddenError('User is not associated with any tenant'));
  }

  // Security: Prevent tenant shadowing/leakage
  // If the request contains a tenantId in body or params, it MUST match the JWT tenantId.
  const requestedTenantId = req.params.tenantId || req.body?.tenantId || req.query.tenantId;
  
  if (requestedTenantId && requestedTenantId !== req.context.tenantId) {
    console.error(`[tenantContext] 403 FORBIDDEN. Cross-tenant access. JWT tenant: ${req.context.tenantId}, requested: ${requestedTenantId}`);
    return next(new ForbiddenError('Cross-tenant data access is strictly prohibited'));
  }

  next();
}

/**
 * Single source of truth for resolving tenantId across controllers and middleware.
 * Trusts verified JWT/QR session context; only SUPER_ADMIN may override via X-Tenant-Id.
 */
export function resolveTenantId(req: any): string | undefined {
  const isSuperAdmin = req.context?.role === ROLES.SUPER_ADMIN;
  return (
    req.qrSession?.tenantId ||
    req.qrSession?.tenant_id ||
    (isSuperAdmin ? (req.headers['x-tenant-id'] as string | undefined) : undefined) ||
    req.context?.tenantId ||
    req.context?.tenant_id
  );
}

/**
 * Single source of truth for resolving branchId across controllers.
 * Low-privilege roles cannot switch outside their assigned branchIds via X-Branch-Id.
 */
export function resolveBranchId(req: any): string | undefined {
  const headerBranchId = req.headers['x-branch-id'] as string | undefined;
  const ctxBranchId =
    req.qrSession?.branchId ||
    req.qrSession?.branch_id ||
    req.context?.branch_id ||
    req.context?.branchIds?.[0];
  const branchId = headerBranchId || ctxBranchId;
  if (!branchId) return undefined;

  const role = req.context?.role;
  const allowed: string[] = req.context?.branchIds ?? [];
  if (
    headerBranchId &&
    allowed.length > 0 &&
    !allowed.includes(headerBranchId) &&
    role !== ROLES.SUPER_ADMIN &&
    role !== ROLES.RESTAURANT_ADMIN &&
    role !== ROLES.MANAGER
  ) {
    throw new ForbiddenError('Access to this branch is not permitted.');
  }
  return branchId;
}
