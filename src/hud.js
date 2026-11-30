/**
 * hud.js —— 平面界面层（单一职责：只操作 DOM，不碰 3D）
 *
 * 管理 index.html 里预先写好的这些元素：
 *   顶部：大年份数字
 *   右侧：中国占全球比重（钢 / 电）+ 中国是美国的几倍
 *   中部：里程碑字幕（弹出后自动消失）
 *   底部：时间轴（含里程碑刻度）+ 控制按钮
 *   覆盖层：开场页、片尾总结页
 */
import { createElement } from './bars.js';

/** 按 id 取元素，找不到直接报错（避免静默失败） */
function getById(id) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`页面缺少元素 #${id}`);
  return element;
}

/** 按 CSS 选择器取元素，同样找不到直接报错 */
function getBySelector(selector) {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`页面缺少元素 ${selector}`);
  return element;
}

export class Hud {
  constructor() {
    this.yearElement = getById('year-display');
    this.steelShareFill = getById('share-steel-fill');
    this.steelShareText = getById('share-steel-text');
    this.powerShareFill = getById('share-power-fill');
    this.powerShareText = getById('share-power-text');
    this.steelRatioText = getById('ratio-steel');
    this.powerRatioText = getById('ratio-power');
    this.toastStack = getById('toast-stack');
    this.timeline = getById('timeline');
    this.timelineFill = getById('timeline-fill');
    this.timelineMarkers = getById('timeline-markers');
    this.playButton = getById('btn-play');
    this.restartButton = getById('btn-restart');
    this.speedButton = getById('btn-speed');
    this.muteButton = getById('btn-mute');
    this.startButton = getById('btn-start');
    this.replayButton = getById('btn-replay');
    this.introOverlay = getById('intro-overlay');
    this.endOverlay = getById('end-overlay');
    this.endSummary = getById('end-summary');
    this.lastYearText = '';
    // 3D 标签不许压上去的固定区域：底部整条控制栏、左上标题、大年份、右侧比重面板
    // （底部用整条控制栏而不是逐个按钮：按钮、提示、时间轴、来源挨得很近，整条当禁区更干净）
    this.fixedObstacles = [getBySelector('.hud-bottom'), getBySelector('.brand'), this.yearElement, getBySelector('.share-panel')];
  }

  /**
   * 界面障碍物当前的屏幕矩形（给 labelguard.js 用）：固定区域 + 正在显示的里程碑字幕
   * @returns {DOMRect[]}
   */
  getObstacleRects() {
    const rects = this.fixedObstacles.map((element) => element.getBoundingClientRect());
    for (const toast of this.toastStack.children) rects.push(toast.getBoundingClientRect());
    return rects;
  }

  /** 绑定按钮事件：handlers 里传入各按钮的回调 */
  bindControls({ onStart, onTogglePlay, onRestart, onCycleSpeed, onToggleMute, onSeek }) {
    this.startButton.addEventListener('click', onStart);
    this.replayButton.addEventListener('click', onRestart);
    this.playButton.addEventListener('click', onTogglePlay);
    this.restartButton.addEventListener('click', onRestart);
    this.speedButton.addEventListener('click', onCycleSpeed);
    this.muteButton.addEventListener('click', onToggleMute);
    this.timeline.addEventListener('click', (event) => {
      const rect = this.timeline.getBoundingClientRect();
      onSeek((event.clientX - rect.left) / rect.width);
    });
  }

  /** 更新大年份；年份变化时触发一次"跳动"动画 */
  setYear(year) {
    const text = String(year);
    if (text === this.lastYearText) return;
    this.lastYearText = text;
    this.yearElement.textContent = text;
    this.yearElement.classList.remove('is-pulsing');
    void this.yearElement.offsetWidth; // 强制重排，让 CSS 动画可以重新播放
    this.yearElement.classList.add('is-pulsing');
  }

  /** 中国占全球比重（0~1） */
  setShares(steelShare, powerShare) {
    this.steelShareFill.style.width = `${(steelShare * 100).toFixed(1)}%`;
    this.steelShareText.textContent = `${(steelShare * 100).toFixed(1)}%`;
    this.powerShareFill.style.width = `${(powerShare * 100).toFixed(1)}%`;
    this.powerShareText.textContent = `${(powerShare * 100).toFixed(1)}%`;
  }

  /** 中国是美国的几倍 */
  setRatios(steelRatio, powerRatio) {
    this.steelRatioText.textContent = `${steelRatio.toFixed(2)} 倍`;
    this.powerRatioText.textContent = `${powerRatio.toFixed(2)} 倍`;
  }

  /** 时间轴进度（0~1） */
  setProgress(progress) {
    this.timelineFill.style.width = `${(progress * 100).toFixed(2)}%`;
  }

  /** 在时间轴上画里程碑刻度（重要事件用大圆点） */
  buildTimelineMarkers(milestones, yearCount) {
    this.timelineMarkers.replaceChildren();
    milestones.forEach((milestone) => {
      const isMajor = milestone.type !== 'surpass';
      const marker = createElement('div', `timeline-marker ${milestone.metric}${isMajor ? ' is-major' : ''}`);
      marker.style.left = `${(milestone.yearIndex / (yearCount - 1)) * 100}%`;
      marker.title = milestone.text;
      this.timelineMarkers.appendChild(marker);
    });
  }

  /** 弹出一条里程碑字幕，若干秒后自动淡出移除 */
  showToast(milestone) {
    const toast = createElement('div', `toast ${milestone.metric} ${milestone.type}`, milestone.text);
    this.toastStack.appendChild(toast);
    // 最多同时显示 3 条，多余的把最早的挤掉
    while (this.toastStack.children.length > 3) this.toastStack.firstElementChild.remove();
    const lifetime = milestone.type === 'surpass' ? 3200 : 4800;
    setTimeout(() => toast.classList.add('is-leaving'), lifetime);
    setTimeout(() => toast.remove(), lifetime + 600);
  }

  /** 清空所有字幕（重播时用） */
  clearToasts() {
    this.toastStack.replaceChildren();
  }

  setPlaying(isPlaying) {
    this.playButton.textContent = isPlaying ? '⏸ 暂停' : '▶ 播放';
  }

  setSpeedLabel(speed) {
    this.speedButton.textContent = `⏩ ${speed}x`;
  }

  setMuted(isMuted) {
    this.muteButton.textContent = isMuted ? '🔇 已静音' : '🔊 声音';
  }

  hideIntro() {
    this.introOverlay.classList.add('is-hidden');
  }

  /**
   * 显示片尾总结
   * @param {Array<{label:string, value:string}>} lines 每行：标题 + 数值描述
   */
  showEnd(lines) {
    this.endSummary.replaceChildren(
      ...lines.map((line) =>
        createElement('div', 'end-line', '', [
          createElement('div', 'end-line__label', line.label),
          createElement('div', 'end-line__value', line.value),
        ]),
      ),
    );
    this.endOverlay.classList.remove('is-hidden');
  }

  hideEnd() {
    this.endOverlay.classList.add('is-hidden');
  }
}
