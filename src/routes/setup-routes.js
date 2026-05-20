const { db } = require('../db');
const { ok, parseBody, required, asNumber } = require('../http-utils');
const { requireAuth } = require('../services/auth-service');
const { getSetting, setSetting, activeCompanyId } = require('../services/settings-service');
const { logEvent, logAuditChanges } = require('../services/log-service');
const { parseJsonField, isTruthy, getImportTableFromBody } = require('../services/import-service');
const { listImportTemplates, listSummaryRules } = require('../services/import-setup-service');
const {
  reportStructurePayload,
  normalizeReportStructure,
  normalizePrefixedCode,
  upsertReportGroup,
  deleteReportGroups,
  upsertReportCode,
  deleteReportCodes,
  importReportStructure,
} = require('../services/report-structure-service');
const { listValidationRules, saveValidationRules } = require('../services/validation-rule-service');

function nowIso() {
  return new Date().toISOString();
}

const DEFAULT_UI_LABELS = [
  ['Kezdőlap', 'Áttekintés', 'dashboard.title', 'Áttekintés', 'Overview'],
  ['Kezdőlap', 'Környezet', 'dashboard.environment', 'Környezet', 'Environment'],
  ['Főkönyv', 'Számlatükör', 'coa.title', 'Számlatükör', 'Chart of accounts'],
  ['Főkönyv', 'GL import', 'glImport.title', 'GL import', 'GL import'],
  ['Főkönyv', 'Főkönyvi kivonat', 'trialBalance.title', 'Főkönyvi kivonat', 'Trial balance'],
  ['Főkönyv', 'Árfolyamok', 'fx.title', 'Árfolyamok', 'Exchange rates'],
  ['Tervezés', 'Budget / Forecast', 'budget.title', 'Budget / Forecast', 'Budget / Forecast'],
  ['Tervezés', 'Riport', 'report.title', 'Riport', 'Report'],
  ['Adminisztráció', 'Cégek', 'companies.title', 'Cégek', 'Companies'],
  ['Adminisztráció', 'Felhasználók', 'users.title', 'Felhasználók', 'Users'],
  ['Adminisztráció', 'Munkamenetek', 'sessions.title', 'Munkamenetek', 'Sessions'],
  ['Adminisztráció', 'Naplók', 'logs.title', 'Naplók', 'Logs'],
  ['Adminisztráció', 'Beállítások', 'settings.title', 'Beállítások', 'Settings'],
  ['Adminisztráció', 'Validációs szabályok', 'validationRules.title', 'Validációs szabályok', 'Validation rules'],
  ['Adminisztráció', 'Backup', 'backup.title', 'Backup', 'Backup'],
  ['Saját fiók', 'Profil', 'profile.title', 'Profil', 'Profile'],
  ['Saját fiók', 'Kilépés', 'logout.title', 'Kilépés', 'Logout'],
];

function seedUiLabels(updatedBy = 'system') {
  const now = nowIso();
  const stmt = db.prepare(`
    INSERT INTO ui_labels (module, menu, label_key, hu, en, active, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(label_key) DO NOTHING
  `);
  DEFAULT_UI_LABELS.forEach(([module, menu, labelKey, hu, en]) => {
    stmt.run(module, menu, labelKey, hu, en, now, updatedBy);
  });
}

function listUiLabels() {
  seedUiLabels();
  return db.prepare(`
    SELECT id, module, menu, label_key AS labelKey, hu, en, active, updated_at AS updatedAt, updated_by AS updatedBy
    FROM ui_labels
    ORDER BY module COLLATE NOCASE, menu COLLATE NOCASE, label_key COLLATE NOCASE
  `).all();
}

function saveUiLabels(labels, username) {
  seedUiLabels(username);
  const rows = (Array.isArray(labels) ? labels : [])
    .map((row) => ({
      module: String(row.module || '').trim(),
      menu: String(row.menu || '').trim(),
      labelKey: String(row.labelKey || row.label_key || '').trim(),
      hu: String(row.hu || '').trim(),
      en: String(row.en || '').trim(),
      active: row.active === 0 || row.active === false || row.active === '0' ? 0 : 1,
    }))
    .filter((row) => row.labelKey && (row.module || row.menu || row.hu || row.en));
  const now = nowIso();
  const stmt = db.prepare(`
    INSERT INTO ui_labels (module, menu, label_key, hu, en, active, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(label_key) DO UPDATE SET
      module = excluded.module,
      menu = excluded.menu,
      hu = excluded.hu,
      en = excluded.en,
      active = excluded.active,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by
  `);
  db.exec('BEGIN');
  try {
    rows.forEach((row) => stmt.run(row.module, row.menu, row.labelKey, row.hu, row.en, row.active, now, username || ''));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return listUiLabels();
}

function stringValue(value) {
  return String(value ?? '').trim();
}

function importValue(row, names) {
  const entries = Object.entries(row || {});
  const normalizedNames = names.map((name) => String(name).trim().toLowerCase());
  for (const [key, value] of entries) {
    if (normalizedNames.includes(String(key).trim().toLowerCase())) return value;
  }
  return '';
}

function importedUiLabelsFromRows(rows) {
  return (rows || []).map((row) => ({
    module: stringValue(importValue(row, ['Modul', 'Module', 'module'])),
    menu: stringValue(importValue(row, ['Menü', 'Menu', 'menu'])),
    labelKey: stringValue(importValue(row, ['Kulcs', 'Key', 'Label key', 'labelKey', 'label_key'])),
    hu: stringValue(importValue(row, ['Magyar', 'Hungarian', 'hu'])),
    en: stringValue(importValue(row, ['Angol', 'English', 'English label', 'en'])),
    active: ['0', 'nem', 'false', 'no'].includes(String(importValue(row, ['Aktív', 'Active', 'active']) || '1').trim().toLowerCase()) ? 0 : 1,
  })).filter((row) => row.labelKey);
}

const REPORT_GROUP_AUDIT_FIELDS = [
  { key: 'name', label: 'Megnevezés' },
  { key: 'active', label: 'Aktív', boolean: true },
];

const REPORT_CODE_AUDIT_FIELDS = [
  { key: 'name', label: 'Riport kód elnevezés' },
  { key: 'statement_type', label: 'BS/PL' },
  { key: 'group1_code', label: 'Csoport1' },
  { key: 'group1_required', label: 'Csoport1 kötelező', boolean: true },
  { key: 'group2_code', label: 'Csoport2' },
  { key: 'group2_required', label: 'Csoport2 kötelező', boolean: true },
  { key: 'group3_code', label: 'Csoport3' },
  { key: 'group3_required', label: 'Csoport3 kötelező', boolean: true },
  { key: 'active', label: 'Aktív', boolean: true },
];

function reportGroupAuditRow(companyId, structureType, groupLevel, code) {
  return db.prepare(`
    SELECT id, structure_type, group_level, code, name, active
    FROM report_groups
    WHERE company_id = ? AND structure_type = ? AND group_level = ? AND code = ?
  `).get(companyId, structureType, groupLevel, code) || null;
}

function reportCodeAuditRow(companyId, structureType, code) {
  return db.prepare(`
    SELECT id, structure_type, code, name, statement_type, group1_code, group1_required,
           group2_code, group2_required, group3_code, group3_required, active
    FROM report_codes
    WHERE company_id = ? AND structure_type = ? AND code = ?
  `).get(companyId, structureType, code) || null;
}

async function handleSetupRoutes({
  req,
  res,
  url,
  method,
  route,
}) {
  if (route === '/api/import/templates' && method === 'GET') {
    requireAuth(req, 'USER');
    const importType = String(url.searchParams.get('importType') || 'coa').toLowerCase();
    const companyId = activeCompanyId();
    ok(res, { templates: listImportTemplates(importType, companyId) });
    return true;
  }

  if (route === '/api/import/templates' && method === 'POST') {
    const user = requireAuth(req, 'USER');
    const body = await parseBody(req);
    const importType = String(body.importType || 'coa').toLowerCase();
    const name = String(required(body.name, 'name')).trim();
    const mapping = parseJsonField(body.mapping || body.columnMapping, {});
    const selectedRuleIds = parseJsonField(body.selectedRuleIds, []);
    const companyId = activeCompanyId();
    db.prepare(`
      INSERT INTO import_templates
        (company_id, import_type, name, mapping_json, selected_rule_ids_json, include_summary_rows, include_inactive, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(company_id, import_type, name) DO UPDATE SET
        mapping_json = excluded.mapping_json,
        selected_rule_ids_json = excluded.selected_rule_ids_json,
        include_summary_rows = excluded.include_summary_rows,
        include_inactive = excluded.include_inactive,
        updated_at = excluded.updated_at
    `).run(
      companyId,
      importType,
      name,
      JSON.stringify(mapping),
      JSON.stringify(selectedRuleIds),
      isTruthy(body.includeSummaryRows) ? 1 : 0,
      isTruthy(body.includeInactive) ? 1 : 0,
      user.id,
      nowIso(),
      nowIso()
    );
    logEvent({ companyId, userId: user.id, username: user.username, severity: 'AUDIT', module: 'templates', action: 'save', details: `${importType}: ${name}` });
    ok(res, { templates: listImportTemplates(importType, companyId) });
    return true;
  }

  if (route.startsWith('/api/import/templates/') && method === 'DELETE') {
    const user = requireAuth(req, 'USER');
    const id = asNumber(route.split('/').pop(), 'id');
    const companyId = activeCompanyId();
    db.prepare('DELETE FROM import_templates WHERE id = ? AND company_id = ?').run(id, companyId);
    logEvent({ companyId, userId: user.id, username: user.username, severity: 'AUDIT', module: 'templates', action: 'delete', details: String(id) });
    ok(res, {});
    return true;
  }

  if (route === '/api/summary-rules' && method === 'GET') {
    requireAuth(req, 'USER');
    ok(res, { rules: listSummaryRules(false, activeCompanyId()) });
    return true;
  }

  if (route === '/api/summary-rules' && method === 'POST') {
    const user = requireAuth(req, 'USER');
    const body = await parseBody(req);
    const name = String(required(body.name, 'name')).trim();
    const companyId = activeCompanyId();
    db.prepare(`
      INSERT INTO summary_rules (company_id, name, rule_type, column_name, operator, match_value, active, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(company_id, name) DO UPDATE SET
        rule_type = excluded.rule_type,
        column_name = excluded.column_name,
        operator = excluded.operator,
        match_value = excluded.match_value,
        active = excluded.active,
        updated_at = excluded.updated_at
    `).run(
      companyId,
      name,
      String(body.ruleType || body.rule_type || 'summary').trim(),
      String(required(body.column || body.columnName, 'column')).trim(),
      String(body.operator || 'equals').trim(),
      String(required(body.value ?? body.matchValue, 'value')).trim(),
      body.active === false || body.enabled === false || body.active === 'false' ? 0 : 1,
      user.id,
      nowIso(),
      nowIso()
    );
    logEvent({ companyId, userId: user.id, username: user.username, severity: 'AUDIT', module: 'summary_rules', action: 'save', details: name });
    ok(res, { rules: listSummaryRules(false, companyId) });
    return true;
  }

  if (route.startsWith('/api/summary-rules/') && method === 'DELETE') {
    const user = requireAuth(req, 'USER');
    const id = asNumber(route.split('/').pop(), 'id');
    const companyId = activeCompanyId();
    db.prepare('DELETE FROM summary_rules WHERE id = ? AND company_id = ?').run(id, companyId);
    logEvent({ companyId, userId: user.id, username: user.username, severity: 'AUDIT', module: 'summary_rules', action: 'delete', details: String(id) });
    ok(res, { rules: listSummaryRules(false, companyId) });
    return true;
  }

  if (route === '/api/ui-labels' && method === 'GET') {
    requireAuth(req, 'ADMIN');
    ok(res, {
      labels: listUiLabels(),
      settings: {
        uiLanguage: getSetting('ui_language', 'hu'),
        uiTheme: getSetting('ui_theme', 'light'),
      },
    });
    return true;
  }

  if (route === '/api/ui-labels' && method === 'POST') {
    const user = requireAuth(req, 'ADMIN');
    const body = await parseBody(req);
    if (body.settings) {
      if (body.settings.uiLanguage !== undefined) setSetting('ui_language', body.settings.uiLanguage === 'en' ? 'en' : 'hu');
      if (body.settings.uiTheme !== undefined) setSetting('ui_theme', body.settings.uiTheme === 'dark' ? 'dark' : 'light');
    }
    const labels = saveUiLabels(body.labels || [], user.username);
    logEvent({
      companyId: activeCompanyId(),
      userId: user.id,
      username: user.username,
      severity: 'AUDIT',
      module: 'settings',
      action: 'ui_labels_save',
      details: `${labels.length} címke`,
    });
    ok(res, {
      labels,
      settings: {
        uiLanguage: getSetting('ui_language', 'hu'),
        uiTheme: getSetting('ui_theme', 'light'),
      },
    });
    return true;
  }

  if (route === '/api/ui-labels/import' && method === 'POST') {
    const user = requireAuth(req, 'ADMIN');
    const body = await parseBody(req);
    const importTable = getImportTableFromBody(body);
    const imported = importedUiLabelsFromRows(importTable.rows || []);
    const labels = saveUiLabels(imported, user.username);
    logEvent({
      companyId: activeCompanyId(),
      userId: user.id,
      username: user.username,
      severity: 'AUDIT',
      module: 'settings',
      action: 'ui_labels_import',
      details: `${imported.length} címke importálva`,
    });
    ok(res, { labels, imported: imported.length });
    return true;
  }

  if (route === '/api/master-data' && method === 'GET') {
    requireAuth(req, 'USER');
    const companyId = asNumber(url.searchParams.get('companyId') || getSetting('active_company_id'), 'companyId');
    ok(res, {
      structures: {
        management: reportStructurePayload(companyId, 'MGMT'),
        consolidation: reportStructurePayload(companyId, 'CONS'),
      },
    });
    return true;
  }

  if (route === '/api/validation-rules' && method === 'GET') {
    requireAuth(req, 'ADMIN');
    ok(res, listValidationRules(activeCompanyId()));
    return true;
  }

  if (route === '/api/validation-rules' && method === 'POST') {
    const user = requireAuth(req, 'ADMIN');
    const body = await parseBody(req);
    const companyId = activeCompanyId();
    const result = saveValidationRules(companyId, body.rules || [], user.id);
    logEvent({ companyId, userId: user.id, username: user.username, severity: 'AUDIT', module: 'validation', action: 'save_rules', details: `${(body.rules || []).length} szabaly` });
    ok(res, result);
    return true;
  }

  if (route === '/api/master-data/report-groups' && method === 'POST') {
    const user = requireAuth(req, 'ADMIN');
    const body = await parseBody(req);
    const companyId = activeCompanyId();
    const structureType = normalizeReportStructure(body.structureType || body.structure_type);
    const groupLevel = asNumber(body.groupLevel || body.group_level, 'groupLevel');
    const code = normalizePrefixedCode(required(body.code, 'code'), structureType, groupLevel);
    const before = reportGroupAuditRow(companyId, structureType, groupLevel, code);
    upsertReportGroup(companyId, structureType, groupLevel, code, required(body.name, 'name'), body.active, body.mode);
    const after = reportGroupAuditRow(companyId, structureType, groupLevel, code);
    logAuditChanges({
      companyId,
      user,
      table: 'report_groups',
      entityKey: `${structureType}/${groupLevel}/${code}`,
      action: before ? 'report_group_update' : 'report_group_create',
      before,
      after,
      fields: REPORT_GROUP_AUDIT_FIELDS,
    });
    ok(res, {});
    return true;
  }

  if (route === '/api/master-data/report-groups' && method === 'DELETE') {
    const user = requireAuth(req, 'ADMIN');
    const body = await parseBody(req);
    const companyId = activeCompanyId();
    const structureType = normalizeReportStructure(body.structureType || body.structure_type);
    const groupLevel = asNumber(body.groupLevel || body.group_level, 'groupLevel');
    const codes = [...new Set((Array.isArray(body.codes) ? body.codes : []).map((code) => normalizePrefixedCode(code, structureType, groupLevel)))];
    const beforeRows = codes.map((code) => reportGroupAuditRow(companyId, structureType, groupLevel, code)).filter(Boolean);
    const result = deleteReportGroups(companyId, structureType, groupLevel, codes);
    beforeRows.forEach((before) => {
      if (reportGroupAuditRow(companyId, structureType, groupLevel, before.code)) return;
      logAuditChanges({
        companyId,
        user,
        table: 'report_groups',
        entityKey: `${structureType}/${groupLevel}/${before.code}`,
        action: 'report_group_delete',
        before,
        after: {},
        fields: REPORT_GROUP_AUDIT_FIELDS,
      });
    });
    ok(res, result);
    return true;
  }

  if (route === '/api/master-data/report-codes' && method === 'POST') {
    const user = requireAuth(req, 'ADMIN');
    const body = await parseBody(req);
    const companyId = activeCompanyId();
    const structureType = normalizeReportStructure(body.structureType || body.structure_type);
    const code = normalizePrefixedCode(required(body.code, 'code'), structureType);
    const before = reportCodeAuditRow(companyId, structureType, code);
    upsertReportCode(companyId, structureType, { ...body, code });
    const after = reportCodeAuditRow(companyId, structureType, code);
    logAuditChanges({
      companyId,
      user,
      table: 'report_codes',
      entityKey: `${structureType}/${code}`,
      action: before ? 'report_code_update' : 'report_code_create',
      before,
      after,
      fields: REPORT_CODE_AUDIT_FIELDS,
    });
    ok(res, {});
    return true;
  }

  if (route === '/api/master-data/report-codes' && method === 'DELETE') {
    const user = requireAuth(req, 'ADMIN');
    const body = await parseBody(req);
    const companyId = activeCompanyId();
    const structureType = normalizeReportStructure(body.structureType || body.structure_type);
    const codes = [...new Set((Array.isArray(body.codes) ? body.codes : []).map((code) => normalizePrefixedCode(code, structureType)))];
    const beforeRows = codes.map((code) => reportCodeAuditRow(companyId, structureType, code)).filter(Boolean);
    const result = deleteReportCodes(companyId, structureType, codes);
    beforeRows.forEach((before) => {
      if (reportCodeAuditRow(companyId, structureType, before.code)) return;
      logAuditChanges({
        companyId,
        user,
        table: 'report_codes',
        entityKey: `${structureType}/${before.code}`,
        action: 'report_code_delete',
        before,
        after: {},
        fields: REPORT_CODE_AUDIT_FIELDS,
      });
    });
    ok(res, result);
    return true;
  }

  if (route === '/api/master-data/report-codes/import' && method === 'POST') {
    const user = requireAuth(req, 'ADMIN');
    const body = await parseBody(req);
    const companyId = activeCompanyId();
    const result = importReportStructure(companyId, body.structureType || body.structure_type, body, user);
    logEvent({
      companyId,
      userId: user.id,
      username: user.username,
      severity: result.accepted ? 'AUDIT' : 'WARNING',
      module: 'master_data',
      action: 'import_report_structure',
      details: `${body.structureType || body.structure_type}: ${result.batchId || 'rejected'} / ${result.imported || 0}`,
    });
    ok(res, result);
    return true;
  }

  return false;
}

module.exports = { handleSetupRoutes };
