/* eslint-disable */
// ============================================================
// src/modules/auth/services/runtime-auth.service.ts
// Service for generating and validating strict Runtime JWTs.
// ============================================================

import jwt from 'jsonwebtoken';
import { env } from '../../../config/env';
import { validateAccessToken } from './auth.service';
import { resolvePermissions } from '../../../utils/permission-checker';
import { AuthenticationError, ForbiddenError } from '../../../shared/errors/AppError';
import { ROLES, type Role } from '../../../types/rbac.types';
import { logger } from '../../../shared/utils/logger';
import { supabaseAdmin } from '../../../config/supabase';

export interface RuntimeJwtPayload {
  sub: string;
  tenant_id: string;
  branch_id: string;
  role: string;
  permissions: string[];
  session_id: string;
  iat?: number;
  exp?: number;
}

export class RuntimeAuthService {
  /**
   * Exchanges a valid Supabase Access Token for a strict Runtime JWT.
   * This is the bridge between Platform Identity and Runtime Governance.
   */
  static async exchangeForRuntimeSession(
    supabaseToken: string,
    branchId: string,
    deviceSessionId: string
  ): Promise<string> {
    // Primary: Verify Platform Identity via Supabase JWKS + DB profiles
    const validation = await validateAccessToken(supabaseToken);

    if (!validation.valid || !validation.user_id) {
      throw new AuthenticationError('Invalid platform credentials');
    }

    let effectiveTenantId = validation.tenant_id;
    const role = validation.role as Role;

    if (!effectiveTenantId) {
      if (role === ROLES.SUPER_ADMIN) {
        // Look up the branch's tenant dynamically
        const { data: branchData } = await supabaseAdmin
          .from('branches')
          .select('tenant_id')
          .eq('id', branchId)
          .single();
          
        if (branchData) {
          effectiveTenantId = branchData.tenant_id;
        } else {
          effectiveTenantId = '00000000-0000-0000-0000-000000000000';
        }
      } else {
        throw new ForbiddenError('User has no assigned tenant context');
      }
    }

    // 2. Resolve granular permissions
    const permissionsSet = await resolvePermissions(validation.user_id, effectiveTenantId ?? null);
    const permissions = Array.from(permissionsSet);

    // 3. Branch access governance (always verify branch belongs to caller's tenant for non-SUPER_ADMIN)
    if (role !== ROLES.SUPER_ADMIN) {
      if (branchId === '00000000-0000-0000-0000-000000000000') {
        throw new ForbiddenError('Cross-branch administrative context restricted to SUPERADMIN');
      }

      const { data: branchRow, error: branchErr } = await supabaseAdmin
        .from('branches')
        .select('id, tenant_id')
        .eq('id', branchId)
        .eq('tenant_id', effectiveTenantId || '')
        .maybeSingle();

      if (branchErr || !branchRow) {
        logger.warn({ userId: validation.user_id, branchId, tenantId: effectiveTenantId }, 'Denied runtime exchange: Branch not in tenant');
        throw new ForbiddenError('You do not have access to this branch runtime');
      }

      if (role !== ROLES.RESTAURANT_ADMIN && role !== ROLES.MANAGER) {
        // Non-admin/manager roles must explicitly have branch access
        const branchIds = validation.branch_ids ?? [];
        if (!branchIds.includes(branchId)) {
          logger.warn({ userId: validation.user_id, branchId }, 'Denied runtime exchange: Branch access forbidden');
          throw new ForbiddenError('You do not have access to this branch runtime');
        }
      }
    }

    // 4. Construct Runtime JWT payload
    const payload: RuntimeJwtPayload = {
      sub: validation.user_id,
      tenant_id: effectiveTenantId || '',
      branch_id: branchId,
      role: role,
      permissions: permissions,
      session_id: deviceSessionId,
    };

    // 5. Sign with runtime secret
    const token = jwt.sign(payload, env.RUNTIME_JWT_SECRET, {
      expiresIn: (env as any).JWT_EXPIRES_IN || '8h', // Default 8 hours
      issuer: 'tableos-runtime',
      audience: 'tableos-edge-services',
    });

    logger.info({ userId: validation.user_id, branchId }, 'Runtime session exchange successful');

    return token;
  }

  /**
   * Validates a Runtime JWT provided in Bearer auth headers for edge requests.
   */
  static verifyRuntimeSession(token: string): RuntimeJwtPayload {
    try {
      const decoded = jwt.verify(token, env.RUNTIME_JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: 'tableos-runtime',
        audience: 'tableos-edge-services',
      }) as RuntimeJwtPayload;

      return decoded;
    } catch (err: any) {
      throw new AuthenticationError(`Invalid or expired runtime token: ${err.message}`);
    }
  }
}
