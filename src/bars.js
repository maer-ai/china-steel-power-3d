/**
 * bars.js —— 3D 柱子群（一个"指标平台"+ 若干国家柱）
 *
 * 结构：
 *   MetricCluster（一个指标，比如"粗钢产量"）
 *     ├─ 底座平台 + 发光边框 + 平台标题
 *     └─ Bar × 8（每个国家一根柱子）
 *          ├─ 柱身（金属 / 玻璃材质）
 *          ├─ 发光描边（参与泛光）
 *          ├─ 顶部发光盖（钢=熔融橙，电=电光青）
 *          └─ 文字标签（国旗、名次、名称、数值，CSS2D 渲染，始终清晰）
 *
 * 排序：每帧按当前数值从高到低排名，柱子的 x 坐标向目标槽位平滑滑动（"条形图赛跑"效果）。
 * 高度：固定比例尺（整个时间段的最大值 = maxHeight），这样能真实看出增长幅度。
 */
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { formatMetric } from './milestones.js';

const SLOT_WIDTH = 3.7;   // 每个槽位的宽度（柱子间距）
const BAR_SIZE = 1.9;     // 柱子的长宽
const MIN_HEIGHT = 0.12;  // 最小高度，避免数值小的柱子"看不见"

/**
 * 创建 DOM 元素的小工具（用 textContent 写文字，不用 innerHTML，杜绝注入风险）
 * @param {string} tag 标签名
 * @param {string} className 类名
 * @param {string} [text] 文字内容
 * @param {HTMLElement[]} [children] 子元素
 */
export function createElement(tag, className, text = '', children = []) {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  children.forEach((child) => element.appendChild(child));
  return element;
}

/** 单根柱子 */
class Bar {
  constructor({ country, metricKey, accentColor, parent }) {
    this.country = country;
    this.metricKey = metricKey;
    this.isChina = country.key === 'China';
    this.currentX = 0;
    this.height = MIN_HEIGHT;
    this.lastLabelText = '';
    this.lastRank = -1;

    const isSteel = metricKey === 'steel';
    const countryColor = new THREE.Color(country.color);
    this.group = new THREE.Group();
    parent.add(this.group);

    // 盒子几何体底面放在 y=0，这样只改 scale.y 就能"从地面长高"
    const geometry = new THREE.BoxGeometry(BAR_SIZE, 1, BAR_SIZE);
    geometry.translate(0, 0.5, 0);

    // 柱身材质：钢 = 高金属度的"钢锭"；电 = 半透明的"能量玻璃"
    this.baseEmissive = this.isChina ? 0.55 : 0.14;
    this.bodyMaterial = new THREE.MeshStandardMaterial({
      color: countryColor,
      metalness: isSteel ? 0.85 : 0.2,
      roughness: isSteel ? 0.3 : 0.1,
      emissive: countryColor,
      emissiveIntensity: this.baseEmissive,
      transparent: !isSteel,
      opacity: isSteel ? 1 : 0.82,
    });
    this.body = new THREE.Mesh(geometry, this.bodyMaterial);
    this.group.add(this.body);

    // 发光描边：toneMapped=false 让颜色可以超过 1，从而被泛光(Bloom)放大
    // ⚠ 描边几何体要沿 x/z 向外扩 1.2%：如果描边和柱身表面完全重合，会互相抢深度
    //   （z-fighting），表现为中国柱的金边断成一段一段的虚线。外扩一点点就彻底消失。
    const edgeColor = new THREE.Color(this.isChina ? '#ffd27a' : accentColor).multiplyScalar(this.isChina ? 2.2 : 1.1);
    const edgeGeometry = new THREE.EdgesGeometry(geometry);
    edgeGeometry.scale(1.012, 1, 1.012); // 只扩 x/z，不动 y，柱子底面仍贴地
    this.edges = new THREE.LineSegments(
      edgeGeometry,
      new THREE.LineBasicMaterial({ color: edgeColor, toneMapped: false, transparent: true, opacity: 0.9 }),
    );
    this.body.add(this.edges); // 作为柱身子物体，跟着一起缩放

    // 顶部发光盖
    const capColor = new THREE.Color(accentColor).multiplyScalar(this.isChina ? 3.2 : 1.6);
    this.cap = new THREE.Mesh(
      new THREE.BoxGeometry(BAR_SIZE * 1.06, 0.14, BAR_SIZE * 1.06),
      new THREE.MeshBasicMaterial({ color: capColor, toneMapped: false }),
    );
    this.group.add(this.cap);

    // 中国柱顶部放一个点光源，把周围照出光晕
    if (this.isChina) {
      this.topLight = new THREE.PointLight(accentColor, 30, 18, 1.6);
      this.group.add(this.topLight);
    }

    // 文字标签（DOM 元素）：名次 + 国旗 + 名称 / 数值
    // ⚠ 结构分两层，别合并：
    //   外层 .bar-label 由 CSS2DRenderer 每帧写 transform（负责"钉"在柱顶），
    //   内层 .bar-label__inner 才是视觉药丸（背景、描边、放大动画都作用在它身上）。
    //   如果把背景/缩放直接写在外层，会跟渲染器每帧写的 transform 打架——要么动画失效，要么标签拖影。
    this.rankElement = createElement('span', 'bar-label__rank');
    this.valueElement = createElement('div', 'bar-label__value');
    const headElement = createElement('div', 'bar-label__head', '', [
      this.rankElement,
      createElement('span', 'bar-label__flag', country.flag),
      createElement('span', 'bar-label__name', country.name),
    ]);
    const innerElement = createElement('div', 'bar-label__inner', '', [headElement, this.valueElement]);
    this.labelElement = createElement('div', `bar-label ${metricKey}${this.isChina ? ' china' : ''}`, '', [
      innerElement,
    ]);
    this.label = new CSS2DObject(this.labelElement);
    this.label.center.set(0.5, 1); // 标签底部中点对齐柱顶
    this.group.add(this.label);
  }

  /**
   * 每帧更新
   * @param {number} value 当前数值
   * @param {number} height 当前应有高度
   * @param {number} targetX 排名对应的目标 x
   * @param {number} rank 名次（0 起）
   * @param {number} smoothing 0~1 的平滑系数（越大越快到位）
   */
  update(value, height, targetX, rank, smoothing) {
    this.currentX += (targetX - this.currentX) * smoothing;
    this.height = Math.max(height, MIN_HEIGHT);
    this.group.position.x = this.currentX;
    this.body.scale.y = this.height;
    this.cap.position.y = this.height + 0.07;
    this.label.position.y = this.height + 0.5;
    if (this.topLight) this.topLight.position.y = this.height + 1.2;

    // 只有文字变化时才写 DOM，减少浏览器重排
    const text = formatMetric(this.metricKey, value);
    if (text !== this.lastLabelText) {
      this.valueElement.textContent = text;
      this.lastLabelText = text;
    }
    if (rank !== this.lastRank) {
      this.rankElement.textContent = `#${rank + 1}`;
      this.labelElement.classList.toggle('is-top', rank === 0);
      // 错层：非中国柱按名次奇偶上下错开，相邻标签不再挤在同一高度
      this.labelElement.classList.toggle('is-raised', !this.isChina && rank % 2 === 1);
      this.lastRank = rank;
    }
  }

  /** 柱顶的世界坐标（粒子发射点、镜头特写目标） */
  getTopWorldPosition(target = new THREE.Vector3()) {
    return this.group.localToWorld(target.set(0, this.height + 0.15, 0));
  }

  /** 闪一下（里程碑触发时），之后在 decayFlash 中慢慢回落 */
  flash() {
    this.bodyMaterial.emissiveIntensity = 2.2;
  }

  /** 让闪光按指数曲线回落到常态 */
  decayFlash(deltaSeconds) {
    const current = this.bodyMaterial.emissiveIntensity;
    this.bodyMaterial.emissiveIntensity = this.baseEmissive + (current - this.baseEmissive) * Math.exp(-deltaSeconds * 2.5);
  }
}

/** 一个指标的全部柱子 + 底座 */
export class MetricCluster {
  /**
   * @param {object} options
   * @param {THREE.Scene} options.scene
   * @param {'steel'|'power'} options.metricKey
   * @param {string} options.title 平台标题（如"⚙️ 粗钢产量"）
   * @param {string} options.subtitle 副标题（单位说明）
   * @param {number} options.centerX 平台中心 x 坐标
   * @param {string} options.accentColor 主题色
   * @param {Array} options.countries 国家配置
   * @param {number} options.maxValue 全时段最大值（比例尺上限）
   * @param {number} options.maxHeight 最大值对应的 3D 高度
   */
  constructor({ scene, metricKey, title, subtitle, centerX, accentColor, countries, maxValue, maxHeight }) {
    this.metricKey = metricKey;
    this.maxValue = maxValue;
    this.maxHeight = maxHeight;
    this.slotCount = countries.length;

    this.root = new THREE.Group();
    this.root.position.x = centerX;
    scene.add(this.root);

    this.buildPlatform({ accentColor, title, subtitle });

    this.bars = countries.map((country) => new Bar({ country, metricKey, accentColor, parent: this.root }));
    // 初始位置：按配置顺序排好，避免第一帧从中间"飞出来"
    this.bars.forEach((bar, i) => {
      bar.currentX = this.getSlotX(i);
    });
    this.barByKey = Object.fromEntries(this.bars.map((bar) => [bar.country.key, bar]));
  }

  /** 第 rank 名对应的 x 坐标（相对平台中心），第一名在最左 */
  getSlotX(rank) {
    return (rank - (this.slotCount - 1) / 2) * SLOT_WIDTH;
  }

  /** 底座：深色金属板 + 发光边框 + 地面标题 */
  buildPlatform({ accentColor, title, subtitle }) {
    const width = this.slotCount * SLOT_WIDTH + 1.6;
    const depth = 5.2;
    const baseGeometry = new THREE.BoxGeometry(width, 0.35, depth);
    const base = new THREE.Mesh(
      baseGeometry,
      new THREE.MeshStandardMaterial({ color: '#0d1222', metalness: 0.8, roughness: 0.35 }),
    );
    base.position.y = -0.175;
    this.root.add(base);

    const glowColor = new THREE.Color(accentColor).multiplyScalar(1.8);
    const outline = new THREE.LineSegments(
      new THREE.EdgesGeometry(baseGeometry),
      new THREE.LineBasicMaterial({ color: glowColor, toneMapped: false }),
    );
    outline.position.copy(base.position);
    this.root.add(outline);

    const titleElement = createElement('div', `platform-title ${this.metricKey}`, '', [
      createElement('div', 'platform-title__main', title),
      createElement('div', 'platform-title__sub', subtitle),
    ]);
    const titleLabel = new CSS2DObject(titleElement);
    titleLabel.position.set(0, -0.3, depth / 2 + 0.8);
    titleLabel.center.set(0.5, 0);
    this.root.add(titleLabel);
  }

  /**
   * 每帧更新全部柱子
   * @param {Object<string, number>} valuesByKey 国家 → 当前数值
   * @param {number} deltaSeconds 帧间隔
   */
  update(valuesByKey, deltaSeconds) {
    const ranking = [...this.bars].sort((a, b) => valuesByKey[b.country.key] - valuesByKey[a.country.key]);
    const smoothing = 1 - Math.exp(-deltaSeconds * 7); // 与帧率无关的指数平滑
    ranking.forEach((bar, rank) => {
      const value = valuesByKey[bar.country.key];
      const height = (value / this.maxValue) * this.maxHeight;
      bar.update(value, height, this.getSlotX(rank), rank, smoothing);
      bar.decayFlash(deltaSeconds);
    });
  }

  /** 按国家取柱子 */
  getBar(countryKey) {
    return this.barByKey[countryKey];
  }

  /** 当前最高柱子的高度（镜头据此拉远） */
  getTallestHeight() {
    return Math.max(...this.bars.map((bar) => bar.height));
  }
}
