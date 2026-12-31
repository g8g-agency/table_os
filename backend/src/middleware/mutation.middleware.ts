/* eslint-disable */
// ============================================================
// src/middleware/mutation.middleware.ts
// Validates the deterministic MutationEnvelope for runtime mutations.
// ============================================================

import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AppError } from '../shared/errors/AppError';
import { ErrorCode } from '../shared/errors/error-codes';
import { resolveTenantId } from './tenant.middleware';
import crypto from 'crypto';

export const MutationEnvelopeSchema = z.object({
  mutation_id: z.string(), // Often an action name like 'create_direct_order'
  mutation_sequence: z.number().int().nonnegative(),
  runtime_version: z.number().int().nonnegative(),
  session_id: z.string().optional(), // Can be UUID or string for anonymous
  tenant_id: z.string().uuid().optional(),
  branch_id: z.string().uuid().optional(),
  client_timestamp: z.string().datetime().optional(),
  idempotency_key: z.string().min(1).max(255).regex(/^[A-Za-z0-9_-]+$/),
  expected_cart_revision: z.number().int().nonnegative().optional(),
  payload: z.any(),
});

export type MutationEnvelope = z.infer<typeof MutationEnvelopeSchema>;

// Extend Express Request
declare global {
  namespace Express {
    interface Request {
      mutationContext?: Omit<MutationEnvelope, 'payload'> & {
        payload_hash: string;
      };
    }
  }
}

/**
 * Middleware that strictly enforces the MutationEnvelope for mutating requests.
 * Replaces req.body with the inner payload so existing controllers remain unaffected.
 */
export function requireMutationEnvelope() {
  return (req: Request, _res: Response, next: NextFunction): void => {
    // Only apply to mutations
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }

    try {
      const parsed = MutationEnvelopeSchema.safeParse(req.body);
      
      if (!parsed.success) {
        throw new AppError(
          'Invalid Mutation Envelope',
          400,
          ErrorCode.VALIDATION_ERROR,
          true,
          parsed.error.format()
        );
      }

      const envelope = parsed.data;

      // 1. Governance checks — derive tenant strictly from verified context (header only for SUPER_ADMIN)
      const contextTenantId = resolveTenantId(req);
      
      const debugLogContext = (reason: string) => {
        console.error(`[403 DEBUG] Validation Failed: ${reason}`);
        console.error(` - req.context?.tenantId:`, req.context?.tenantId);
        console.error(` - req.headers['x-tenant-id']:`, req.headers['x-tenant-id']);
        console.error(` - mutationEnvelope.tenant_id:`, envelope.tenant_id);
        console.error(` - req.context?.branchIds:`, req.context?.branchIds);
        console.error(` - mutationEnvelope.branch_id:`, envelope.branch_id);
        console.error(` - req.qrSession?.id (sessionId):`, req.qrSession?.id);
        console.error(` - mutationEnvelope.session_id:`, envelope.session_id);
        console.error(` - req.context?.role (user.role):`, req.context?.role);
      };

      if (envelope.tenant_id && contextTenantId && contextTenantId !== envelope.tenant_id) {
        debugLogContext('tenant mismatch');
        throw new AppError('Tenant context mismatch in mutation envelope', 406, ErrorCode.FORBIDDEN);
      }

      if (envelope.session_id && req.qrSession && req.qrSession.id !== envelope.session_id) {
        debugLogContext('session mismatch');
        throw new AppError('Session context mismatch in mutation envelope', 407, ErrorCode.FORBIDDEN);
      }

      // Hash the payload for audit logs
      const payloadHash = crypto.createHash('sha256').update(JSON.stringify(envelope.payload ?? {})).digest('hex');

      // 2. Attach context for downstream idempotency and controllers
      const branchId = envelope.branch_id || req.qrSession?.branchId || (req as any).user?.branch_id;
      req.mutationContext = {
        mutation_id: envelope.mutation_id,
        mutation_sequence: envelope.mutation_sequence,
        runtime_version: envelope.runtime_version,
        session_id: envelope.session_id,
        tenant_id: envelope.tenant_id || contextTenantId,
        branch_id: branchId,
        client_timestamp: envelope.client_timestamp,
        idempotency_key: envelope.idempotency_key,
        expected_cart_revision: envelope.expected_cart_revision,
        payload_hash: payloadHash,
      };

      // 3. Unwrap payload so existing validators work seamlessly
      req.body = envelope.payload;

      next();
    } catch (err) {
      next(err);
    }
  };
}
