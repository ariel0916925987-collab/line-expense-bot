// 室友記帳 LINE Bot — 只用 Node.js 內建模組，零外部依賴
// 用法：LINE_CHANNEL_SECRET=xxx LINE_CHANNEL_ACCESS_TOKEN=yyy node server.js
// Webhook：POST /webhook ，健康檢查：GET /health
//
// 指令（在群組裡 @Bot 後打，或直接打，Bot 會先過濾 @提及）：
//   我是 Lo            — 登記你的名字（室友也要各打一次）
//   午餐 300           — 記一筆，預設均分
//   水電 1200 7:3      — 記一筆，按 7:3 分（第一個是付款人佔比）
//   晚餐 450 個人       — 記一筆，只有付款人自己負擔，不分帳
//   明細 / 列表         — 最近 10 筆
//   本月               — 本月總支出與每人分攤
//   結算 / 對帳         — 誰還欠誰多少
//   刪除 3 / 刪除最後一筆 — 刪一筆
//   匯出 / 匯出 本月 / 匯出 2026-12 — 產生真正的 .xlsx 下載連結（10 分鐘有效）
//   幫助 / 說明         — 指令一覽
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PORT = Number(process.env.PORT || 3000);
const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET || '';
const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
// Render 會自動帶 RENDER_EXTERNAL_URL；本機測試時用 PUBLIC_URL 或預設值
const BASE_URL = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || 'https://line-expense-bot-9ytx.onrender.com').replace(/\/$/, '');

// ---------- 資料層（JSON 檔，每個群組一份） ----------
function loadData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return { groups: {} }; }
}
function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2) + '\n');
}
function groupState(data, groupId) {
  if (!data.groups[groupId]) data.groups[groupId] = { members: {}, expenses: [], nextId: 1, settled: [] };
  if (!data.groups[groupId].settled) data.groups[groupId].settled = [];
  return data.groups[groupId];
}

// ---------- 指令解析 ----------
function stripMention(text) {
  // LINE @提及會以 "@名字 " 開頭；也可能附帶 mention 物件，這裡只做文字層面的清理
  return text.replace(/^@\S+\s+/, '').trim();
}
function parseExpense(text) {
  // 項目 金額 [7:3 | 個人 | 均分]
  const m = text.match(/^(.+?)\s+(\d+(?:\.\d+)?)\s*(.*)$/);
  if (!m) return null;
  const item = m[1].trim();
  const amount = Number(m[2]);
  const rest = (m[3] || '').trim();
  if (!item || !Number.isFinite(amount) || amount <= 0) return null;
  if (/^(個人|自己|自付|不分)$/.test(rest)) return { item, amount, mode: 'personal' };
  const ratio = rest.match(/^(\d+)\s*[:：]\s*(\d+)$/);
  if (ratio) return { item, amount, mode: 'ratio', ratio: [Number(ratio[1]), Number(ratio[2])] };
  return { item, amount, mode: 'equal' };
}
function sharesFor(expense, memberIds, payerId) {
  const shares = {};
  if (expense.mode === 'personal') {
    for (const id of memberIds) shares[id] = id === payerId ? expense.amount : 0;
    return shares;
  }
  if (expense.mode === 'ratio' && memberIds.length === 2) {
    const [a, b] = expense.ratio; const total = a + b;
    const others = memberIds.filter(id => id !== payerId);
    shares[payerId] = Math.round(expense.amount * a / total);
    shares[others[0]] = expense.amount - shares[payerId];
    return shares;
  }
  // 均分：四捨五入到元，最後一人補差額，總和一定等於金額
  const per = Math.floor(expense.amount / memberIds.length);
  let rest = expense.amount;
  memberIds.forEach((id, i) => {
    shares[id] = i === memberIds.length - 1 ? rest : per;
    rest -= shares[id];
  });
  return shares;
}
function balances(state) {
  const net = {}; // 付了多少 - 該分攤多少，正數 = 別人欠他
  for (const id of Object.keys(state.members)) net[id] = 0;
  for (const e of state.expenses) {
    net[e.payerId] = (net[e.payerId] || 0) + e.amount;
    for (const [id, share] of Object.entries(e.shares)) net[id] = (net[id] || 0) - share;
  }
  return net;
}
function nameOf(state, id) { return state.members[id] || id.slice(0, 8); }
function fmt(n) { return Math.round(n).toLocaleString('zh-TW'); }
function fmtDate(ts) {
  return new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts)).replace(/\//g, '-');
}
function currentYm() {
  return new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit' }).format(new Date()).replace(/\//g, '-');
}
function modeLabel(e) {
  if (e.mode === 'personal') return '個人';
  if (e.mode === 'ratio') return e.ratio ? e.ratio.join(':') : '按比例';
  return '均分';
}

// ---------- 真正的 .xlsx（零外部依賴：xlsx 就是 ZIP + XML，用 zlib 打包） ----------
const CRC_TABLE = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = ~0;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (~c) >>> 0;
}
function zipEntries(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const content = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const compressed = zlib.deflateRawSync(content);
    const crc = crc32(content);
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(0, 12); central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36); central.writeUInt32LE(0, 38); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10); end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
function escXml(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function colName(i) { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
function sheetXml(rows) {
  const body = rows.map((row, ri) => '<row r="' + (ri + 1) + '">' + row.map((v, ci) => {
    const ref = colName(ci) + (ri + 1);
    const header = ri === 0 ? ' s="1"' : '';
    if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${header}><v>${v}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${header}><is><t>${escXml(v)}</t></is></c>`;
  }).join('') + '</row>').join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + body + '</sheetData></worksheet>';
}
function buildXlsx(sheets) {
  const entries = [
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + sheets.map((s, i) => `<sheet name="${escXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') + `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>' },
  ];
  sheets.forEach((s, i) => entries.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows) }));
  return zipEntries(entries);
}

// ---------- 匯出 Excel：明細（含已結清）＋ 未結清結算 ----------
function buildExportXlsx(state, ym, list) {
  const memberIds = Object.keys(state.members);
  const detailHeader = ['日期', '編號', '付款人', '項目', '金額', '分攤方式', ...memberIds.map(id => nameOf(state, id) + ' 應付'), '狀態'];
  const detailRows = list.map(e => [
    fmtDate(e.ts), e.id, nameOf(state, e.payerId), e.item, e.amount, modeLabel(e),
    ...memberIds.map(id => e.shares[id] || 0), e.settledAt ? '已結清' : '未結清',
  ]);
  const total = list.reduce((s, e) => s + e.amount, 0);
  detailRows.push(['', '', '', '合計', total, '', ...memberIds.map(id => list.reduce((s, e) => s + (e.shares[id] || 0), 0)), '']);
  const net = balances(state); // 只算未結清的
  const settleRows = [['成員', '已付總額（未結清）', '應分攤總額（未結清）', '多付（+）／少付（-）']];
  for (const id of memberIds) {
    const paid = state.expenses.filter(e => e.payerId === id).reduce((s, e) => s + e.amount, 0);
    const share = state.expenses.reduce((s, e) => s + (e.shares[id] || 0), 0);
    settleRows.push([nameOf(state, id), paid, share, net[id] || 0]);
  }
  const label = ym ? ym + '・' : '';
  return buildXlsx([
    { name: '明細', rows: [detailHeader, ...detailRows] },
    { name: '結算（未結清）', rows: settleRows },
  ]);
}

// 一次性下載連結：token 10 分鐘有效，存在記憶體裡，不寫進 data.json
const exportTokens = new Map();
function sweepExportTokens() {
  const now = Date.now();
  for (const [t, v] of exportTokens) if (v.expiresAt <= now) exportTokens.delete(t);
}
function exportText(data, groupId, rawText, baseUrl) {
  const text = stripMention(rawText.trim());
  const m = text.match(/^匯出(?:\s+(.*))?$/);
  if (!m) return null;
  const arg = (m[1] || '').trim();
  let ym = null;
  if (arg === '' || arg === '全部' || arg === '所有') ym = null;
  else if (arg === '本月') ym = currentYm();
  else if (/^\d{4}[-/]\d{1,2}$/.test(arg)) { const [y, mo] = arg.split(/[-/]/); if (+mo < 1 || +mo > 12) return '匯出格式不對喔，月份要是 01 到 12。'; ym = `${y}-${mo.padStart(2, '0')}`; }
  else if (/^\d{4}年\d{1,2}月$/.test(arg)) { const [, y, mo] = arg.match(/^(\d{4})年(\d{1,2})月$/); if (+mo < 1 || +mo > 12) return '匯出格式不對喔，月份要是 01 到 12。'; ym = `${y}-${mo.padStart(2, '0')}`; }
  else return '匯出格式不對喔，打「匯出」匯出全部，「匯出 本月」匯出這個月，或「匯出 2026-12」匯出指定月份。';
  const state = groupState(data, groupId);
  const all = [...(state.settled || []), ...state.expenses].sort((a, b) => a.ts - b.ts);
  if (!all.length) return '目前還沒有任何支出可以匯出。';
  const list = ym ? all.filter(e => fmtDate(e.ts).slice(0, 7) === ym) : all;
  if (!list.length) return `${ym} 沒有任何支出可以匯出。`;
  const label = ym || '全部';
  const total = list.reduce((s, e) => s + e.amount, 0);
  const buffer = buildExportXlsx(state, ym, list);
  sweepExportTokens();
  const token = crypto.randomBytes(16).toString('hex');
  const filename = `記帳匯出_${label}_${fmtDate(Date.now())}.xlsx`;
  exportTokens.set(token, { buffer, filename, expiresAt: Date.now() + 10 * 60 * 1000 });
  return `📊 已產生 Excel（${label}，共 ${list.length} 筆，總支出 $${fmt(total)}）\n點下面連結下載，10 分鐘內有效：\n${baseUrl}/export/${token}\n\n在 LINE 裡點開連結就會下載 .xlsx 檔，用 Excel 或 Google 試算表都可以開。`;
}

// ---------- 訊息處理（純函式，方便測試） ----------
function handleText(data, groupId, userId, rawText) {
  const state = groupState(data, groupId);
  const text = stripMention(rawText.trim());
  if (!text) return null;

  if (/^(幫助|說明|help|指令)$/i.test(text)) {
    return [
      '📒 室友記帳用法',
      '先登記：我是 Lo（室友也要打一次）',
      '記帳：午餐 300',
      '按比例：水電 1200 7:3',
      '自己付：晚餐 450 個人',
      '看明細：明細',
      '看本月：本月',
      '結算：結算',
      '刪除：刪除 3 或 刪除最後一筆',
      '匯出 Excel：匯出（全部）／匯出 本月／匯出 2026-12',
      '結清已付：結清 → 再打「結清 確認」',
      '看已結清：已結',
      '在群組裡 @我再打指令也可以。',
    ].join('\n');
  }

  const reg = text.match(/^我是\s+(.+)$/);
  if (reg) {
    state.members[userId] = reg[1].trim().slice(0, 20);
    saveData(data);
    const names = Object.values(state.members).join('、');
    return `你好，${state.members[userId]}！已登記。\n目前成員：${names}\n${Object.keys(state.members).length < 2 ? '等室友也打「我是 XXX」登記後，就可以開始分帳囉。' : '兩個人都到齊了，打「午餐 300」就可以記帳。'}`;
  }

  if (/^(明細|列表|最近)$/.test(text)) {
    if (!state.expenses.length) return '目前還沒有任何支出。';
    const lines = state.expenses.slice(-10).map(e => {
      const d = new Date(e.ts).toISOString().slice(5, 10);
      return `#${e.id} ${d} ${nameOf(state, e.payerId)} ${e.item} $${fmt(e.amount)}`;
    });
    return '最近的支出：\n' + lines.join('\n');
  }

  if (/^本月$/.test(text)) {
    const now = new Date(); const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const list = state.expenses.filter(e => new Date(e.ts).toISOString().slice(0, 7) === ym);
    const total = list.reduce((s, e) => s + e.amount, 0);
    const net = balances(state);
    const per = Object.entries(net).map(([id, v]) => `${nameOf(state, id)}：已付 $${fmt(list.filter(e => e.payerId === id).reduce((s, e) => s + e.amount, 0))}，應分攤 $${fmt(list.reduce((s, e) => s + (e.shares[id] || 0), 0))}`).join('\n');
    return `${ym} 共 ${list.length} 筆，總支出 $${fmt(total)}\n${per || '（本月尚無支出）'}`;
  }

  // 結清已付：兩步確認，避免手滑把帳歸零
  //   結清         — 先看目前未結清的總額，問你要不要結清
  //   結清 確認    — 真的執行：把未結清支出搬進已結清紀錄，明細／結算歸零重新開始
  if (/^結清$/.test(text)) {
    if (!state.expenses.length) return '目前沒有未結清的支出，不用結清。';
    const total = state.expenses.reduce((s, e) => s + e.amount, 0);
    const net = balances(state);
    const lines = Object.entries(net).map(([id, v]) => `${nameOf(state, id)}：${v > 0 ? `多付 $${fmt(v)}` : v < 0 ? `少付 $${fmt(-v)}` : '打平'}`).join('\n');
    return `要結清目前 ${state.expenses.length} 筆、總支出 $${fmt(total)} 嗎？\n${lines}\n\n確認對方已經把錢轉給你了，再打「結清 確認」才會真的結清。\n結清後明細和結算會歸零、重新開始，已結清的紀錄還留在「已結」和匯出 Excel 裡。`;
  }
  if (/^結清\s+確認$/.test(text)) {
    if (!state.expenses.length) return '目前沒有未結清的支出，不用結清。';
    const count = state.expenses.length;
    const total = state.expenses.reduce((s, e) => s + e.amount, 0);
    const settledAt = Date.now();
    for (const e of state.expenses) state.settled.push({ ...e, settledAt });
    state.expenses = [];
    saveData(data);
    return `✅ 已結清 ${count} 筆、總支出 $${fmt(total)}。\n明細和結算已歸零，可以從下一筆重新開始記帳。\n打「已結」可以看結清紀錄，打「匯出」可以把已結清的一起匯出成 Excel。`;
  }
  if (/^(已結|結清紀錄|已結清)$/.test(text)) {
    const settled = state.settled || [];
    if (!settled.length) return '目前還沒有已結清的紀錄。';
    const total = settled.reduce((s, e) => s + e.amount, 0);
    const last = fmtDate(Math.max(...settled.map(e => e.settledAt || e.ts)));
    return `已結清共 ${settled.length} 筆，總支出 $${fmt(total)}（最近一次結清：${last}）\n打「匯出」可以把這些已結清的紀錄一起匯出成 Excel。`;
  }

  if (/^(結算|對帳|結算一下)$/.test(text)) {
    if (!state.expenses.length) return '目前還沒有任何支出可以結算。';
    const net = balances(state);
    const ids = Object.keys(net).filter(id => Math.abs(net[id]) >= 1);
    if (!ids.length) return '目前兩邊剛好打平，不用結算 🎉';
    const total = state.expenses.reduce((s, e) => s + e.amount, 0);
    const lines = Object.entries(net).map(([id, v]) => `${nameOf(state, id)}：${v > 0 ? `多付 $${fmt(v)}` : v < 0 ? `少付 $${fmt(-v)}` : '打平'}`).join('\n');
    // 兩人情境：直接說誰要給誰多少
    let settle = '';
    if (ids.length === 2) {
      const [a, b] = ids;
      if (net[a] > 0) settle = `\n👉 ${nameOf(state, b)} 轉 $${fmt(net[a])} 給 ${nameOf(state, a)} 就結清了。`;
      else settle = `\n👉 ${nameOf(state, a)} 轉 $${fmt(net[b])} 給 ${nameOf(state, b)} 就結清了。`;
    }
    return `總支出 $${fmt(total)}\n${lines}${settle}`;
  }

  const delLast = text.match(/^(刪除最後一筆|撤回|刪最後一筆)$/);
  const delId = text.match(/^刪除\s+(\d+)$/);
  if (delLast || delId) {
    const target = delId ? state.expenses.find(e => e.id === Number(delId[1]))
      : state.expenses[state.expenses.length - 1];
    if (!target) return '沒有可以刪除的支出。';
    state.expenses = state.expenses.filter(e => e.id !== target.id);
    saveData(data);
    return `已刪除 #${target.id} ${target.item} $${fmt(target.amount)}。`;
  }

  const exp = parseExpense(text);
  if (exp) {
    if (!state.members[userId]) {
      return '先打「我是 你的名字」登記一下，我才知道這筆是誰付的喔。';
    }
    const memberIds = Object.keys(state.members);
    if (memberIds.length < 2 && exp.mode !== 'personal') {
      return `已先記下 ${exp.item} $${fmt(exp.amount)}，但群組裡目前只有你一個人登記。\n請室友也打「我是 XXX」，之後的分帳才會算進去。`;
    }
    const shares = sharesFor(exp, memberIds, userId);
    const e = { id: state.nextId++, ts: Date.now(), payerId: userId, item: exp.item, amount: exp.amount, mode: exp.mode, ratio: exp.ratio || null, shares };
    state.expenses.push(e);
    saveData(data);
    const shareText = Object.entries(shares).map(([id, s]) => `${nameOf(state, id)} $${fmt(s)}`).join('、');
    return `✅ 已記帳 #${e.id}\n${nameOf(state, userId)}：${e.item} $${fmt(e.amount)}\n分攤：${shareText}`;
  }

  return null; // 不是指令：不回覆，避免在群組閒聊時洗版
}

// ---------- LINE Webhook ----------
function verifySignature(rawBody, signature) {
  if (!CHANNEL_SECRET || !signature) return false;
  const hash = crypto.createHmac('sha256', CHANNEL_SECRET).update(rawBody).digest('base64');
  const a = Buffer.from(hash), b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
async function reply(replyToken, text) {
  if (!CHANNEL_ACCESS_TOKEN) { console.error('缺少 LINE_CHANNEL_ACCESS_TOKEN'); return; }
  const res = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CHANNEL_ACCESS_TOKEN}` },
    body: JSON.stringify({ replyToken, messages: [{ type: 'text', text: text.slice(0, 4900) }] }),
  });
  if (!res.ok) console.error('LINE reply 失敗', res.status, await res.text().catch(() => ''));
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
  if (req.method === 'GET' && req.url.startsWith('/export/')) {
    const token = req.url.slice('/export/'.length).split(/[?#]/)[0];
    const file = exportTokens.get(token);
    if (!file || file.expiresAt <= Date.now()) { exportTokens.delete(token); res.writeHead(410); res.end('連結已過期，請在群組重新打「匯出」產生新連結。'); return; }
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      'Content-Length': file.buffer.length,
    });
    res.end(file.buffer); return;
  }
  if (req.method !== 'POST' || req.url !== '/webhook') { res.writeHead(404); res.end(); return; }
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks);
    // LINE 要求先快速回 200，再處理；這裡先驗簽、回 200，處理放後面
    if (!verifySignature(raw, req.headers['x-line-signature'])) {
      res.writeHead(401); res.end('bad signature'); return;
    }
    res.writeHead(200); res.end('ok');
    let body; try { body = JSON.parse(raw.toString('utf8')); } catch { return; }
    const data = loadData();
    for (const event of body.events || []) {
      if (event.type === 'join') {
        if (event.replyToken) await reply(event.replyToken, '你好，我是室友記帳小幫手 📒\n先請兩位各打一次「我是 名字」，再打「午餐 300」就可以記帳。打「幫助」看全部指令。');
        continue;
      }
      if (event.type !== 'message' || event.message?.type !== 'text') continue;
      const groupId = event.source?.groupId || event.source?.roomId || event.source?.userId;
      const exportReply = exportText(data, groupId, event.message.text, BASE_URL);
      if (exportReply) { if (event.replyToken) await reply(event.replyToken, exportReply); continue; }
      const replyText = handleText(data, groupId, event.source.userId, event.message.text);
      if (replyText && event.replyToken) await reply(event.replyToken, replyText);
    }
  });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`LINE 記帳 Bot 監聽中：http://localhost:${PORT}/webhook`));
}
module.exports = { parseExpense, sharesFor, balances, handleText, stripMention, loadData, buildXlsx, buildExportXlsx, exportText, exportTokens, server };
