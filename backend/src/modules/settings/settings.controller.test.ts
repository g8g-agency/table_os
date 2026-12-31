import assert from 'node:assert/strict';
import {
  applySettingsPatch,
  buildSettingsResponse,
  type RestaurantSettingsRow,
  validateSettingsPatch,
} from './controllers/settings.controller';

const tenantId = 'tenant-1';
const branchId = 'branch-1';

const baseRow: RestaurantSettingsRow = {
  tenant_id: tenantId,
  currency_code: 'INR',
  timezone: 'Asia/Kolkata',
  locale: 'en-IN',
  tax_registration_number: '27AAACH0000Z1Z5',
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
  version_num: 1,
  features_enabled: { business_type: 'Cafe / Bakery' },
  updated_at: '2026-12-01T00:00:00.000Z',
};

// 1. Validation checks
assert.equal(validateSettingsPatch({ currency_code: 'usd' }).ok, true);
assert.equal(validateSettingsPatch({ currency_code: 'INVALID' }).ok, false);
assert.equal(validateSettingsPatch({ default_tax_basis_points: 10001 }).ok, false);
assert.equal(validateSettingsPatch({ service_charge_basis_points: 500 }).ok, true);
assert.equal(validateSettingsPatch({ printer_paper_width: '58mm' }).ok, true);
assert.equal(validateSettingsPatch({ printer_paper_width: '90mm' }).ok, false);

// 2. Tenant patch writes flat columns, preserves features_enabled, syncs GST, bumps version_num
const validPatch = validateSettingsPatch({
  auto_accept: true,
  currency_code: 'USD',
  gst_number: '29AABCU9603R1ZM',
  service_charge_basis_points: 250,
  billing_printer_ip: '192.168.1.50',
});
assert.equal(validPatch.ok, true);
if (!validPatch.ok) throw new Error('Expected valid patch');

const applied = applySettingsPatch(baseRow, tenantId, null, validPatch.patch, 1);
assert.equal(applied.ok, true);
if (!applied.ok) throw new Error('Expected apply to succeed');
assert.equal(applied.dbUpdate.auto_accept, true);
assert.equal(applied.dbUpdate.currency_code, 'USD');
assert.equal(applied.dbUpdate.gst_number, '29AABCU9603R1ZM');
assert.equal(applied.dbUpdate.tax_registration_number, '29AABCU9603R1ZM');
assert.equal(applied.dbUpdate.service_charge_basis_points, 250);
assert.equal(applied.dbUpdate.billing_printer_ip, '192.168.1.50');
assert.equal(applied.dbUpdate.version_num, 2);
assert.equal(applied.response.auto_accept, true);
assert.equal(applied.response.service_charge_basis_points, 250);
assert.equal(applied.response.version_num, 2);

// 3. Stale OCC version rejected with 409
const updatedRow: RestaurantSettingsRow = {
  ...baseRow,
  ...(applied.dbUpdate as Partial<RestaurantSettingsRow>),
};
assert.equal(
  (updatedRow.features_enabled as Record<string, unknown>).business_type,
  'Cafe / Bakery'
);

const stale = applySettingsPatch(updatedRow, tenantId, null, { auto_accept: false }, 1);
assert.equal(stale.ok, false);
if (!stale.ok) assert.equal(stale.status, 409);

// 4. Branch inheritance reads tenant flat columns and writes branch overrides to JSONB
const inheritedBranch = buildSettingsResponse(updatedRow, tenantId, branchId);
assert.equal(inheritedBranch.auto_accept, true);
assert.equal(inheritedBranch.billing_printer_ip, '192.168.1.50');
assert.equal(inheritedBranch.version_num, 1);

const branchApplied = applySettingsPatch(
  updatedRow,
  tenantId,
  branchId,
  { kitchen_printer_ip: '192.168.1.99' },
  1
);
assert.equal(branchApplied.ok, true);
if (!branchApplied.ok) throw new Error('Expected branch apply to succeed');
assert.equal(branchApplied.response.kitchen_printer_ip, '192.168.1.99');
assert.equal(branchApplied.response.auto_accept, true);
assert.equal(branchApplied.response.version_num, 2);

console.log('PASS: flat-column settings controller validation, OCC, GST sync, and branch inheritance');
