const assert = require('node:assert');
const fs = require('node:fs');
process.env.DATA_FILE = '/tmp/line-bot-test-data.json';
try { fs.unlinkSync('/tmp/line-bot-test-data.json'); } catch {}
const { parseExpense, handleText, loadData, buildXlsx, exportText, exportTokens } = require('./server');
const data = loadData();
const g = 'group-test';

// 解析
assert.deepStrictEqual(parseExpense('午餐 300'), { item: '午餐', amount: 300, mode: 'equal' });
assert.deepStrictEqual(parseExpense('水電 1200 7:3'), { item: '水電', amount: 1200, mode: 'ratio', ratio: [7, 3] });
assert.deepStrictEqual(parseExpense('晚餐 450 個人'), { item: '晚餐', amount: 450, mode: 'personal' });
assert.strictEqual(parseExpense('你好'), null);

// 登記 + 記帳 + 結算
console.log(handleText(data, g, 'u-lo', '我是 Lo'));
console.log(handleText(data, g, 'u-room', '我是 阿哲'));
console.log(handleText(data, g, 'u-lo', '午餐 300'));
console.log(handleText(data, g, 'u-room', '水電 1000'));
console.log(handleText(data, g, 'u-lo', '房租 12000 7:3'));
const settle = handleText(data, g, 'u-lo', '結算');
console.log(settle);
// Lo 付 300+12000=12300，應攤 150+500+8400=9050，淨 +3250；阿哲付 1000，應攤 150+500+3600=4250，淨 -3250
assert.ok(settle.includes('阿哲 轉 $3,250 給 Lo'), settle);
console.log(handleText(data, g, 'u-lo', '明細'));
console.log(handleText(data, g, 'u-lo', '本月'));
console.log(handleText(data, g, 'u-lo', '刪除 1'));
assert.ok(!handleText(data, g, 'u-lo', '你好嗎')); // 閒聊不回覆

// 匯出 Excel：真 .xlsx（PK 開頭的 ZIP），明細＋結算兩頁
const xlsx = buildXlsx([
  { name: '明細', rows: [['日期', '項目', '金額'], ['2026-12-10', '午餐', 300]] },
  { name: '結算', rows: [['成員', '多付'], ['Lo', 150]] },
]);
assert.strictEqual(xlsx.slice(0, 2).toString(), 'PK');
fs.writeFileSync('/tmp/test-export.xlsx', xlsx);
const expReply = exportText(data, g, '匯出', 'https://example.onrender.com');
console.log(expReply);
assert.ok(expReply.includes('.xlsx') || expReply.includes('Excel'));
assert.ok(expReply.includes('/export/'));
assert.strictEqual(exportTokens.size, 1);
assert.ok(exportText(data, g, '匯出 2026-13', 'https://example.onrender.com').includes('格式不對'));

// 結清：兩步確認，歸檔後明細／結算歸零，已結紀錄還在，匯出仍含已結
const before = handleText(data, g, 'u-lo', '結清');
console.log(before);
assert.ok(before.includes('結清 確認'));
const done = handleText(data, g, 'u-lo', '結清 確認');
console.log(done);
assert.ok(done.includes('已結清'));
assert.strictEqual(handleText(data, g, 'u-lo', '結算'), '目前還沒有任何支出可以結算。');
assert.ok(handleText(data, g, 'u-lo', '已結').includes('已結清共'));
const expAfterSettle = exportText(data, g, '匯出', 'https://example.onrender.com');
assert.ok(expAfterSettle.includes('共 2 筆'), expAfterSettle); // 刪除 1 筆後剩 2 筆，已結清仍可匯出
console.log('全部測試通過');
