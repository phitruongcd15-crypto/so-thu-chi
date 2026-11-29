/**
 * SỔ THU CHI – Backend Google Apps Script (gắn trực tiếp vào Google Sheet)
 * Dữ liệu lưu trong các sheet: Wallets, Categories, Transactions, Budgets, Planned (dự kiến), Goals (mục tiêu), Push + Settings (thông báo).
 * Giao diện PWA gọi API này bằng POST (text/plain, JSON) kèm "mã truy cập".
 */

const SCHEMA = {
  Wallets: ['id', 'name', 'icon', 'initial'],
  Categories: ['id', 'name', 'type', 'icon', 'sort', 'parentId'],
  Transactions: ['id', 'date', 'type', 'amount', 'walletId', 'toWalletId', 'categoryId', 'note', 'createdAt'],
  Budgets: ['id', 'categoryId', 'amount'],
  Planned: ['id', 'type', 'amount', 'walletId', 'categoryId', 'note', 'due', 'repeat', 'status', 'createdAt'],
  Goals: ['id', 'name', 'amount'],
  Push: ['id', 'sub', 'createdAt'],
  Settings: ['id', 'value']
};
const NUMERIC = { initial: 1, sort: 1, amount: 1 };

/* ============ Menu trong Google Sheet ============ */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('💰 Sổ Thu Chi')
    .addItem('Khởi tạo / kiểm tra dữ liệu', 'setup')
    .addItem('Hiện URL & mã truy cập', 'showInfo')
    .addItem('Tạo mã truy cập mới', 'resetKey')
    .addItem('Nạp danh mục mẫu (thay thế danh mục hiện tại)', 'resetCategories')
    .addToUi();
}

function setup() {
  ensureSheets_();
  getKey_();
  showInfo();
}

function showInfo() {
  const url = ScriptApp.getService().getUrl();
  const msg =
    'URL Web App:\n' + (url || '(chưa triển khai – vào Triển khai > Tùy chọn triển khai mới > Ứng dụng web)') +
    '\n\nMÃ TRUY CẬP:\n' + getKey_() +
    '\n\nNhập 2 giá trị này vào app lần đầu tiên. Không chia sẻ cho người khác.';
  try { SpreadsheetApp.getUi().alert('Sổ Thu Chi', msg, SpreadsheetApp.getUi().ButtonSet.OK); }
  catch (e) { Logger.log(msg); }
}

function resetKey() {
  PropertiesService.getScriptProperties().deleteProperty('API_KEY');
  showInfo();
}

function getKey_() {
  const p = PropertiesService.getScriptProperties();
  let k = p.getProperty('API_KEY');
  if (!k) {
    k = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    p.setProperty('API_KEY', k);
  }
  return k;
}

/* ============ Web App ============ */
// Mở trực tiếp URL Web App => trả về giao diện (file index.html trong dự án)
function doGet(e) {
  if (e && e.parameter && e.parameter.action === 'ping') return json_({ ok: true });
  return HtmlService.createTemplateFromFile('index').evaluate()
    .setTitle('Sổ Thu Chi')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function doPost(e) {
  let out;
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(25000);
    const req = JSON.parse(e.postData.contents);
    if (!req.key || req.key !== getKey_()) throw new Error('Sai mã truy cập');
    out = route_(req);
  } catch (err) {
    out = { ok: false, error: String(err && err.message || err) };
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
  return json_(out);
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function route_(req) {
  switch (req.action) {
    case 'ping':
      return { ok: true };
    case 'bootstrap':
      ensureSheets_();
      return { ok: true, data: readAll_() };
    case 'batch': {
      ensureSheets_();
      const ops = req.ops || [];
      ops.forEach(applyOp_);
      SpreadsheetApp.flush();
      return { ok: true, applied: ops.length };
    }
    case 'setPrefs':
      ensureSheets_();
      upsert_('Settings', { id: 'prefs', value: JSON.stringify(req.prefs || {}) });
      return { ok: true };
    case 'pushSub': {
      ensureSheets_();
      const sub = req.sub || {};
      if (!sub.endpoint) throw new Error('Thiếu endpoint');
      upsert_('Push', { id: hash_(sub.endpoint), sub: JSON.stringify(sub), createdAt: new Date().toISOString() });
      return { ok: true };
    }
    case 'pushUnsub':
      ensureSheets_();
      remove_('Push', hash_(req.endpoint || ''));
      return { ok: true };
    case 'pushGone':
      (req.ids || []).forEach(function (id) { remove_('Push', id); });
      return { ok: true };
    case 'pushState': {
      ensureSheets_();
      const subs = readSheet_('Push').map(function (r) { let s = null; try { s = JSON.parse(r.sub); } catch (e) {} return { id: r.id, sub: s }; })
        .filter(function (x) { return x.sub && x.sub.endpoint; });
      return { ok: true, data: readAll_(), subs: subs, tz: Session.getScriptTimeZone() };
    }
    default:
      throw new Error('Hành động không hợp lệ');
  }
}

/* ============ Đọc / ghi ============ */
function applyOp_(op) {
  if (!SCHEMA[op.sheet]) throw new Error('Sheet không hợp lệ: ' + op.sheet);
  if (op.op === 'upsert') upsert_(op.sheet, op.row);
  else if (op.op === 'remove') remove_(op.sheet, op.id);
  else throw new Error('Thao tác không hợp lệ');
}

function findRow_(sh, id) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return -1;
  const ids = sh.getRange(2, 1, n, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) return i + 2;
  return -1;
}

function upsert_(name, row) {
  if (!row || !row.id) throw new Error('Thiếu id');
  const sh = sheet_(name), cols = SCHEMA[name];
  const vals = [cols.map(function (c) {
    let v = row[c];
    if (NUMERIC[c]) return Number(v) || 0;
    return v === undefined || v === null ? '' : String(v);
  })];
  const r = findRow_(sh, row.id);
  sh.getRange(r > 0 ? r : sh.getLastRow() + 1, 1, 1, cols.length).setValues(vals);
}

function remove_(name, id) {
  const sh = sheet_(name);
  const r = findRow_(sh, id);
  if (r > 0) sh.deleteRow(r);
}

function hash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(s)).map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}

function readAll_() {
  const d = {};
  d.wallets = readSheet_('Wallets');
  d.categories = readSheet_('Categories').sort(function (a, b) { return (a.sort || 0) - (b.sort || 0); });
  d.transactions = readSheet_('Transactions');
  d.budgets = readSheet_('Budgets');
  d.planned = readSheet_('Planned');
  d.goals = readSheet_('Goals');
  d.prefs = {};
  readSheet_('Settings').forEach(function (r) { if (r.id === 'prefs') { try { d.prefs = JSON.parse(r.value); } catch (e) {} } });
  return d;
}

function readSheet_(name) {
  const sh = sheet_(name), cols = SCHEMA[name], n = sh.getLastRow() - 1;
  if (n < 1) return [];
  const tz = Session.getScriptTimeZone();
  return sh.getRange(2, 1, n, cols.length).getValues()
    .filter(function (r) { return r[0] !== ''; })
    .map(function (r) {
      const o = {};
      cols.forEach(function (c, i) {
        let v = r[i];
        if (v instanceof Date) v = Utilities.formatDate(v, tz, c === 'createdAt' ? "yyyy-MM-dd'T'HH:mm:ss" : 'yyyy-MM-dd');
        o[c] = v;
      });
      return o;
    });
}

function sheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('Thiếu sheet ' + name);
  return sh;
}

/* ============ Khởi tạo sheet + dữ liệu mẫu ============ */
function ensureSheets_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let created = false;
  Object.keys(SCHEMA).forEach(function (name) {
    if (ss.getSheetByName(name)) return;
    created = true;
    const sh = ss.insertSheet(name), cols = SCHEMA[name];
    sh.getRange(1, 1, 1, cols.length).setValues([cols])
      .setFontWeight('bold').setBackground('#2db84b').setFontColor('#ffffff');
    // Cột chữ để Sheets không tự đổi ngày/chuỗi bắt đầu bằng "=" thành công thức
    cols.forEach(function (c, i) {
      if (!NUMERIC[c]) sh.getRange(2, i + 1, Math.max(sh.getMaxRows() - 1, 1), 1).setNumberFormat('@');
    });
    sh.setFrozenRows(1);
    const seed = seed_(name);
    if (seed.length) {
      sh.getRange(2, 1, seed.length, cols.length).setValues(seed.map(function (o) {
        return cols.map(function (c) { return o[c] === undefined ? '' : o[c]; });
      }));
    }
  });
  if (created) {
    ['Sheet1', 'Trang tính1', 'Trang tính 1'].forEach(function (n) {
      const s = ss.getSheetByName(n);
      if (s && s.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(s);
    });
  }
  migrate_();
}

/* ============ Danh mục mẫu (nhóm cha → nhóm con) ============ */
// [tên, biểu tượng, [danh mục con]]
const CAT_TREE = {
  expense: [
    ['Các chi phí khác', '📦'],
    ['Rút tiền', '🏧'],
    ['Home', '🏠', [
      ['Bảo hiểm sức khoẻ', '🩺'], ['Mầm non', '🧒'], ['Phụ huynh', '👪'], ['Picnic, nghỉ dưỡng', '🏖️'],
      ['Điện sinh hoạt', '💡'], ['Gia đình : Tiền thực phẩm mua thêm', '🛒'], ['Gia đình', '🏡']
    ]],
    ['Works', '💼', [
      ['Xăng oto', '⛽'], ['Bảo trì, sửa chữa, chi phí xe khác', '🔧'], ['Chi phí đi làm khác', '🧾'],
      ['Chi phí đi làm khác A', '🧾'], ['Xăng xe máy', '🛵'], ['Điện thoại, internet', '📶'],
      ['Đăng kiểm, bảo hiểm, đường bộ', '🚗'], ['Chi phí công tác', '🧳'],
      ['CP đi làm: tiếp khách, ủng hộ', '🤝'], ['Chi phí OFF team', '🍻'],
      ['Đầu tư ngắn hạn SLL', '📈'], ['Nhà ở', '🏛️']
    ]],
    ['Finance', '💰', [['Phí thẻ tín dụng', '💳'], ['Trả lãi ngân hàng', '🏦']]],
    ['Kinh tế gia đình', '🪴', [['Vật nuôi, cây trồng', '🐶']]],
    ['Capex', '🛠️', [['Mua sắm, sửa chữa lớn', '🛍️']]],
    ['Other', '🎲', [['Chi tiêu cá nhân khác', '👤'], ['CP khác : Hiếu, hỷ, tiếp khách', '🎁']]],
    ['Dự phòng rủi ro', '🚑', [['Chi phí y tế + rủi ro ( nếu có)', '💊'], ['Chi phí rủi ro', '⚠️']]],
    ['Đam mê', '🎯'],
    ['Giải ngân', '📊', [
      ['Tiết kiệm ( tiền mặt)', '🐷'], ['Tiết kiệm FWD', '🛡️'], ['Trả nợ ngân hàng', '🏦'], ['Đầu tư mới', '🚀']
    ]],
    ['Đam mê, sở thích', '🎸'],
    ['Cho vay', '💸'],
    ['Trả nợ', '💳']
  ],
  income: [
    ['Lương', '💵'], ['Thu nhập khác', '📦'], ['Thu lãi', '🪙'], ['Được tặng', '🎁'],
    ['Thưởng', '🏅'], ['Bán đồ', '🏷️'], ['Thu nợ', '🤲'], ['Đi vay', '🏦']
  ]
};

// Mã danh mục của bản mẫu cũ (để tự nâng cấp nếu bạn chưa nhập giao dịch nào)
const LEGACY_IDS = {};
['an_uong', 'di_chuyen', 'mua_sam', 'hoa_don', 'nha_o', 'suc_khoe', 'giao_duc', 'giai_tri', 'qua_tang',
 'gia_dinh', 'du_lich', 'chi_khac', 'luong', 'thuong', 'dau_tu', 'ban_do', 'thu_khac']
  .forEach(function (k) { LEGACY_IDS['c_' + k] = 1; });

function categoryRows_() {
  const out = [];
  [['expense', 'e', 0], ['income', 'i', 1000]].forEach(function (t) {
    let n = 0, sort = t[2];
    CAT_TREE[t[0]].forEach(function (g) {
      n++;
      const pid = 'c_' + t[1] + n;
      out.push({ id: pid, name: g[0], type: t[0], icon: g[1], sort: ++sort, parentId: '' });
      (g[2] || []).forEach(function (k, j) {
        out.push({ id: pid + '_' + (j + 1), name: k[0], type: t[0], icon: k[1], sort: ++sort, parentId: pid });
      });
    });
  });
  return out;
}

function seed_(name) {
  if (name === 'Wallets') return [{ id: 'w_cash', name: 'Tiền mặt', icon: '💵', initial: 0 }];
  if (name === 'Categories') return categoryRows_();
  return [];
}

// Thêm cột còn thiếu (sheet tạo từ bản cũ) + tự nâng cấp danh mục mẫu cũ
function migrate_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SCHEMA).forEach(function (name) {
    const sh = ss.getSheetByName(name), cols = SCHEMA[name];
    const head = sh.getRange(1, 1, 1, cols.length).getValues()[0];
    cols.forEach(function (c, i) {
      if (head[i] === '' || head[i] === undefined) {
        sh.getRange(1, i + 1).setValue(c).setFontWeight('bold').setBackground('#2db84b').setFontColor('#ffffff');
        if (!NUMERIC[c]) sh.getRange(2, i + 1, Math.max(sh.getMaxRows() - 1, 1), 1).setNumberFormat('@');
      }
    });
  });
  const cats = readSheet_('Categories');
  if (cats.length && cats.every(function (c) { return LEGACY_IDS[c.id]; }) &&
      readSheet_('Transactions').length === 0 &&
      readSheet_('Budgets').every(function (b) { return !b.categoryId; })) {
    reseedCategories_();
  }
}

function reseedCategories_() {
  const sh = sheet_('Categories'), cols = SCHEMA.Categories, n = sh.getLastRow() - 1;
  if (n > 0) sh.getRange(2, 1, n, cols.length).clearContent();
  const rows = categoryRows_(), ids = {};
  sh.getRange(2, 1, rows.length, cols.length).setValues(rows.map(function (o) {
    ids[o.id] = 1;
    return cols.map(function (c) { return o[c] === undefined ? '' : o[c]; });
  }));
  readSheet_('Budgets').forEach(function (b) { if (b.categoryId && !ids[b.categoryId]) remove_('Budgets', b.id); });
}

// Menu: thay toàn bộ danh mục bằng bộ mẫu
function resetCategories() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.alert('Nạp danh mục mẫu',
    'Thay TOÀN BỘ danh mục hiện tại bằng bộ danh mục mẫu?\nGiao dịch cũ thuộc danh mục bị xóa sẽ hiện là "Chưa phân loại".',
    ui.ButtonSet.YES_NO);
  if (r !== ui.Button.YES) return;
  ensureSheets_();
  reseedCategories_();
  ui.alert('Đã nạp danh mục mẫu. Mở lại app để cập nhật.');
}
