/**
 * check_label_overlap.mjs —— 自查工具：从头到尾正常播放一遍，逐帧检查"3D 标签压到平面界面（HUD）上"的情况
 *
 * 为什么要它：
 *   柱顶标签、平台标题是跟着 3D 物体在屏幕上移动的 DOM 标签；底部控制条、左上标题、大年份、
 *   右侧比重面板、里程碑字幕是固定在屏幕上的。镜头特写 / 开场俯冲时，标签可能跑进这些区域，
 *   和那里的文字叠在一起。src/labelguard.js 负责让这种标签淡出，这个脚本检查它有没有漏、淡出有没有起作用。
 *
 * 干什么：用本机 Chrome 打开打包好的 HTML → 点"开始播放" → 不跳转、1x 速度一直播到片尾页弹出。
 *         在页面里包一层 requestAnimationFrame：主循环每画完一帧，就量一次所有"看得见的标签"和 HUD 元素的
 *         屏幕矩形，有重叠就记下：重叠面积、标签不透明度、标签是否已被避让标记（is-occluded）、被压元素自己的不透明度。
 *         最后把同一对"标签 → 元素"连续几帧的重叠归成"一次"，汇总输出，并给出每帧主循环耗时。
 *
 * ⚠ 为什么必须逐帧、不能定时采样（2026-11-07 改）：
 *   旧版每 0.2 秒量一次。避让在标签离界面 10px 时就开始淡出，但快速运镜时标签一两帧就走完这 10px，
 *   而淡出要约 3 帧才降到一半以下（实测每帧 1 → 0.84 → 0.53 → 0.29），所以会出现 1~3 帧"已经在淡出、还没淡完"的重叠。0.2 秒采样抽不抽得中全凭运气：
 *   同一个成品文件两轮分别报了 1 次和 4 次，退出码是随机的，当不了回归测试。逐帧测量后结论是确定的。
 *
 * "看得见的标签"：没被渲染器隐藏（不在镜头背后）且不透明度 > 0.05。
 * "两段字都看得清"：标签和被压元素的不透明度都 ≥ 0.5。
 *   （里程碑字幕自带 0.5 秒淡入，刚弹出的几帧它自己还几乎透明，这时标签压着它也看不出叠字。）
 *
 * 判定（退出码 1 = 不通过，可以直接当回归测试用）：
 *   ① 避让漏判：标签压在界面上、看得见，却没有 is-occluded —— 哪怕一帧也算不通过；
 *   ② 淡出失效："两段字都看得清"的重叠连续超过 0.15 秒（连续帧数 × 平均帧间隔）——
 *      正常淡出最多 3~4 帧（60 帧/秒下约 50~67 ms），超过说明淡出没起作用，比如有 CSS 规则把不透明度盖掉了；
 *   ③ 页面报错。
 *   已触发避让、很快淡掉的过渡帧只统计、不算失败：肉眼看是"标签一碰到界面就淡出"。
 *   另外统计"被避让藏起来的标签"占比（只看不判）：改避让参数时拿来对比，防止藏过头。
 *
 * 用法：node scripts/check_label_overlap.mjs <html路径>（项目里直接 npm run check）
 * 耗时：约 80 秒（就是整段动画 1x 速度的时长）
 */
import { chromium } from 'playwright-core';
import path from 'node:path';

const TIMEOUT_SECONDS = 180;    // 超过这个时间还没播到片尾就报错（正常约 80 秒）
const VISIBLE_OPACITY = 0.05;   // 不透明度高于它才算"看得见"
const CLEAR_OPACITY = 0.5;      // 不透明度不低于它算"看得清"
const MAX_CLEAR_SECONDS = 0.15; // "两段字都看得清"的重叠连续超过这么久，算淡出失效（30 帧/秒的慢机器上正常淡出也要约 0.1 秒）
const MAX_FRAME_GAP = 2;        // 同一对重叠中间断开不超过 2 帧，算同一次

const [htmlPath] = process.argv.slice(2);
if (!htmlPath) {
  console.error('用法：node scripts/check_label_overlap.mjs <html路径>');
  process.exit(2);
}

/**
 * 在页面脚本运行之前注入：包一层 requestAnimationFrame，
 *   ① 记录每帧主循环耗时（只计主循环本身，不含下面的测量）；
 *   ② 打开测量开关（window.__probeOn = true）后，主循环每画完一帧就量一次重叠，只保存有重叠的帧。
 * ⚠ 这个函数会被序列化后放进浏览器里运行，不能引用外面的变量（阈值通过参数传进来）。
 */
function installPerFrameProbe({ visibleOpacity }) {
  const originalRequestFrame = window.requestAnimationFrame.bind(window);
  window.__frameDurations = [];
  window.__overlapFrames = [];
  window.__measuredFrameCount = 0;
  window.__labelFrameStats = { shown: 0, occluded: 0 }; // 在画面上的"标签·帧"总数、其中被避让藏起来的
  window.__probeOn = false;
  let lastMeasuredTime = -1;

  const getOverlapArea = (a, b) =>
    Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
    Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  // 文字类元素量"文字实际占的范围"：块元素本身会撑满整行，比文字宽得多，直接用会误报
  const getTextRect = (element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  };

  /** 量一次所有"看得见的标签 × HUD 元素"的重叠 */
  function measureOverlaps() {
    const hudItems = [];
    document.querySelectorAll('.controls .btn').forEach((element) => {
      hudItems.push({ name: `按钮「${element.textContent.trim()}」`, rect: element.getBoundingClientRect(), opacity: 1 });
    });
    const fixedItems = [
      ['操作提示', '.hint', true],
      ['时间轴', '.timeline-wrap', false],
      ['数据来源', '.source', true],
      ['左上标题', '.brand', false],
      ['大年份', '#year-display', true],
      ['比重面板', '.share-panel', false],
    ];
    for (const [name, selector, isText] of fixedItems) {
      const element = document.querySelector(selector);
      if (element) hudItems.push({ name, rect: isText ? getTextRect(element) : element.getBoundingClientRect(), opacity: 1 });
    }
    // 里程碑字幕有淡入动画，要记下它当时自己的不透明度
    document.querySelectorAll('.toast').forEach((element) => {
      hudItems.push({ name: '里程碑字幕', rect: element.getBoundingClientRect(), opacity: Number(getComputedStyle(element).opacity) });
    });

    const pairs = [];
    for (const labelElement of document.querySelectorAll('.label-layer > *')) {
      if (labelElement.style.display === 'none') continue; // 在镜头背后，渲染器已经藏起来了
      window.__labelFrameStats.shown += 1;
      if (labelElement.classList.contains('is-occluded')) window.__labelFrameStats.occluded += 1;
      const opacity = Number(getComputedStyle(labelElement).opacity);
      if (opacity <= visibleOpacity) continue;
      const isPlatformTitle = labelElement.classList.contains('platform-title');
      const name = isPlatformTitle
        ? `平台标题「${labelElement.querySelector('.platform-title__main').textContent}」`
        : `柱顶标签「${labelElement.querySelector('.bar-label__name').textContent}·${labelElement.classList.contains('steel') ? '钢' : '电'}」`;
      // 柱顶标签量内层"药丸"（外层还包含错层抬升用的空白区域）
      const rect = (labelElement.querySelector('.bar-label__inner') || labelElement).getBoundingClientRect();
      for (const hudItem of hudItems) {
        const area = getOverlapArea(rect, hudItem.rect);
        if (area > 0) {
          pairs.push({
            label: name,
            hud: hudItem.name,
            area: Math.round(area),
            opacity: Number(opacity.toFixed(3)),
            hudOpacity: Number(hudItem.opacity.toFixed(3)),
            isOccluded: labelElement.classList.contains('is-occluded'), // 避让当时是否已经触发
          });
        }
      }
    }
    return pairs;
  }

  window.requestAnimationFrame = (callback) =>
    originalRequestFrame((time) => {
      const startTime = performance.now();
      callback(time);
      window.__frameDurations.push(performance.now() - startTime);

      if (!window.__probeOn || time === lastMeasuredTime) return;
      if (!document.querySelector('#end-overlay').classList.contains('is-hidden')) return; // 片尾页盖住了画面，不再量
      lastMeasuredTime = time;
      window.__measuredFrameCount += 1;
      const pairs = measureOverlaps();
      if (pairs.length > 0) {
        window.__overlapFrames.push({
          frame: window.__measuredFrameCount,
          time,
          year: document.querySelector('#year-display').textContent.trim(),
          progress: document.querySelector('#timeline-fill').style.width || '0%',
          pairs,
        });
      }
    });
}

/** 把逐帧记录归成"重叠事件"：同一标签 → 同一界面元素，中间断开不超过 MAX_FRAME_GAP 帧算同一次 */
function groupIntoEpisodes(overlapFrames) {
  const episodes = [];
  const latestEpisodeByKey = new Map();
  for (const entry of overlapFrames) {
    for (const pair of entry.pairs) {
      const key = `${pair.label} → ${pair.hud}`;
      let episode = latestEpisodeByKey.get(key);
      if (!episode || entry.frame - episode.frames.at(-1).frame > MAX_FRAME_GAP) {
        episode = { key, frames: [] };
        episodes.push(episode);
        latestEpisodeByKey.set(key, episode);
      }
      episode.frames.push({ ...pair, frame: entry.frame, time: entry.time, year: entry.year, progress: entry.progress });
    }
  }
  return episodes;
}

/** 这一帧里两段字是不是都看得清 */
const isClearFrame = (frame) => frame.opacity >= CLEAR_OPACITY && frame.hudOpacity >= CLEAR_OPACITY;

/** 一次重叠事件里，"两段字都看得清"最长连续了几帧（中间断一帧就重新数） */
function countLongestClearRun(episode) {
  let longest = 0;
  let current = 0;
  let previousFrame = -1;
  for (const frame of episode.frames) {
    current = isClearFrame(frame) ? (frame.frame === previousFrame + 1 ? current + 1 : 1) : 0;
    longest = Math.max(longest, current);
    previousFrame = frame.frame;
  }
  return longest;
}

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') pageErrors.push(message.text());
});
await page.addInitScript(installPerFrameProbe, { visibleOpacity: VISIBLE_OPACITY });
await page.goto('file://' + path.resolve(htmlPath));
await page.click('#btn-start');
await page.evaluate(() => { window.__probeOn = true; });

// 测量在页面里逐帧进行，这里只等片尾页弹出，顺便每 15 秒报一次进度
const startedAt = Date.now();
let lastReportSecond = 0;
for (;;) {
  const { isEndShown, year } = await page.evaluate(() => ({
    isEndShown: !document.querySelector('#end-overlay').classList.contains('is-hidden'),
    year: document.querySelector('#year-display').textContent.trim(),
  }));
  if (isEndShown) break;
  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  if (elapsedSeconds - lastReportSecond >= 15) {
    console.log(`  …已播 ${elapsedSeconds.toFixed(0)} 秒，到 ${year} 年`);
    lastReportSecond = elapsedSeconds;
  }
  if (elapsedSeconds > TIMEOUT_SECONDS) throw new Error(`超时：${TIMEOUT_SECONDS} 秒还没播到片尾`);
  await page.waitForTimeout(500);
}

const { overlapFrames, measuredFrameCount, frameDurations, labelFrameStats } = await page.evaluate(() => ({
  overlapFrames: window.__overlapFrames,
  measuredFrameCount: window.__measuredFrameCount,
  frameDurations: window.__frameDurations,
  labelFrameStats: window.__labelFrameStats,
}));
const playSeconds = (Date.now() - startedAt) / 1000;
await browser.close();

// ───────── 统计 ─────────
const episodes = groupIntoEpisodes(overlapFrames);
const missFrameCount = overlapFrames.filter((entry) => entry.pairs.some((pair) => !pair.isOccluded)).length;
const clearFrameCount = overlapFrames.filter((entry) => entry.pairs.some(isClearFrame)).length;
const secondsPerFrame = playSeconds / measuredFrameCount; // 平均帧间隔
const formatFrames = (frameCount) => `${frameCount} 帧（约 ${Math.round(frameCount * secondsPerFrame * 1000)} ms）`;
for (const episode of episodes) {
  episode.missFrameCount = episode.frames.filter((frame) => !frame.isOccluded).length;
  episode.clearFrameCount = episode.frames.filter(isClearFrame).length;
  episode.longestClearFrames = countLongestClearRun(episode);
  episode.isFadeBroken = episode.longestClearFrames * secondsPerFrame > MAX_CLEAR_SECONDS;
}
const problemEpisodes = episodes.filter((episode) => episode.missFrameCount > 0 || episode.isFadeBroken);
const transientEpisodes = episodes.filter((episode) => episode.clearFrameCount > 0 && !problemEpisodes.includes(episode));
const longestTransientFrames = Math.max(0, ...transientEpisodes.map((episode) => episode.longestClearFrames));

// ───────── 输出报告 ─────────
console.log(`\n逐帧检查 ${measuredFrameCount} 帧（共 ${playSeconds.toFixed(0)} 秒，每一帧都量）：`);
console.log(`  ① 避让漏判（压在界面上却没被标记淡出）：${missFrameCount} 帧`);
console.log(`  ② 淡出失效（两段字都看得清，连续超过 ${MAX_CLEAR_SECONDS} 秒）：${episodes.filter((episode) => episode.isFadeBroken).length} 次`);
console.log(
  `  淡出过渡（已触发避让、淡出动画还没走完）：${transientEpisodes.length} 次，两段字都看得清的共 ${clearFrameCount} 帧` +
  `（约 ${(clearFrameCount * secondsPerFrame).toFixed(2)} 秒），单次最长连续 ${formatFrames(longestTransientFrames)}`,
);

// 按"标签 → 界面元素"汇总有"看得清"帧的事件；只有淡出尾巴的不逐条列
const groups = new Map();
for (const episode of [...problemEpisodes, ...transientEpisodes]) {
  const group = groups.get(episode.key) ?? { count: 0, clearFrames: 0, missFrames: 0, longestFrames: 0, maxArea: 0, years: new Set() };
  group.count += 1;
  group.clearFrames += episode.clearFrameCount;
  group.missFrames += episode.missFrameCount;
  group.longestFrames = Math.max(group.longestFrames, episode.longestClearFrames);
  group.maxArea = Math.max(group.maxArea, ...episode.frames.map((frame) => frame.area));
  episode.frames.forEach((frame) => group.years.add(frame.year));
  groups.set(episode.key, group);
}
for (const [key, group] of [...groups].sort((a, b) => b[1].clearFrames - a[1].clearFrames)) {
  console.log(
    `  ${key}：${group.count} 次，看得清的 ${group.clearFrames} 帧，最长连续 ${formatFrames(group.longestFrames)}，` +
    `漏判 ${group.missFrames} 帧，最大 ${group.maxArea} px²，年份 ${[...group.years].join('、')}`,
  );
}
const tailOnlyCount = episodes.length - problemEpisodes.length - transientEpisodes.length;
if (tailOnlyCount > 0) console.log(`  另有 ${tailOnlyCount} 次只是淡出尾巴（标签已淡到 0.5 以下，或字幕自己还没显出来），不逐条列出`);
const occludedPercent = ((labelFrameStats.occluded / labelFrameStats.shown) * 100).toFixed(2);
console.log(`避让藏起来的标签：占 ${occludedPercent}%（${labelFrameStats.occluded} / ${labelFrameStats.shown} 个"标签·帧"，只统计不判定，改避让时对比有没有藏过头）`);

// 有问题的事件给出进度，方便用 preview_shot.mjs 截那一刻的画面（最多列 10 条，免得把上面的汇总刷出屏幕）
const MAX_PROBLEM_LINES = 10;
for (const episode of problemEpisodes.slice(0, MAX_PROBLEM_LINES)) {
  const first = episode.frames[0];
  const reason = episode.missFrameCount > 0 ? `漏判 ${episode.missFrameCount} 帧` : `看得清的重叠连续 ${formatFrames(episode.longestClearFrames)}`;
  console.log(`  ❌ ${first.year} 年（进度 ${first.progress}）${episode.key}：${reason}`);
}
if (problemEpisodes.length > MAX_PROBLEM_LINES) console.log(`  ❌ …另有 ${problemEpisodes.length - MAX_PROBLEM_LINES} 次，同上`);

const sortedDurations = [...frameDurations].sort((a, b) => a - b);
const average = sortedDurations.reduce((sum, value) => sum + value, 0) / sortedDurations.length;
const p95 = sortedDurations[Math.floor(sortedDurations.length * 0.95)];
console.log(`每帧主循环耗时：平均 ${average.toFixed(2)} ms，p95 ${p95.toFixed(2)} ms（${sortedDurations.length} 帧，约 ${(sortedDurations.length / playSeconds).toFixed(0)} 帧/秒）`);
console.log(pageErrors.length ? `❌ 页面错误：${pageErrors.join(' | ')}` : '页面错误：无');

const isPassed = problemEpisodes.length === 0 && pageErrors.length === 0;
console.log(isPassed ? `结论：✅ 通过（避让没有漏判，淡出都在 ${MAX_CLEAR_SECONDS} 秒内完成）` : '结论：❌ 不通过（见上面标 ❌ 的行）');
process.exitCode = isPassed ? 0 : 1;
