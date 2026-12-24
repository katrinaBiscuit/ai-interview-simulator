/**
 * 静态校验：src/main.js 中通过 $('id') 获取的元素，是否都存在于 index.html。
 * 构建工具不会检查运行时 DOM id，缺 id 会导致按钮事件绑定失败。
 *
 * 用法：node scripts/check-dom-ids.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const mainJs = readFileSync(join(root, 'src', 'main.js'), 'utf8');

const ids = [...mainJs.matchAll(/\$\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
const unique = [...new Set(ids)];
const missing = unique.filter((id) => !new RegExp(`id=["']${id}["']`).test(html));

if (missing.length) {
  console.error(`MISSING_IDS: ${missing.join(', ')}`);
  process.exit(1);
}
console.log(`ALL_IDS_OK (${unique.length} 个元素)`);
