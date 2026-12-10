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
//   幫助 / 說明         — 指令一覽
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET || '';
const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

// ---------- 資料層（JSON 檔，每個群組一份） ----------
function loadData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return { groups: {} }; }
}
function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2) + '\n');
}
function groupState(data, groupId) {
  if (!data.groups[groupId]) data.groups[groupId] = { members: {}, expenses: [], nextId: 1 };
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
    const e = { id: state.nextId++, ts: Date.now(), payerId: userId, item: exp.item, amount: exp.amount, mode: exp.mode, shares };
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
      const replyText = handleText(data, groupId, event.source.userId, event.message.text);
      if (replyText && event.replyToken) await reply(event.replyToken, replyText);
    }
  });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`LINE 記帳 Bot 監聽中：http://localhost:${PORT}/webhook`));
}
module.exports = { parseExpense, sharesFor, balances, handleText, stripMention, loadData };
