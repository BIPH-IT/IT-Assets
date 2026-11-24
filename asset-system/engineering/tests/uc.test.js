/* =============================================================================
 * 领域层验收用例自动化（I1 起把原型 17 条自检转为回归测试）
 * 运行：node --test engineering/tests/uc.test.js
 * ============================================================================= */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const API = require('../../public/api.js');

const result = API.selftest();

test('验收用例集共 22 条（17 条 I1–I4 + 5 条 v0.5）', () => assert.equal(result.total, 22));
for (const c of result.cases) {
  test(c.id + ' · ' + c.name, () => assert.ok(c.pass, c.detail));
}
test('全部通过且无失败', () => { assert.equal(result.passed, result.total); assert.equal(result.failed, 0); });
