/**
 * particles.js —— 粒子系统（火星 / 电光）
 *
 * 用一个 THREE.Points 管理固定数量的粒子（对象池），避免频繁创建销毁：
 *   - 每个粒子有：位置、速度、剩余寿命、初始颜色、重力系数
 *   - 采用"加法混合"（AdditiveBlending），粒子越叠越亮，配合泛光(Bloom)出光晕
 *   - 粒子"消亡"= 颜色渐变到黑色（加法混合下黑色等于透明）
 */
import * as THREE from 'three';

/** 用 Canvas 画一个中心亮、边缘透明的圆点，作为粒子贴图 */
function createGlowTexture() {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.25, 'rgba(255,255,255,0.8)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  return new THREE.CanvasTexture(canvas);
}

export class ParticleSystem {
  /**
   * @param {THREE.Scene} scene
   * @param {number} capacity 最多同时存在的粒子数
   */
  constructor(scene, capacity = 3000) {
    this.capacity = capacity;
    this.cursor = 0; // 下一个要复用的粒子下标（环形覆盖最老的粒子）

    this.positions = new Float32Array(capacity * 3);
    this.colors = new Float32Array(capacity * 3);
    this.velocities = new Float32Array(capacity * 3);
    this.baseColors = new Float32Array(capacity * 3);
    this.lifeLeft = new Float32Array(capacity);  // 剩余寿命（秒）
    this.lifeTotal = new Float32Array(capacity); // 总寿命（秒）
    this.gravity = new Float32Array(capacity);   // 重力系数：火星为正（下落），电光为负（上飘）

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(this.colors, 3));
    this.geometry = geometry;

    const material = new THREE.PointsMaterial({
      size: 0.35,
      map: createGlowTexture(),
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(geometry, material);
    this.points.frustumCulled = false; // 粒子位置一直在变，关闭视锥剔除避免闪烁
    scene.add(this.points);

    this.tempColor = new THREE.Color();
  }

  /**
   * 发射一批粒子
   * @param {object} options
   * @param {THREE.Vector3} options.origin 发射中心
   * @param {number} options.count 数量
   * @param {string|THREE.Color} options.color 颜色
   * @param {number} options.spread 水平扩散半径（发射点随机偏移）
   * @param {number} options.speed 初速度大小
   * @param {number} options.upward 向上的额外初速度
   * @param {number} options.gravity 重力（正=下落，负=上飘）
   * @param {number} options.life 平均寿命（秒）
   */
  emit({ origin, count, color, spread = 0.6, speed = 3, upward = 4, gravity = 9, life = 1.2 }) {
    this.tempColor.set(color);
    for (let n = 0; n < count; n++) {
      const i = this.cursor;
      this.cursor = (this.cursor + 1) % this.capacity;
      const i3 = i * 3;

      this.positions[i3] = origin.x + (Math.random() - 0.5) * spread;
      this.positions[i3 + 1] = origin.y;
      this.positions[i3 + 2] = origin.z + (Math.random() - 0.5) * spread;

      // 随机方向的水平速度 + 向上速度
      const angle = Math.random() * Math.PI * 2;
      const horizontal = speed * (0.3 + Math.random() * 0.7);
      this.velocities[i3] = Math.cos(angle) * horizontal;
      this.velocities[i3 + 1] = upward * (0.5 + Math.random());
      this.velocities[i3 + 2] = Math.sin(angle) * horizontal;

      // 每个粒子颜色稍微随机，看起来更自然
      const jitter = 0.75 + Math.random() * 0.5;
      this.baseColors[i3] = this.tempColor.r * jitter;
      this.baseColors[i3 + 1] = this.tempColor.g * jitter;
      this.baseColors[i3 + 2] = this.tempColor.b * jitter;

      const lifetime = life * (0.6 + Math.random() * 0.8);
      this.lifeLeft[i] = lifetime;
      this.lifeTotal[i] = lifetime;
      this.gravity[i] = gravity;
    }
  }

  /** 每帧推进：更新位置、速度和颜色淡出 */
  update(deltaSeconds) {
    for (let i = 0; i < this.capacity; i++) {
      const i3 = i * 3;
      if (this.lifeLeft[i] <= 0) {
        // 已消亡：颜色置黑（加法混合下不可见）
        this.colors[i3] = this.colors[i3 + 1] = this.colors[i3 + 2] = 0;
        continue;
      }
      this.lifeLeft[i] -= deltaSeconds;
      this.velocities[i3 + 1] -= this.gravity[i] * deltaSeconds;
      // 简单空气阻力，让轨迹有"减速"的质感
      const drag = 1 - 0.8 * deltaSeconds;
      this.velocities[i3] *= drag;
      this.velocities[i3 + 2] *= drag;

      this.positions[i3] += this.velocities[i3] * deltaSeconds;
      this.positions[i3 + 1] += this.velocities[i3 + 1] * deltaSeconds;
      this.positions[i3 + 2] += this.velocities[i3 + 2] * deltaSeconds;

      // 落到地面以下就不再往下（火星"落地"）
      if (this.positions[i3 + 1] < 0.05) {
        this.positions[i3 + 1] = 0.05;
        this.velocities[i3 + 1] *= -0.25;
      }

      const lifeRatio = Math.max(this.lifeLeft[i] / this.lifeTotal[i], 0);
      this.colors[i3] = this.baseColors[i3] * lifeRatio;
      this.colors[i3 + 1] = this.baseColors[i3 + 1] * lifeRatio;
      this.colors[i3 + 2] = this.baseColors[i3 + 2] * lifeRatio;
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.color.needsUpdate = true;
  }

  /** 清空全部粒子（重播时用） */
  clear() {
    this.lifeLeft.fill(0);
  }
}
