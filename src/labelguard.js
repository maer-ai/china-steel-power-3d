/**
 * labelguard.js —— 标签避让（单一职责：不让 3D 标签和平面界面"叠字"）
 *
 * 问题：柱顶标签、平台标题是跟着 3D 物体在屏幕上走的 DOM 标签，位置完全由透视投影决定，
 *       它们不知道底部控制条、左上标题、大年份、比重面板、里程碑字幕在屏幕的哪里。
 *       镜头推特写 / 片尾 / 用户拖拽视角时，标签会滑进这些区域，文字压文字。
 *       （修复前完整播一遍：约 13% 的时间里有标签压在界面上，检测工具 scripts/check_label_overlap.mjs）
 *
 * 做法：每帧在标签渲染器摆好位置之后，量一遍每个标签的屏幕矩形，
 *       碰到任何"界面障碍物"就加 is-occluded 类（style.css 里让它快速淡出），离开后去掉（慢慢淡回）。
 *       淡出、淡回用两个不同的安全距离（"滞回"），标签贴着边界来回抖时不会一闪一闪。
 *
 * 按速度预判（2026-11-07 加）：淡出动画要 0.12 秒，快速运镜时标签一两帧就走完 10px 的提前量，
 *       碰到界面时还没淡完（加之前完整播一遍：14 次、共 19 帧两段字都看得清）。
 *       现在用"这一帧的位移 ÷ 帧时长"算出速度，拿"从现在到 0.1 秒后扫过的整片区域"去判断：
 *       冲得越快越早开始淡；横着走、慢慢挪、离得远都不受影响。
 *       一帧跳太远（拖时间轴、重播）不当速度；标签被渲染器藏起来时忘掉旧位置，重新出现时从头算。
 *       滞回只给真正碰过界面的标签：只是"预判会碰"的，预判落空（减速停在界面旁边）就立刻恢复。
 */

const ENTER_MARGIN = 10; // 离障碍物不到 10px 就开始淡出：提前一点，淡出动画走完之前不至于真的压上去
const EXIT_MARGIN = 24;  // 离开 24px 以上才淡回来（比 ENTER_MARGIN 大，形成滞回）
// 按当前速度预判这么久之后的位置。目标是"碰到界面时已淡到一半以下"：从标记到不透明度降到 0.5，
// 淡出曲线要约 0.05 秒（style.css 的 0.12 秒 ease）+ 1~2 帧生效延迟 ≈ 0.08 秒，留点余量取 0.1 秒。
// 不取更长：0.15 秒时实测会误藏"冲过来、最后停在界面旁边"的标签（中国标签在 2008 年里程碑时闪了 300ms）
const LOOKAHEAD_SECONDS = 0.1;
const JUMP_PIXELS = 80;         // 一帧移动超过这么多算"瞬移"（拖时间轴、重播）：不按速度预判，免得整屏标签闪一下

/** 矩形 a 是否碰到"向外扩了 margin 的矩形 b" */
function isNear(a, b, margin) {
  return a.right > b.left - margin && a.left < b.right + margin && a.bottom > b.top - margin && a.top < b.bottom + margin;
}

/** 矩形平移 (dx, dy) 的过程中扫过的整片区域（平移前后两个矩形的外包矩形） */
function getSweptRect(rect, dx, dy) {
  return {
    left: Math.min(rect.left, rect.left + dx),
    right: Math.max(rect.right, rect.right + dx),
    top: Math.min(rect.top, rect.top + dy),
    bottom: Math.max(rect.bottom, rect.bottom + dy),
  };
}

export class LabelGuard {
  /**
   * @param {HTMLElement} labelLayer 标签渲染器的容器：里面每个直接子元素就是一个 3D 标签
   * @param {() => DOMRect[]} getObstacleRects 返回界面障碍物当前的屏幕矩形（由 Hud 提供）
   */
  constructor(labelLayer, getObstacleRects) {
    this.labelLayer = labelLayer;
    this.getObstacleRects = getObstacleRects;
    this.lastCenters = new WeakMap();    // 每个标签上一帧的中心点，用来算移动速度
    this.touchedLabels = new WeakSet();  // 这次淡出期间真正进过接触区（离障碍物 < ENTER_MARGIN）的标签
  }

  /**
   * 每帧调用一次。必须放在标签渲染器 render 之后——那时标签才在这一帧的位置上
   * @param {number} deltaSeconds 这一帧的时长（秒），用来把"每帧移动多少像素"换算成速度
   */
  update(deltaSeconds) {
    const obstacles = this.getObstacleRects();

    // 先把要改的标签全部算出来，再统一改类名：读和写分开，浏览器每帧只需要排版一次
    const toggles = [];
    for (const label of this.labelLayer.children) {
      if (label.style.display === 'none') {
        // 在镜头背后，渲染器已经藏起来了：类名保持原状；忘掉旧位置，重新出现时不拿它算速度
        this.lastCenters.delete(label);
        continue;
      }
      const isOccluded = label.classList.contains('is-occluded');
      const labelRect = label.getBoundingClientRect();
      if (obstacles.some((obstacle) => isNear(labelRect, obstacle, ENTER_MARGIN))) this.touchedLabels.add(label);
      // 滞回只给真正碰过的标签（防止贴着边界一闪一闪）；只是"预判会碰"的，预判落空就恢复，
      // 否则冲过来、最后停在离界面 10~24px 的标签会被一直卡着不显示
      const margin = isOccluded && this.touchedLabels.has(label) ? EXIT_MARGIN : ENTER_MARGIN;
      const sweptRect = this.predictSweptRect(label, labelRect, deltaSeconds);
      const shouldOcclude = obstacles.some((obstacle) => isNear(sweptRect, obstacle, margin));
      if (!shouldOcclude) this.touchedLabels.delete(label);
      if (shouldOcclude !== isOccluded) toggles.push([label, shouldOcclude]);
    }
    toggles.forEach(([label, shouldOcclude]) => label.classList.toggle('is-occluded', shouldOcclude));
  }

  /** 按这一帧的移动速度，预判标签从现在到 LOOKAHEAD_SECONDS 之后会扫过的区域 */
  predictSweptRect(label, rect, deltaSeconds) {
    const center = { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
    const lastCenter = this.lastCenters.get(label);
    this.lastCenters.set(label, center);
    if (!lastCenter || !(deltaSeconds > 0)) return rect;
    const stepX = center.x - lastCenter.x;
    const stepY = center.y - lastCenter.y;
    if (Math.hypot(stepX, stepY) > JUMP_PIXELS) return rect; // 瞬移：这一帧的位移不是速度，不预判
    const scale = LOOKAHEAD_SECONDS / deltaSeconds; // 每帧位移 × 这个倍数 = LOOKAHEAD_SECONDS 内的位移
    return getSweptRect(rect, stepX * scale, stepY * scale);
  }
}
