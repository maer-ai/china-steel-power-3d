/**
 * build.mjs —— 打包脚本：把全部源码 + three.js 打包进"一个 HTML 文件"
 *
 * 为什么要打包成单文件？
 *   浏览器直接双击打开本地 HTML（file:// 协议）时，不允许加载本地的 ES 模块（会报 CORS 错误）。
 *   把所有 JS 打成一个普通脚本并内联进 HTML，就能双击即开、无需联网、无需起本地服务器。
 *
 * 用法：npm run build   → 输出 dist/钢与电_3D动画.html
 */
import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(projectRoot, 'src');
const distDir = path.join(projectRoot, 'dist');
const outFile = path.join(distDir, '钢与电_3D动画.html');

// 1) 打包 JS：入口 main.js，three.js 一并打进来，压缩
const result = await build({
  entryPoints: [path.join(srcDir, 'main.js')],
  bundle: true,
  format: 'iife',
  minify: true,
  target: ['chrome100', 'safari15', 'firefox100'],
  write: false,
  legalComments: 'none',
});
// 防止脚本内容里出现 "</script" 提前截断 HTML 标签（在 JS 字符串里 "<\/script" 与原文等价）
const bundleCode = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

// 2) 读模板和样式，替换占位符（用函数做替换，避免代码里的 "$&" 等被当成特殊替换符）
const template = await readFile(path.join(srcDir, 'index.html'), 'utf8');
const css = await readFile(path.join(srcDir, 'style.css'), 'utf8');
if (!template.includes('<!--STYLE-->') || !template.includes('<!--SCRIPT-->')) {
  throw new Error('index.html 模板缺少 <!--STYLE--> 或 <!--SCRIPT--> 占位符');
}
const html = template
  .replace('<!--STYLE-->', () => `<style>\n${css}\n</style>`)
  .replace('<!--SCRIPT-->', () => `<script>\n${bundleCode}\n</script>`);

await mkdir(distDir, { recursive: true });
await writeFile(outFile, html, 'utf8');
console.log(`✅ 已生成 ${path.relative(projectRoot, outFile)}（${(html.length / 1024).toFixed(0)} KB）`);
