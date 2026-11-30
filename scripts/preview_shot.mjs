/**
 * preview_shot.mjs —— 预览截图工具（改完画面用来自查，不是成品的一部分）
 *
 * 干什么：用本机 Chrome 打开打包好的 HTML → 点"开始播放" → 等开场结束 →
 *         对每个进度：点时间轴跳到"目标前 1.2 年" → 正常播放（镜头自然跟上）→ 到达目标进度的那一帧暂停 →
 *         截图（全图 + 局部放大图），并把当时的年份、进度打出来，和期望年份核对。
 *
 * 为什么要"点时间轴"而不是直接改内部状态：走真实交互路径，顺便验证时间轴的跳转是好用的。
 *
 * ⚠ 旧版的坑（2026-11-06 修）：旧版是"点到目标 → 边播边等 2.5 秒 → 按空格暂停"，等待期间动画又走了约 1.1 年：
 *   ① 截到的年份总比要求的晚一年（点 90% 应是 2021，截到 2022）；
 *   ② 点 96.6% 以后，等待期间就播完了，这时按空格 = "重播"，截到的是 1992 年开场。
 *   新版改成"在页面里盯着进度条，到点的同一帧就暂停"；已经播完时绝不按暂停键。
 *
 * 用法：
 *   node scripts/preview_shot.mjs <html路径> <输出目录> [进度0~1 ...]
 *   例：node scripts/preview_shot.mjs "dist/钢与电_3D动画.html" /tmp/shot/after 0.12 0.55 0.97 1
 *   进度 1 = 最后一年：播到结尾、片尾总结页弹出之前截（能看到片尾的金色粒子）。
 *   多个进度会按从小到大的顺序拍（保证"播到结尾"那张最后拍，之后不用再点被总结页盖住的时间轴）。
 *   check_label_overlap.mjs（整段逐帧检查标签压界面）报出的「进度 xx%」，可以换成 0~1 的小数填到这里，截那一刻的画面核对。
 *
 * 可选环境变量：
 *   DPR=2        模拟 Retina 屏（默认 1，即普通外接显示器——锯齿最明显的场景）
 *   CROP=x,y,w,h 覆盖"局部放大图"的裁剪框（默认 260,250,560,420：左侧钢铁平台中部）
 */
import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const INTRO_WAIT_MS = 4500;   // 开场俯冲时长（camera.js 的 INTRO_DURATION = 4.5 秒）
const RUN_UP_YEARS = 1.2;     // 从目标前多少年开始播（1x 速度约 2.6 秒），让镜头和柱子在到点前自然到位
const SETTLE_MS = 600;        // 暂停后再等一会儿：柱子换位的滑动、标签淡入淡出在暂停时仍会走完
const END_SETTLE_MS = 900;    // 播到结尾时等多久再截（片尾总结页 2.6 秒后才弹出，要赶在它之前）

const [htmlPath, outDir, ...ratioArguments] = process.argv.slice(2);
if (!htmlPath || !outDir) {
  console.error('用法：node scripts/preview_shot.mjs <html路径> <输出目录> [进度0~1 ...]');
  process.exit(1);
}
const requestedRatios = ratioArguments.length ? ratioArguments.map(Number) : [0.12, 0.55, 0.97];
if (requestedRatios.some((ratio) => !(ratio >= 0 && ratio <= 1))) {
  console.error('进度必须是 0~1 之间的数字');
  process.exit(1);
}
const ratios = [...new Set(requestedRatios)].sort((a, b) => a - b);
const deviceScaleFactor = Number(process.env.DPR || 1);
const [cropX, cropY, cropWidth, cropHeight] = (process.env.CROP || '260,250,560,420').split(',').map(Number);

/**
 * 在页面里执行：盯着时间轴进度，一到 targetPercent 就点暂停（同一帧内完成，最多多走一帧）。
 * 如果已经播到结尾（结尾时播放键会变回"▶ 播放"），就不点——那个状态下点"暂停"等于重播。
 * ⚠ 这个函数会被序列化后放进浏览器运行，不能引用外面的变量。
 */
function pauseAtProgressInPage(targetPercent) {
  return new Promise((resolve) => {
    const fill = document.querySelector('#timeline-fill');
    const playButton = document.querySelector('#btn-play');
    const watch = () => {
      const progress = parseFloat(fill.style.width) || 0;
      const isPlaying = playButton.textContent.includes('暂停');
      if (!isPlaying) {
        resolve({ progress, isEnded: true });
      } else if (progress >= targetPercent) {
        playButton.click();
        resolve({ progress, isEnded: false });
      } else {
        requestAnimationFrame(watch);
      }
    };
    requestAnimationFrame(watch);
  });
}

await mkdir(outDir, { recursive: true });

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 850 }, deviceScaleFactor });
page.on('pageerror', (error) => console.log('❌ 页面错误:', error.message));
page.on('console', (message) => {
  if (message.type() === 'error') console.log('❌ 控制台错误:', message.text());
});

await page.goto('file://' + path.resolve(htmlPath));
await page.click('#btn-start');
await page.waitForTimeout(INTRO_WAIT_MS);

const timeline = page.locator('#timeline');
const timelineBox = await timeline.boundingBox();
const [firstYear, lastYear] = (await page.locator('.timeline-edge').allTextContents()).map(Number);
const yearSpan = lastYear - firstYear; // 时间轴从头到尾一共多少"年间隔"
console.log(`时间轴区域：x=${timelineBox.x.toFixed(0)} w=${timelineBox.width.toFixed(0)}；年份 ${firstYear}—${lastYear}`);

/** 点时间轴上的某个进度（相对元素本身定位，避免"点在右边界外 1 像素"导致点空） */
async function clickTimelineAt(ratio) {
  const clickX = Math.min(Math.max(ratio * timelineBox.width, 1), timelineBox.width - 2);
  await timeline.click({ position: { x: clickX, y: timelineBox.height / 2 } });
}

for (const ratio of ratios) {
  // ① 跳到目标前 RUN_UP_YEARS 年；如果当前是暂停状态（上一张拍完留下的），按空格继续播放
  await clickTimelineAt(Math.max(ratio - RUN_UP_YEARS / yearSpan, 0));
  if ((await page.locator('#btn-play').textContent()).includes('播放')) await page.keyboard.press('Space');

  // ② 播到目标进度的那一帧暂停（播到结尾则不暂停）
  const { isEnded } = await page.evaluate(pauseAtProgressInPage, ratio * 100);
  await page.waitForTimeout(isEnded ? END_SETTLE_MS : SETTLE_MS);

  // ③ 截图并核对年份
  const tag = String(Math.round(ratio * 100));
  const year = Number((await page.locator('#year-display').textContent()).trim());
  const progressText = await page.evaluate(() => document.querySelector('#timeline-fill').style.width);
  const expectedYear = ratio >= 1 ? lastYear : firstYear + Math.floor(ratio * yearSpan);
  const fullPath = path.join(outDir, `a_${tag}_full.png`);
  const cropPath = path.join(outDir, `a_${tag}_crop.png`);
  await page.screenshot({ path: fullPath });
  await page.screenshot({ path: cropPath, clip: { x: cropX, y: cropY, width: cropWidth, height: cropHeight } });
  const verdict = year === expectedYear ? '✅' : `❌ 期望 ${expectedYear}`;
  console.log(`${verdict} 进度 ${ratio} → 实际进度 ${progressText}${isEnded ? '（已播到结尾）' : ''} → 画面年份 ${year} → ${path.basename(fullPath)} / ${path.basename(cropPath)}`);
}

await browser.close();
console.log('截图完成');
