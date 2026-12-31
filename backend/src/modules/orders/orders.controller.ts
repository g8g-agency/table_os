/* eslint-disable */
// ============================================================
// src/modules/orders/orders.controller.ts
// Controller layer for Order checkout and status transitions.
// ============================================================

import type { Response } from 'express';
import { z } from 'zod';
import { AppError } from '../../shared/errors/AppError';
import { ErrorCode } from '../../shared/errors/error-codes';
import { resolveTenantId } from '../../middleware/tenant.middleware';
import * as ordersService from './orders.service';
import type { OrderStatus } from './orders.repository';
import { supabaseAdmin } from '../../config/supabase';
import { logger } from '../../shared/utils/logger';

import { logMutationAudit, updateMutationAuditStatus } from '../idempotency/mutation-audit.repository';

// ── Input Validation Schemas ───────────────────────────────────────────────
const checkoutSchema = z.object({
  cartId: z.string().uuid(),
  tableId: z.string().uuid(),
  orderNotes: z.string().max(1000).optional(),
  customerName: z.string().max(255).optional(),
  customerId: z.string().uuid().optional(),
});

const directOrderSchema = z.object({
  tableId: z.string().uuid(),
  items: z.array(z.object({
    menu_item_id: z.string().uuid(),
    quantity: z.number().int().positive(),
    modifiers: z.array(z.any()).optional(),
    item_notes: z.string().optional(),
  })).min(1),
  orderNotes: z.string().max(1000).optional(),
  customerName: z.string().max(255).optional(),
  customerId: z.string().uuid().optional(),
});

const transitionStatusSchema = z.object({
  targetStatus: z.enum([
    'pending', 'accepted', 'preparing', 'ready',
    'delivered', 'completed', 'cancelled', 'sync_conflict',
  ]),
  versionNum: z.number().int().positive(),
  reason: z.string().max(500).optional(),
  cancellationReason: z.string().max(500).optional(),
});

const isoDateOpt = z
  .string()
  .refine((val) => !Number.isNaN(Date.parse(val)), 'Invalid ISO date')
  .optional();

const listOrdersQuerySchema = z.object({
  branchId: z.string().uuid(),
  status: z.enum([
    'pending', 'accepted', 'preparing', 'ready',
    'delivered', 'completed', 'cancelled', 'sync_conflict',
  ]).optional(),
  active: z.preprocess((val) => val === 'true' || val === true, z.boolean()).optional(),
  activeOnly: z.preprocess((val) => val === 'true' || val === true, z.boolean()).optional(),
  tableId: z.string().uuid().optional(),
  days: z.coerce.number().int().min(1).max(3650).optional(),
  from: isoDateOpt,
  to: isoDateOpt,
  all: z.preprocess((val) => val === 'true' || val === true, z.boolean()).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

// ── Helpers ────────────────────────────────────────────────────────────────
function formatMutationResponse(res: Response, status: number, data: any, ctx: any, serverCartRevision?: number) {
  res.status(status).json({
    success: true,
    data,
    mutation_ack: {
      mutation_id: ctx.mutation_id,
      acknowledged_at: new Date().toISOString(),
      server_cart_revision: serverCartRevision ?? ctx.expected_cart_revision,
    }
  });
}

// ── Checkout Cart ──────────────────────────────────────────────────────────
export async function checkoutCart(req: any, res: Response, next: any): Promise<void> {
  const ctx = req.mutationContext!;
  try {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError('Validation failed', 400, ErrorCode.VALIDATION_ERROR, true, parsed.error.format());
    }

    const { cartId, tableId, orderNotes, customerName, customerId } = parsed.data;

    const tenantId = resolveTenantId(req) || ctx.tenant_id;
    if (!tenantId) {
      throw new AppError('Missing tenant identification header or session context.', 400, ErrorCode.BAD_REQUEST);
    }

    void logMutationAudit({ ...ctx, mutation_type: 'orders.checkout', status: 'IN_FLIGHT' });

    const source = req.qrSession ? 'qr_scan' : 'staff_pos';

    const order = await ordersService.createOrderFromCart({
      tenantId,
      cartId,
      tableId,
      sessionId: req.qrSession?.id,
      idempotencyKey: ctx.idempotency_key,
      expectedCartRevision: ctx.expected_cart_revision,
      orderNotes,
      source,
      userId: req.context?.id,
      customerName,
      customerId,
    });

    void updateMutationAuditStatus(ctx.mutation_id, 'ACKNOWLEDGED');
    formatMutationResponse(res, 201, { order }, ctx, ctx.expected_cart_revision);
  } catch (err: any) {
    if (err instanceof AppError) {
      void updateMutationAuditStatus(ctx.mutation_id, 'FAILED_RETRYABLE', err.message);
    } else {
      void updateMutationAuditStatus(ctx.mutation_id, 'FAILED_FATAL', 'Internal error');
    }
    next(err);
  }
}

// ── Create Direct Order (staff POS) ───────────────────────────────────────
export async function createDirectOrder(req: any, res: Response, next: any): Promise<void> {
  const ctx = req.mutationContext!;
  try {
    const parsed = directOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError('Validation failed', 400, ErrorCode.VALIDATION_ERROR, true, parsed.error.format());
    }

    const { tableId, items, orderNotes, customerName, customerId } = parsed.data;

    const tenantId = resolveTenantId(req) || ctx.tenant_id;
    if (!tenantId) {
      throw new AppError('Missing tenant identification header or session context.', 400, ErrorCode.BAD_REQUEST);
    }

    const source = req.qrSession ? 'qr_scan' : 'staff_pos';
    const branchId = req.qrSession?.branchId || req.context?.branchIds?.[0];
    if (!branchId) {
      throw new AppError('Missing branch context.', 400, ErrorCode.BAD_REQUEST);
    }

    void logMutationAudit({ ...ctx, mutation_type: 'orders.direct', status: 'IN_FLIGHT' });

    logger.info({
      stage: 'controller_entry_createDirectOrder',
      tenantId, branchId, tableId,
      sessionId: req.qrSession?.id || req.context?.id,
      items,
    });

    const order = await ordersService.createDirectOrder({
      tenantId,
      branchId,
      tableId,
      sessionId: req.qrSession?.id || req.context?.id, // Use user ID as session for staff
      items,
      idempotencyKey: ctx.idempotency_key,
      orderNotes,
      source,
      userId: req.context?.id,
      customerName,
      customerId,
    });

    void updateMutationAuditStatus(ctx.mutation_id, 'ACKNOWLEDGED');
    formatMutationResponse(res, 201, { order }, ctx);
  } catch (err: any) {
    void updateMutationAuditStatus(ctx.mutation_id, 'FAILED_FATAL', err.message);
    next(err);
  }
}

// ── Get Order Details ──────────────────────────────────────────────────────
export async function getOrderDetails(req: any, res: Response, next: any): Promise<void> {
  try {
    const { id } = req.params;
    const tenantId = resolveTenantId(req) || '';
    const order = await ordersService.getOrder(tenantId, id);
    if (req.qrSession && !req.context) {
      const qrTableId = req.qrSession.table_id || req.qrSession.tableId;
      if (qrTableId && order?.table_id && order.table_id !== qrTableId) {
        throw new AppError('Forbidden', 403, ErrorCode.FORBIDDEN);
      }
    }
    res.status(200).json({ status: 'success', data: { order } });
  } catch (err) {
    next(err);
  }
}

// ── Get Pending Alerts ─────────────────────────────────────────────────────
export async function getPendingAlerts(req: any, res: Response, next: any): Promise<void> {
  try {
    const { branchId } = z.object({ branchId: z.string().uuid() }).parse(req.query);
    const tenantId = req.context?.tenantId;
    const staffId  = req.context?.id;
    if (!tenantId || !staffId) throw new AppError('Unauthorized', 401, ErrorCode.UNAUTHORIZED);

    const orders = await ordersService.getPendingOrdersForStaff(tenantId, branchId, staffId);
    res.status(200).json({ status: 'success', data: { orders } });
  } catch (err) {
    next(err);
  }
}

// ── Transition Order Status ────────────────────────────────────────────────
export async function transitionStatus(req: any, res: Response, next: any): Promise<void> {
  try {
    const { id } = req.params;
    const parsed = transitionStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError('Validation failed', 400, ErrorCode.VALIDATION_ERROR, true, parsed.error.format());
    }

    const tenantId = resolveTenantId(req);
    if (!tenantId) {
      throw new AppError('Missing tenant identification context.', 400, ErrorCode.BAD_REQUEST);
    }

    const { targetStatus, versionNum, reason, cancellationReason } = parsed.data;
    const additionalFields: any = {};
    if (targetStatus === 'cancelled') {
      additionalFields.cancellation_reason = cancellationReason || 'Cancelled by staff/admin';
    }

    const order = await ordersService.transitionOrderStatus({
      tenantId, orderId: id, targetStatus, versionNum,
      userId: req.context?.id, reason, additionalFields,
    });

    res.status(200).json({ status: 'success', data: { order } });
  } catch (err) {
    next(err);
  }
}

// ── Get Available Staff ────────────────────────────────────────────────────
export async function getAvailableStaff(req: any, res: Response, next: any): Promise<void> {
  try {
    const { branchId } = z.object({ branchId: z.string().uuid() }).parse(req.query);
    const tenantId = req.context?.tenantId;
    if (!tenantId) throw new AppError('Unauthorized', 401, ErrorCode.UNAUTHORIZED);

    const { data, error } = await supabaseAdmin
      .from('staff')
      .select('id, name, first_name, last_name, role')
      .eq('tenant_id', tenantId)
      .eq('branch_id', branchId)
      .eq('is_active', true);

    if (error) throw error;

    const staffIds = (data ?? []).map((s: any) => s.id);
    let orderCounts: Record<string, number> = {};

    if (staffIds.length > 0) {
      const { data: orderData } = await supabaseAdmin
        .from('orders')
        .select('tables!inner(assigned_staff_id)')
        .eq('tenant_id', tenantId)
        .eq('branch_id', branchId)
        .in('status', ['pending', 'accepted', 'preparing']);

      (orderData ?? []).forEach((o: any) => {
        const wId = o.tables?.assigned_staff_id;
        if (wId) orderCounts[wId] = (orderCounts[wId] ?? 0) + 1;
      });
    }

    const staffList = (data ?? []).map((s: any) => ({
      id: s.id,
      name: s.first_name ? `${s.first_name} ${s.last_name}`.trim() : s.name,
      role: s.role,
      activeOrderCount: orderCounts[s.id] ?? 0,
    }));

    res.status(200).json({ status: 'success', data: { staff: staffList } });
  } catch (err) {
    next(err);
  }
}

// ── List Branch Orders ─────────────────────────────────────────────────────
export async function listBranchOrders(req: any, res: Response, next: any): Promise<void> {
  try {
    const parsed = listOrdersQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError('Validation failed', 400, ErrorCode.VALIDATION_ERROR, true, parsed.error.format());
    }

    const tenantId = resolveTenantId(req);
    if (!tenantId) {
      throw new AppError('Missing tenant identification context.', 400, ErrorCode.BAD_REQUEST);
    }

    const { branchId, status, active, activeOnly, tableId, days, from, to, all, limit } = parsed.data;
    if (from && to && Date.parse(from) > Date.parse(to)) {
      throw new AppError('from date must be before to date', 400, ErrorCode.VALIDATION_ERROR);
    }

    const orders = await ordersService.listBranchOrders(tenantId, branchId, {
      status: status as OrderStatus,
      activeOnly: active || activeOnly,
      tableId,
      days,
      from,
      to,
      all,
      limit,
    });
    res.status(200).json({ status: 'success', data: { orders } });
  } catch (err) {
    next(err);
  }
}

// ── Accept Order Alert (staff self-accepts from Staff App) ─────────────────
export async function acceptOrderAlert(req: any, res: Response, next: any): Promise<void> {
  try {
    const orderId  = req.params.id;
    const tenantId = req.context?.tenantId || req.context?.tenant_id;
    const staffId  = req.context?.id || req.context?.userId; // staff.id from Runtime JWT payload.sub

    if (!tenantId || !staffId) {
      res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Staff authentication required' } });
      return;
    }

    const { versionNum } = req.body || {};
    if (!versionNum) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'versionNum is required' } });
      return;
    }

    const updatedOrder = await ordersService.acceptOrder({ tenantId, orderId, staffId, versionNum });
    res.status(200).json({ success: true, data: { order: updatedOrder } });
  } catch (err) {
    next(err);
  }
}

// ── Reassign Order (pass to another staff member) ─────────────────────────
export async function reassignOrderAlert(req: any, res: Response, next: any): Promise<void> {
  try {
    const orderId     = req.params.id;
    const tenantId    = req.context?.tenantId || req.context?.tenant_id;
    const fromStaffId = req.context?.id || req.context?.userId;

    if (!tenantId || !fromStaffId) {
      res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Staff authentication required' } });
      return;
    }

    const { toStaffId, branchId } = req.body || {};
    if (!toStaffId || !branchId) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'toStaffId and branchId are required' } });
      return;
    }

    await ordersService.reassignOrder({ tenantId, orderId, fromStaffId, toStaffId, branchId });
    res.status(200).json({ success: true });
  } catch (err) {
    next(err);
  }
}

// ── Assign Waiter (Staff notification acceptance → table assignment) ───────
// POST /api/v1/orders/:id/assign_waiter
// Body: { idempotency_key: string }
//
// This is the Staff App's "ACCEPT" button mutation.
// It does NOT change the order status — that belongs to the kitchen.
// It ONLY records which waiter is serving this table.
//
export async function assignWaiterHandler(req: any, res: Response, next: any): Promise<void> {
  try {
    const orderId  = req.params.id;
    const tenantId = req.context?.tenantId;
    const staffId  = req.body?.staff_id || req.context?.id || req.context?.userId; // Fallback to JWT sub

    if (!tenantId || !staffId) {
      res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Staff authentication required' } });
      return;
    }

    // idempotency_key must be supplied by the client to prevent double-assignment on retry
    const idempotencyKey = req.body?.idempotency_key || req.headers['idempotency-key'] as string;
    if (!idempotencyKey) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'idempotency_key is required in body or Idempotency-Key header' } });
      return;
    }

    const result = await ordersService.assignWaiter({
      tenantId,
      orderId,
      staffId,
      idempotencyKey,
    });

    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
}
