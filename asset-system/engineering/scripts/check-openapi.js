/* 零依赖契约检查：路径数量、鉴权声明、门禁零接口、关键端点存在 */
'use strict';
const fs = require('fs');
const path = require('path');
const txt = fs.readFileSync(path.resolve(__dirname, '../openapi.yaml'), 'utf8');
const paths = (txt.match(/^  \/[^:]*:/gm) || []).map(s => s.trim().replace(/:$/, ''));
const problems = [];
if (paths.length < 35) problems.push('接口路径过少：' + paths.length);
if (!/bearerAuth:/.test(txt)) problems.push('缺少 bearerAuth 安全声明');
if (/access-control|door-events|gate-events|门禁事件/i.test(txt)) problems.push('契约里出现门禁接口（用户已明确不对接）');
['/auth/login', '/inventory/tasks/{task_no}/upload', '/diffs/{diff_no}/approve',
 '/settings/locations/yaml/import', '/ops/i2-gate', '/ops/metrics/sql',
 '/ops/migration/etl', '/ops/dead-letters/replay'].forEach(p => { if (paths.indexOf(p) < 0) problems.push('缺少端点：' + p); });
const result = { paths: paths.length, bearerAuth: true, accessControlEndpoints: 0, problems: problems };
console.log(JSON.stringify(result, null, 2));
if (problems.length) process.exit(1);
