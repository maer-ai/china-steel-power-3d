/**
 * camera.js —— 自动运镜导演（单一职责：决定相机每一帧在哪、看哪）
 *
 * 运镜规则：
 *   1. 开场俯冲：从高空远处，用缓动曲线降落到全景机位
 *   2. 全景跟随：最高柱子越高，相机越远越高（保证始终"装得下"），同时左右缓慢摇摆
 *   3. 里程碑特写：短暂推近到指定柱顶，再拉回全景
 *   4. 手动接管：用户拖拽/缩放后暂停自动运镜，空闲 8 秒后自动恢复
 */
import * as THREE from 'three';

const INTRO_DURATION = 4.5;       // 开场俯冲时长（秒）
const MANUAL_HOLD_SECONDS = 8;    // 用户操作后多少秒恢复自动运镜
const FOCUS_DURATION = 3.2;       // 里程碑特写时长（秒）

/** 三次缓入缓出：0→1 的 S 形曲线 */
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
/** 平滑阶跃：把 x 从 [edge0, edge1] 平滑映射到 [0, 1] */
const smoothStep = (edge0, edge1, x) => {
  const t = Math.min(Math.max((x - edge0) / (edge1 - edge0), 0), 1);
  return t * t * (3 - 2 * t);
};

export class CameraDirector {
  /**
   * @param {THREE.PerspectiveCamera} camera
   * @param {import('three/addons/controls/OrbitControls.js').OrbitControls} controls
   */
  constructor(camera, controls) {
    this.camera = camera;
    this.controls = controls;
    this.clock = 0;                 // 导演自己的计时（秒）
    this.introTime = Infinity;      // 开场已进行的时间；Infinity 表示不在开场中
    this.introStart = new THREE.Vector3(0, 110, 210);
    this.smoothedTallest = 3;       // 平滑后的"最高柱高度"
    this.manualUntil = 0;           // 手动接管截止时间
    this.focus = null;              // 当前特写 { target: Vector3, startTime }

    this.desiredPosition = new THREE.Vector3();
    this.desiredTarget = new THREE.Vector3();
    this.currentTarget = new THREE.Vector3(0, 2, 0);

    // 用户开始拖拽/缩放时，暂停自动运镜
    controls.addEventListener('start', () => {
      this.manualUntil = this.clock + MANUAL_HOLD_SECONDS;
    });
  }

  /** 开始开场俯冲 */
  startIntro() {
    this.introTime = 0;
    this.camera.position.copy(this.introStart);
    this.manualUntil = 0;
    this.focus = null;
  }

  /** 推一个特写到某个世界坐标（一般是中国柱顶） */
  focusOn(worldPosition) {
    this.focus = { target: worldPosition.clone(), startTime: this.clock };
  }

  /**
   * 每帧更新
   * @param {number} deltaSeconds 帧间隔
   * @param {number} tallestHeight 当前最高柱子的高度
   */
  update(deltaSeconds, tallestHeight) {
    this.clock += deltaSeconds;

    // 用户手动操作期间，只维持轨道控制器，不改相机
    if (this.clock < this.manualUntil) {
      this.controls.update();
      return;
    }

    // ① 全景机位：随最高柱的高度拉远升高 + 左右摇摆
    this.smoothedTallest += (tallestHeight - this.smoothedTallest) * (1 - Math.exp(-deltaSeconds * 1.2));
    const h = this.smoothedTallest;
    const radius = 58 + h * 1.35;
    const swingAngle = Math.sin(this.clock * 0.11) * 0.3; // 约 ±17° 摇摆（太大会让一侧平台离镜头过远、标签挤成一团）
    this.desiredPosition.set(Math.sin(swingAngle) * radius, 9 + h * 0.8, Math.cos(swingAngle) * radius);
    this.desiredTarget.set(0, 1.5 + h * 0.38, 0);

    // ② 特写：在 FOCUS_DURATION 内"推近→停留→拉回"
    if (this.focus) {
      const t = (this.clock - this.focus.startTime) / FOCUS_DURATION;
      if (t >= 1) {
        this.focus = null;
      } else {
        const weight = smoothStep(0, 0.25, t) * (1 - smoothStep(0.7, 1, t)) * 0.8;
        const focusTarget = this.focus.target;
        const focusPosition = new THREE.Vector3(focusTarget.x * 0.6, focusTarget.y + 5, focusTarget.z + 26 + focusTarget.y * 0.35);
        this.desiredPosition.lerp(focusPosition, weight);
        this.desiredTarget.lerp(focusTarget, weight);
      }
    }

    // ③ 开场俯冲：从高空起点插值到全景机位
    let followRate = 2.2;
    if (this.introTime < INTRO_DURATION) {
      this.introTime += deltaSeconds;
      const k = easeInOutCubic(Math.min(this.introTime / INTRO_DURATION, 1));
      this.desiredPosition.lerpVectors(this.introStart, this.desiredPosition, k);
      followRate = 20; // 开场阶段直接跟着曲线走
    }

    // 平滑跟随：与帧率无关的指数插值
    const blend = 1 - Math.exp(-deltaSeconds * followRate);
    this.camera.position.lerp(this.desiredPosition, blend);
    this.currentTarget.lerp(this.desiredTarget, blend);
    this.camera.lookAt(this.currentTarget);
    this.controls.target.copy(this.currentTarget);
  }
}
