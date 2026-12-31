import type { Request, Response } from 'express';
import { supabaseAdmin } from '../../../config/supabase';
import { ROLES } from '../../../types/rbac.types';
import { logger as log } from '../../../shared/utils/logger';

export interface SettingsPayload {
  tenant_id: string;
  branch_id: string | null;
  notify_new_order: boolean;
  notify_order_ready: boolean;
  notify_low_stock: boolean;
  notify_revenue: boolean;
  print_receipt: boolean;
  auto_accept: boolean;
  confirmation_sound: string;
  qr_auto_assign: boolean;
  gst_number: string;
  default_tax_basis_points: number;
  service_charge_basis_points: number;
  currency_code: string;
  timezone: string;
  locale: string;
  kitchen_printer_ip: string;
  counter_printer_ip: string;
  billing_printer_ip: string;
  printer_paper_width: string;
  updated_at: string;
  version_num: number;
}

const DEFAULT_OP_SETTINGS = {
  notify_new_order: true,
  notify_order_ready: true,
  notify_low_stock: false,
  notify_revenue: false,
  print_receipt: true,
  auto_accept: false,
  confirmation_sound: 'BEEP_01',
  qr_auto_assign: true,
  gst_number: '',
  default_tax_basis_points: 500,
  service_charge_basis_points: 0,
  kitchen_printer_ip: '',
  counter_printer_ip: '',
  billing_printer_ip: '',
  printer_paper_width: '80mm',
};

const VALID_SOUNDS = new Set(['BEEP_01', 'CHIME_01', 'BELL_01', 'SILENT']);
const VALID_PAPER_WIDTHS = new Set(['58mm', '80mm']);
const BOOL_KEYS = [
  'notify_new_order',
  'notify_order_ready',
  'notify_low_stock',
  'notify_revenue',
  'print_receipt',
  'auto_accept',
  'qr_auto_assign',
] as const;

export type RestaurantSettingsRow = {
  tenant_id: string;
  business_name?: string;
  tax_registration_number?: string | null;
  currency_code?: string | null;
  timezone?: string | null;
  locale?: string | null;
  notify_new_order?: boolean | null;
  notify_order_ready?: boolean | null;
  notify_low_stock?: boolean | null;
  notify_revenue?: boolean | null;
  print_receipt?: boolean | null;
  auto_accept?: boolean | null;
  confirmation_sound?: string | null;
  qr_auto_assign?: boolean | null;
  gst_number?: string | null;
  default_tax_basis_points?: number | null;
  service_charge_basis_points?: number | null;
  kitchen_printer_ip?: string | null;
  counter_printer_ip?: string | null;
  billing_printer_ip?: string | null;
  printer_paper_width?: string | null;
  version_num?: number | null;
  features_enabled?: Record<string, unknown> | null;
  updated_at?: string | null;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function readTenantDefaults(row: RestaurantSettingsRow): Record<string, unknown> {
  const features = asRecord(row.features_enabled);
  const legacyCfg = asRecord(features.system_settings);
  return {
    notify_new_order: row.notify_new_order ?? legacyCfg.notify_new_order ?? DEFAULT_OP_SETTINGS.notify_new_order,
    notify_order_ready: row.notify_order_ready ?? legacyCfg.notify_order_ready ?? DEFAULT_OP_SETTINGS.notify_order_ready,
    notify_low_stock: row.notify_low_stock ?? legacyCfg.notify_low_stock ?? DEFAULT_OP_SETTINGS.notify_low_stock,
    notify_revenue: row.notify_revenue ?? legacyCfg.notify_revenue ?? DEFAULT_OP_SETTINGS.notify_revenue,
    print_receipt: row.print_receipt ?? legacyCfg.print_receipt ?? DEFAULT_OP_SETTINGS.print_receipt,
    auto_accept: row.auto_accept ?? legacyCfg.auto_accept ?? DEFAULT_OP_SETTINGS.auto_accept,
    confirmation_sound: row.confirmation_sound ?? legacyCfg.confirmation_sound ?? DEFAULT_OP_SETTINGS.confirmation_sound,
    qr_auto_assign: row.qr_auto_assign ?? legacyCfg.qr_auto_assign ?? DEFAULT_OP_SETTINGS.qr_auto_assign,
    gst_number: (row.gst_number || row.tax_registration_number) ?? '',
    default_tax_basis_points:
      row.default_tax_basis_points ??
      legacyCfg.default_tax_basis_points ??
      DEFAULT_OP_SETTINGS.default_tax_basis_points,
    service_charge_basis_points:
      row.service_charge_basis_points ??
      legacyCfg.service_charge_basis_points ??
      DEFAULT_OP_SETTINGS.service_charge_basis_points,
    currency_code: row.currency_code ?? 'USD',
    timezone: row.timezone ?? 'UTC',
    locale: row.locale ?? 'en-US',
    kitchen_printer_ip: row.kitchen_printer_ip ?? legacyCfg.kitchen_printer_ip ?? '',
    counter_printer_ip: row.counter_printer_ip ?? legacyCfg.counter_printer_ip ?? '',
    billing_printer_ip: row.billing_printer_ip ?? legacyCfg.billing_printer_ip ?? '',
    printer_paper_width:
      row.printer_paper_width ??
      legacyCfg.printer_paper_width ??
      DEFAULT_OP_SETTINGS.printer_paper_width,
  };
}

export function buildSettingsResponse(
  row: RestaurantSettingsRow,
  tenantId: string,
  branchId: string | null = null
): SettingsPayload {
  const features = asRecord(row.features_enabled);
  const legacyCfg = asRecord(features.system_settings);
  const branchMap = asRecord(features.branch_settings);
  const branchOnly = branchId ? asRecord(branchMap[branchId]) : {};
  const tenantBase = readTenantDefaults(row);
  const merged = branchId ? { ...tenantBase, ...branchOnly } : tenantBase;

  const versionNum = branchId
    ? Number(branchOnly.version_num ?? 1)
    : Number(row.version_num ?? legacyCfg.version_num ?? 1);

  return {
    tenant_id: tenantId,
    branch_id: branchId,
    notify_new_order: Boolean(merged.notify_new_order),
    notify_order_ready: Boolean(merged.notify_order_ready),
    notify_low_stock: Boolean(merged.notify_low_stock),
    notify_revenue: Boolean(merged.notify_revenue),
    print_receipt: Boolean(merged.print_receipt),
    auto_accept: Boolean(merged.auto_accept),
    confirmation_sound: String(merged.confirmation_sound),
    qr_auto_assign: Boolean(merged.qr_auto_assign),
    gst_number: String(merged.gst_number ?? ''),
    default_tax_basis_points: Number(merged.default_tax_basis_points),
    service_charge_basis_points: Number(merged.service_charge_basis_points),
    currency_code: String(merged.currency_code ?? 'USD'),
    timezone: String(merged.timezone ?? 'UTC'),
    locale: String(merged.locale ?? 'en-US'),
    kitchen_printer_ip: String(merged.kitchen_printer_ip ?? ''),
    counter_printer_ip: String(merged.counter_printer_ip ?? ''),
    billing_printer_ip: String(merged.billing_printer_ip ?? ''),
    printer_paper_width: String(merged.printer_paper_width ?? '80mm'),
    updated_at: String(row.updated_at ?? new Date().toISOString()),
    version_num: versionNum,
  };
}

export function validateSettingsPatch(
  body: Record<string, unknown>
): { ok: true; patch: Record<string, unknown> } | { ok: false; message: string } {
  const patch: Record<string, unknown> = {};

  for (const key of BOOL_KEYS) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== 'boolean') {
        return { ok: false, message: `${key} must be a boolean` };
      }
      patch[key] = body[key];
    }
  }

  for (const bpKey of ['default_tax_basis_points', 'service_charge_basis_points'] as const) {
    if (body[bpKey] !== undefined) {
      const val = Number(body[bpKey]);
      if (!Number.isInteger(val) || val < 0 || val > 10000) {
        return { ok: false, message: `${bpKey} must be an integer between 0 and 10000` };
      }
      patch[bpKey] = val;
    }
  }

  if (body.currency_code !== undefined) {
    const code = String(body.currency_code).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) {
      return { ok: false, message: 'currency_code must be a 3-letter ISO code' };
    }
    patch.currency_code = code;
  }

  if (body.timezone !== undefined) {
    const tz = String(body.timezone).trim();
    if (!tz || tz.length > 64) {
      return { ok: false, message: 'timezone must be a non-empty IANA timezone' };
    }
    patch.timezone = tz;
  }

  if (body.locale !== undefined) {
    const locale = String(body.locale).trim();
    if (!locale || locale.length > 16) {
      return { ok: false, message: 'locale must be a valid locale tag' };
    }
    patch.locale = locale;
  }

  if (body.gst_number !== undefined) {
    const gst = String(body.gst_number).trim();
    if (gst.length > 32) {
      return { ok: false, message: 'gst_number must be at most 32 characters' };
    }
    patch.gst_number = gst;
  }

  if (body.confirmation_sound !== undefined) {
    const sound = String(body.confirmation_sound).trim();
    if (!VALID_SOUNDS.has(sound)) {
      return { ok: false, message: 'Invalid confirmation_sound' };
    }
    patch.confirmation_sound = sound;
  }

  if (body.printer_paper_width !== undefined) {
    const width = String(body.printer_paper_width).trim();
    if (!VALID_PAPER_WIDTHS.has(width)) {
      return { ok: false, message: 'printer_paper_width must be 58mm or 80mm' };
    }
    patch.printer_paper_width = width;
  }

  for (const printerKey of ['kitchen_printer_ip', 'counter_printer_ip', 'billing_printer_ip'] as const) {
    if (body[printerKey] !== undefined) {
      const value = String(body[printerKey]).trim();
      if (value.length > 128) {
        return { ok: false, message: `${printerKey} must be at most 128 characters` };
      }
      patch[printerKey] = value;
    }
  }

  return { ok: true, patch };
}

export function applySettingsPatch(
  existingRow: RestaurantSettingsRow,
  tenantId: string,
  branchId: string | null,
  patch: Record<string, unknown>,
  expectedVersion: number
):
  | { ok: true; dbUpdate: Record<string, unknown>; response: SettingsPayload }
  | { ok: false; status: 409; message: string } {
  const features = asRecord(existingRow.features_enabled);
  const legacyCfg = asRecord(features.system_settings);
  const branchMap = asRecord(features.branch_settings);
  const currentBranch = branchId ? asRecord(branchMap[branchId]) : {};
  const currentVersion = branchId
    ? Number(currentBranch.version_num ?? 1)
    : Number(existingRow.version_num ?? legacyCfg.version_num ?? 1);

  if (expectedVersion !== currentVersion) {
    return { ok: false, status: 409, message: 'Optimistic concurrency conflict' };
  }

  const nowIso = new Date().toISOString();
  let dbUpdate: Record<string, unknown>;

  if (branchId) {
    // Keep branch overrides in JSONB so restaurant_settings keeps 1 row per tenant_id for onboarding upserts.
    branchMap[branchId] = {
      ...currentBranch,
      ...patch,
      version_num: currentVersion + 1,
    };
    features.branch_settings = branchMap;
    dbUpdate = {
      features_enabled: features,
      updated_at: nowIso,
    };
  } else {
    dbUpdate = {
      ...patch,
      version_num: currentVersion + 1,
      updated_at: nowIso,
    };
    if (patch.gst_number !== undefined) {
      dbUpdate.tax_registration_number = patch.gst_number || null;
    }
  }

  const nextRow: RestaurantSettingsRow = {
    ...existingRow,
    ...dbUpdate,
    features_enabled: (dbUpdate.features_enabled as Record<string, unknown> | undefined) ?? existingRow.features_enabled,
    updated_at: nowIso,
  };

  return {
    ok: true,
    dbUpdate,
    response: buildSettingsResponse(nextRow, tenantId, branchId),
  };
}

function resolveTenantId(req: Request): { tenantId?: string; forbidden?: string } {
  const ctxTenant = req.context?.tenantId ?? undefined;
  const requested =
    (req.params.tenantId as string | undefined) ||
    (req.body?.tenant_id as string | undefined) ||
    (req.query?.tenant_id as string | undefined);

  if (req.context?.role === ROLES.SUPER_ADMIN) {
    return { tenantId: requested || ctxTenant };
  }
  if (requested && ctxTenant && requested !== ctxTenant) {
    return { forbidden: 'Cross-tenant settings access is forbidden' };
  }
  return { tenantId: ctxTenant };
}

async function ensureBranchBelongsToTenant(tenantId: string, branchId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('branches')
    .select('id')
    .eq('id', branchId)
    .eq('tenant_id', tenantId)
    .is('deleted_at', null)
    .maybeSingle();

  return !error && Boolean(data);
}

async function ensureRestaurantSettingsRow(tenantId: string): Promise<RestaurantSettingsRow> {
  const { data, error } = await supabaseAdmin
    .from('restaurant_settings')
    .select('*')
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (error && error.code !== 'PGRST116') {
    throw error;
  }
  if (data) {
    return data as RestaurantSettingsRow;
  }

  const { data: tenant, error: tenantError } = await supabaseAdmin
    .from('tenants')
    .select('name')
    .eq('id', tenantId)
    .maybeSingle();

  if (tenantError) {
    throw tenantError;
  }

  const initialRow = {
    tenant_id: tenantId,
    business_name: tenant?.name || 'Restaurant',
    ...DEFAULT_OP_SETTINGS,
    version_num: 1,
  };

  const { data: inserted, error: insertError } = await supabaseAdmin
    .from('restaurant_settings')
    .upsert(initialRow, { onConflict: 'tenant_id' })
    .select('*')
    .single();

  if (insertError) {
    throw insertError;
  }
  return inserted as RestaurantSettingsRow;
}

export async function getSettings(req: Request, res: Response): Promise<void> {
  try {
    const { tenantId, forbidden } = resolveTenantId(req);
    if (forbidden) {
      res.status(403).json({ success: false, error: { message: forbidden } });
      return;
    }
    if (!tenantId) {
      res.status(400).json({ success: false, error: { message: 'Missing tenantId' } });
      return;
    }

    const rawBranchId = typeof req.query.branch_id === 'string' ? req.query.branch_id.trim() : '';
    const branchId = rawBranchId || null;

    if (branchId && !(await ensureBranchBelongsToTenant(tenantId, branchId))) {
      res.status(404).json({ success: false, error: { message: 'Branch not found for tenant' } });
      return;
    }

    const row = await ensureRestaurantSettingsRow(tenantId);
    res.status(200).json({
      success: true,
      data: buildSettingsResponse(row, tenantId, branchId),
    });
  } catch (error) {
    log.error({ error }, 'Failed to fetch settings');
    res.status(500).json({ success: false, error: { message: 'Failed to load settings' } });
  }
}

export async function updateSettings(req: Request, res: Response): Promise<void> {
  try {
    const { tenantId, forbidden } = resolveTenantId(req);
    if (forbidden) {
      res.status(403).json({ success: false, error: { message: forbidden } });
      return;
    }
    if (!tenantId) {
      res.status(400).json({ success: false, error: { message: 'Missing tenantId' } });
      return;
    }

    const body = asRecord(req.body);
    const rawBranchId = typeof body.branch_id === 'string' ? body.branch_id.trim() : '';
    const branchId = rawBranchId || null;

    if (branchId && !(await ensureBranchBelongsToTenant(tenantId, branchId))) {
      res.status(404).json({ success: false, error: { message: 'Branch not found for tenant' } });
      return;
    }

    const validated = validateSettingsPatch(body);
    if (!validated.ok) {
      res.status(400).json({ success: false, error: { message: validated.message } });
      return;
    }

    const expectedVersion = Number(body.version_num ?? 1);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      res.status(400).json({ success: false, error: { message: 'Invalid version_num' } });
      return;
    }

    const existingRow = await ensureRestaurantSettingsRow(tenantId);
    const applied = applySettingsPatch(existingRow, tenantId, branchId, validated.patch, expectedVersion);
    if (!applied.ok) {
      res.status(409).json({ success: false, error: { message: applied.message } });
      return;
    }

    let updateQuery = supabaseAdmin
      .from('restaurant_settings')
      .update(applied.dbUpdate)
      .eq('tenant_id', tenantId);

    if (existingRow.updated_at) {
      updateQuery = updateQuery.eq('updated_at', existingRow.updated_at);
    }

    const { data: updatedRow, error: updateError } = await updateQuery.select('*').maybeSingle();
    if (updateError) {
      log.error({ tenantId, updateError }, 'Failed to update settings');
      res.status(500).json({ success: false, error: { message: 'Failed to update settings' } });
      return;
    }

    if (!updatedRow) {
      res.status(409).json({
        success: false,
        error: { message: 'Settings were modified concurrently. Please reload and retry.' },
      });
      return;
    }

    res.status(200).json({
      success: true,
      data: buildSettingsResponse(updatedRow as RestaurantSettingsRow, tenantId, branchId),
    });
  } catch (error) {
    log.error({ error }, 'Unexpected error in updateSettings');
    res.status(500).json({ success: false, error: { message: 'Internal server error' } });
  }
}
