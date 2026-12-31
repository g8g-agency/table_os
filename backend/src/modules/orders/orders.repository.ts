/* eslint-disable */
// ============================================================
// src/modules/orders/orders.repository.ts
// Repository layer for Order management and status auditing.
// ============================================================

import { supabaseAdmin } from '../../config/supabase';
import { AppError } from '../../shared/errors/AppError';
import { ErrorCode } from '../../shared/errors/error-codes';

export type OrderStatus =
  | 'pending'
  | 'accepted'
  | 'preparing'
  | 'ready'
  | 'delivered'
  | 'completed'
  | 'cancelled'
  | 'sync_conflict';

export type OrderSource = 'qr_scan' | 'staff_pos' | 'admin';

export interface Order {
  id: string;
  tenant_id: string;
  branch_id: string;
  table_id: string;
  session_id: string | null;
  table_session_id: string | null;
  cart_id: string | null;
  customer_id: string | null;
  order_snapshot_id: string;
  order_number: string;
  status: OrderStatus;
  source: OrderSource;
  idempotency_key: string | null;
  order_notes: string | null;
  cancellation_reason: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  accepted_at: string | null;
  preparing_at: string | null;
  ready_at: string | null;
  delivered_at: string | null;
  completed_at: string | null;
  payment_status: string;
  payment_method: string | null;
  paid_at: string | null;
  version_num: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  review_requested_at?: string | null;
  review_completed_at?: string | null;
  review_skipped_at?: string | null;
  review_expires_at?: string | null;
  customer_payment_intent?: 'cash' | 'upi' | null;
  table_number?: string;
  items?: OrderItemDetail[];
  total_amount?: number;
}

export interface OrderItemDetail {
  id: string;
  menu_item_id: string;
  name: string;
  qty: number;
  unit_price: number;
  line_total: number;
}

export interface OrderWithItems extends Order {
  items: OrderItemDetail[];
  total_amount: number;
  bill_id?: string;
  bill_number?: string;
  subtotal_minor?: number;
  tax_total_minor?: number;
  discount_total_minor?: number;
  grand_total_minor?: number;
  amount_paid_minor?: number;
  settlements?: any[];
}

export async function createOrder(payload: Omit<Order, 'id' | 'version_num' | 'created_at' | 'updated_at'>): Promise<Order> {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .insert({
      tenant_id: payload.tenant_id,
      branch_id: payload.branch_id,
      table_id: payload.table_id,
      session_id: payload.session_id,
      table_session_id: payload.table_session_id,
      cart_id: payload.cart_id,
      customer_id: payload.customer_id,
      order_snapshot_id: payload.order_snapshot_id,
      order_number: payload.order_number,
      status: payload.status,
      source: payload.source,
      idempotency_key: payload.idempotency_key,
      order_notes: payload.order_notes,
      created_by: payload.created_by,
      updated_by: payload.updated_by,
    })
    .select()
    .single();

  if (error) {
    if (error.code === '23505') {
      // Idempotency key collision or order number collision
      throw new AppError('Order already exists.', 409, ErrorCode.CONFLICT, true, { code: error.code });
    }
    throw new AppError(`Failed to create order: ${error.message}`, 500, ErrorCode.INTERNAL_SERVER_ERROR);
  }

  return data as Order;
}

export async function getOrderById(tenantId: string, id: string): Promise<OrderWithItems | null> {
  let query = supabaseAdmin
    .from('orders')
    .select('*, tables(display_name, table_number), snapshot:order_snapshots!orders_order_snapshot_id_fkey(id, items:order_item_snapshots(id, menu_item_id, item_name_snapshot, quantity, unit_price_minor, line_total_minor))')
    .eq('id', id);

  if (tenantId) {
    query = query.eq('tenant_id', tenantId);
  }

  const { data, error } = await query.maybeSingle();
  let resultOrder: any = data;

  if (error || !data) {
    // Fallback: plain orders with tables join if snapshot relation fails
    let plainQuery = supabaseAdmin.from('orders').select('*, tables(display_name, table_number)').eq('id', id);
    if (tenantId) plainQuery = plainQuery.eq('tenant_id', tenantId);
    const { data: plain, error: plainErr } = await plainQuery.maybeSingle();
    if (plainErr) throw new AppError(`Failed to fetch order: ${plainErr.message}`, 500, ErrorCode.INTERNAL_SERVER_ERROR);
    if (!plain) return null;

    const { data: directItems } = await supabaseAdmin
      .from('order_items')
      .select('id, menu_item_id, name, qty, unit_price')
      .eq('order_id', id);

    const fallbackItems = (directItems || []).map((i: any) => ({
      id: i.id || '',
      menu_item_id: i.menu_item_id || '',
      name: i.name,
      qty: i.qty || 1,
      unit_price: Number(i.unit_price || 0),
      line_total: Number(i.unit_price || 0) * (i.qty || 1),
    }));

    const tableData = (plain as any).tables;
    const tableLabel = tableData?.display_name || (tableData?.table_number ? `Table ${tableData.table_number}` : 'Table');
    (plain as any).table_number = tableLabel;
    plain.items = fallbackItems;
    plain.total_amount = fallbackItems.reduce((sum: number, i: any) => sum + (i.line_total || 0), 0);
    resultOrder = plain;
  }

  if (data) {
    const snapItems: any[] = data.snapshot?.items || [];
    let items = snapItems.map((i: any) => ({
      id: i.id || '',
      menu_item_id: i.menu_item_id || '',
      name: i.item_name_snapshot,
      qty: i.quantity,
      unit_price: (i.unit_price_minor || 0) / 100,
      line_total: (i.line_total_minor || 0) / 100,
    }));

    if (items.length === 0) {
      const { data: directItems } = await supabaseAdmin
        .from('order_items')
        .select('id, menu_item_id, name, qty, unit_price')
        .eq('order_id', id);
      if (directItems && directItems.length > 0) {
        items = directItems.map((i: any) => ({
          id: i.id || '',
          menu_item_id: i.menu_item_id || '',
          name: i.name,
          qty: i.qty || 1,
          unit_price: Number(i.unit_price || 0),
          line_total: Number(i.unit_price || 0) * (i.qty || 1),
        }));
      }
    }

    const total_amount = items.reduce((sum: number, i: any) => sum + (i.line_total || 0), 0);
    
    // Resolve table_number label
    const tableData = (data as any).tables;
    const tableLabel = tableData?.display_name || (tableData?.table_number ? `Table ${tableData.table_number}` : 'Table');
    (data as any).table_number = tableLabel;

    data.items = items;
    data.total_amount = total_amount;
    delete data.snapshot;
  }

  const result = resultOrder as any;
  if (result) {
    try {
      const { data: billOrder } = await supabaseAdmin
        .from('bill_orders')
        .select('bills!inner(id, bill_number, subtotal_minor, tax_total_minor, discount_total_minor, grand_total_minor, amount_paid_minor, settlements(*))')
        .eq('order_id', id)
        .neq('bills.status', 'VOIDED')
        .maybeSingle();

      if (billOrder && (billOrder as any).bills) {
        const b = (billOrder as any).bills;
        result.bill_id = b.id;
        result.bill_number = b.bill_number;
        result.subtotal_minor = b.subtotal_minor;
        result.tax_total_minor = b.tax_total_minor;
        result.discount_total_minor = b.discount_total_minor;
        result.grand_total_minor = b.grand_total_minor;
        result.amount_paid_minor = b.amount_paid_minor;
        result.settlements = b.settlements || [];
      }
    } catch (_) {
      // Non-fatal if bill lookup fails
    }
  }

  return result as OrderWithItems | null;
}

export async function getOrderByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<Order | null> {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();

  if (error) {
    throw new AppError(`Failed to fetch order by idempotency key: ${error.message}`, 500, ErrorCode.INTERNAL_SERVER_ERROR);
  }

  return data as Order | null;
}

export interface ListOrdersFilters {
  status?: OrderStatus;
  activeOnly?: boolean;
  tableId?: string;
  days?: number;
  from?: string;
  to?: string;
  all?: boolean;
  limit?: number;
}

export function resolveOrderDateWindow(
  filters?: ListOrdersFilters,
  now = new Date()
): { fromIso: string | null; toIso: string | null; limit: number } {
  const limit = Math.min(Math.max(filters?.limit ?? 200, 1), 500);
  if (filters?.from || filters?.to) {
    return {
      fromIso: filters.from ? new Date(filters.from).toISOString() : null,
      toIso: filters.to ? new Date(filters.to).toISOString() : null,
      limit,
    };
  }
  if (filters?.all) {
    return { fromIso: null, toIso: null, limit };
  }
  const days = filters?.days ?? 7;
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  return { fromIso: cutoff.toISOString(), toIso: null, limit };
}

function applyListOrdersFilters(query: any, filters?: ListOrdersFilters) {
  const { fromIso, toIso, limit } = resolveOrderDateWindow(filters);
  let q = query;
  if (fromIso) q = q.gte('created_at', fromIso);
  if (toIso) q = q.lte('created_at', toIso);
  if (filters?.status) {
    q = q.eq('status', filters.status);
  } else if (filters?.activeOnly) {
    // Active kitchen/table orders excluding terminal states (delivered, completed, cancelled, sync_conflict)
    q = q.in('status', ['pending', 'accepted', 'preparing', 'ready']);
  }
  if (filters?.tableId) {
    q = q.eq('table_id', filters.tableId);
  }
  return q.order('created_at', { ascending: false }).limit(limit);
}

export async function listOrdersByBranch(
  tenantId: string,
  branchId: string,
  filters?: ListOrdersFilters
): Promise<OrderWithItems[]> {
  const baseQuery = supabaseAdmin
    .from('orders')
    .select('*, snapshot:order_snapshots!orders_order_snapshot_id_fkey(id, items:order_item_snapshots(id, menu_item_id, item_name_snapshot, quantity, unit_price_minor, line_total_minor))')
    .eq('tenant_id', tenantId)
    .eq('branch_id', branchId);

  const { data, error } = await applyListOrdersFilters(baseQuery, filters);

  if (error) {
    // Fallback: plain orders without items
    const plainBase = supabaseAdmin
      .from('orders')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('branch_id', branchId);
    const { data: plain } = await applyListOrdersFilters(plainBase, filters);
    return (plain || []).map((o: any) => ({ ...o, items: [], total_amount: 0 })) as OrderWithItems[];
  }

  const mappedData = data.map((order: any) => {
    const snapItems: any[] = order.snapshot?.items || [];
    const items = snapItems.map((i: any) => ({
      id: i.id || '',
      menu_item_id: i.menu_item_id || '',
      name: i.item_name_snapshot,
      qty: i.quantity,
      unit_price: (i.unit_price_minor || 0) / 100,
      line_total: (i.line_total_minor || 0) / 100,
    }));
    const total_amount = snapItems.reduce((sum: number, i: any) => sum + (i.line_total_minor || 0), 0) / 100;
    return { ...order, items, total_amount, snapshot: undefined };
  });

  // Fallback to order_items table for any orders that did not have snapshot items
  const ordersMissingItems = mappedData.filter((o: any) => o.items.length === 0);
  if (ordersMissingItems.length > 0) {
    const orderIds = ordersMissingItems.map((o: any) => o.id);
    const { data: directItems } = await supabaseAdmin
      .from('order_items')
      .select('id, order_id, menu_item_id, name, qty, unit_price')
      .in('order_id', orderIds);

    if (directItems && directItems.length > 0) {
      const itemsByOrderId = new Map<string, any[]>();
      for (const item of directItems) {
        const qty = Number(item.qty || 1);
        const unitPrice = Number(item.unit_price || 0);
        const list = itemsByOrderId.get(item.order_id) || [];
        list.push({
          id: item.id || '',
          menu_item_id: item.menu_item_id || '',
          name: item.name,
          qty,
          unit_price: unitPrice,
          line_total: unitPrice * qty,
        });
        itemsByOrderId.set(item.order_id, list);
      }
      for (const order of mappedData) {
        if (order.items.length === 0 && itemsByOrderId.has(order.id)) {
          order.items = itemsByOrderId.get(order.id)!;
          order.total_amount = order.items.reduce((sum: number, i: any) => sum + (i.line_total || 0), 0);
        }
      }
    }
  }

  return mappedData as OrderWithItems[];
}

export async function updateOrderStatus(
  tenantId: string,
  id: string,
  status: OrderStatus,
  versionNum: number,
  userId?: string,
  additionalFields?: Partial<Order>
): Promise<Order | null> {
  const updates: any = {
    status,
    updated_by: userId,
    ...additionalFields,
  };

  // Map state timestamps
  const now = new Date().toISOString();
  if (status === 'accepted') updates.accepted_at = now;
  else if (status === 'preparing') updates.preparing_at = now;
  else if (status === 'ready') updates.ready_at = now;
  else if (status === 'delivered') updates.delivered_at = now;
  else if (status === 'completed') {
    updates.completed_at = now;
    updates.review_requested_at = now;
    
    // Add 10 minutes to current time for expiry
    const expiresAt = new Date(new Date().getTime() + 10 * 60000).toISOString();
    updates.review_expires_at = expiresAt;
  }
  else if (status === 'cancelled') {
    updates.cancelled_at = now;
    updates.cancelled_by = userId;
  }

  const { data, error } = await supabaseAdmin
    .from('orders')
    .update(updates)
    .eq('tenant_id', tenantId)
    .eq('id', id)
    .eq('version_num', versionNum)
    .select()
    .single();

  if (error) {
    if (error.code === 'PGRST116') {
      return null; // OCC mismatch
    }
    throw new AppError(`Failed to update order status: ${error.message}`, 500, ErrorCode.INTERNAL_SERVER_ERROR);
  }

  return data as Order;
}

export async function getOrdersByTableSession(tenantId: string, tableSessionId: string): Promise<Order[]> {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('table_session_id', tableSessionId)
    .neq('status', 'cancelled'); // Typically we exclude cancelled orders for billing

  if (error) {
    throw new AppError(`Failed to fetch orders by table session: ${error.message}`, 500, ErrorCode.INTERNAL_SERVER_ERROR);
  }

  return data as Order[];
}

export async function createStateHistory(payload: {
  tenant_id: string;
  branch_id: string;
  order_id: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus;
  changed_by?: string;
  reason?: string;
}): Promise<void> {
  const { error } = await supabaseAdmin
    .from('order_state_history')
    .insert({
      tenant_id: payload.tenant_id,
      branch_id: payload.branch_id,
      order_id: payload.order_id,
      from_status: payload.from_status,
      to_status: payload.to_status,
      changed_by: payload.changed_by,
      reason: payload.reason,
    });

  if (error) {
    throw new AppError(`Failed to log order state audit history: ${error.message}`, 500, ErrorCode.INTERNAL_SERVER_ERROR);
  }
}
