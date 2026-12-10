const assert = require('node:assert');
const fs = require('node:fs');
const { parseExpense, handleText, loadData } = require('./server');
process.env.DATA_FILE = '/tmp/line-bot-test-data.json';
try { fs.unlinkSync('/tmp/line-bot-test-data.json'); } catch {}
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
console.log('全部測試通過');
