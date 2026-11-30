/**
 * main.js —— 程序入口 / 总装（只负责"编排"，具体功能都委托给各模块）
 *
 * 状态机：
 *   idle（开场页，背景预览第一年）
 *     → intro（点击开始：开场音效 + 镜头俯冲，约 3.6 秒）
 *     → playing（逐年推进）⇄ paused（暂停）
 *     → ended（播放完：片尾大和弦 + 总结页）
 *
 * 时间模型：yearCursor 是一个"浮点年份下标"，如 3.4 表示从第 3 年走到第 4 年的 40%。
 *   每跨过一个整数，就触发一次"新年份"事件：排程这一小节音乐、检查里程碑。
 */
import * as THREE from 'three';
import { DATASET } from './data.js';
import { Stage } from './stage.js';
import { MetricCluster } from './bars.js';
import { ParticleSystem } from './particles.js';
import { CameraDirector } from './camera.js';
import { SoundEngine } from './audio.js';
import { Hud } from './hud.js';
import { LabelGuard } from './labelguard.js';
import { detectMilestones, formatSteel, formatPower } from './milestones.js';

const SECONDS_PER_YEAR = 2.2;           // 1x 速度下每年持续秒数（同时 = 音乐一小节的长度）
const INTRO_SECONDS = 3.6;              // 开场俯冲 + 音效时长
const SPEED_OPTIONS = [1, 1.5, 2, 0.5]; // 速度档位，点按钮循环切换
const BAR_MAX_HEIGHT = 30;              // 比例尺：全时段最大值对应的 3D 高度
const CLUSTER_OFFSET_X = 20;            // 两个平台中心离原点的距离
const ACCENT = { steel: '#ff7a1a', power: '#36d6ff' };

/** 平滑阶跃，让每年的数值变化"踩在拍子上"，起落更有节奏感 */
const easeSegment = (t) => t * t * (3 - 2 * t);

class App {
  constructor(dataset) {
    this.data = dataset;
    this.yearCount = dataset.years.length;
    this.countryKeys = dataset.countries.map((c) => c.key);

    this.stage = new Stage(document.getElementById('app'));
    this.sound = new SoundEngine();
    this.hud = new Hud();
    this.labelGuard = new LabelGuard(this.stage.labelLayer, () => this.hud.getObstacleRects());
    this.particles = new ParticleSystem(this.stage.scene, 3500);
    this.director = new CameraDirector(this.stage.camera, this.stage.controls);
    this.milestones = detectMilestones(dataset);

    this.clusters = {
      steel: this.createCluster('steel', -CLUSTER_OFFSET_X, '⚙️ 粗钢产量', '单位：亿吨 / 万吨'),
      power: this.createCluster('power', CLUSTER_OFFSET_X, '⚡ 发电量', '单位：万亿度 / 亿度（1 度 = 1 千瓦时）'),
    };

    this.state = 'idle';
    this.yearCursor = 0;
    this.lastYearIndex = -1;
    this.introElapsed = 0;
    this.speedIndex = 0;
    this.isMuted = false;
    this.emitAccumulators = {}; // 每根柱子的"待发射粒子数"累加器（处理小数）
    this.tempVector = new THREE.Vector3();

    this.hud.buildTimelineMarkers(this.milestones, this.yearCount);
    this.hud.setSpeedLabel(this.speed);
    this.bindInputs();

    this.lastFrameTime = performance.now();
    requestAnimationFrame((time) => this.tick(time));
  }

  /** 当前速度倍数 */
  get speed() {
    return SPEED_OPTIONS[this.speedIndex];
  }

  /** 当前每年实际持续的秒数 */
  get secondsPerYear() {
    return SECONDS_PER_YEAR / this.speed;
  }

  /** 创建一个指标平台；比例尺上限取 8 国全时段最大值 */
  createCluster(metricKey, centerX, title, subtitle) {
    const allValues = this.countryKeys.flatMap((key) => this.data[metricKey][key]);
    return new MetricCluster({
      scene: this.stage.scene,
      metricKey,
      title,
      subtitle,
      centerX,
      accentColor: ACCENT[metricKey],
      countries: this.data.countries,
      maxValue: Math.max(...allValues),
      maxHeight: BAR_MAX_HEIGHT,
    });
  }

  /** 按钮 + 键盘快捷键 */
  bindInputs() {
    this.hud.bindControls({
      onStart: () => this.start(),
      onTogglePlay: () => this.togglePause(),
      onRestart: () => this.restart(),
      onCycleSpeed: () => this.cycleSpeed(),
      onToggleMute: () => this.toggleMute(),
      onSeek: (ratio) => this.seek(ratio),
    });
    window.addEventListener('keydown', (event) => {
      if (event.code === 'Space') {
        event.preventDefault();
        if (this.state === 'idle') this.start();
        else this.togglePause();
      } else if (event.code === 'KeyR') this.restart();
      else if (event.code === 'KeyM') this.toggleMute();
      else if (event.code === 'KeyS') this.cycleSpeed();
    });
  }

  // ───────────────────────── 播放控制 ─────────────────────────

  /** 点击"开始"：初始化声音（必须在用户点击里）、开场俯冲 */
  start() {
    if (this.state !== 'idle') return;
    this.sound.init();
    this.sound.setMuted(this.isMuted);
    this.sound.playIntroRiser();
    this.hud.hideIntro();
    this.director.startIntro();
    this.introElapsed = 0;
    this.state = 'intro';
    this.hud.setPlaying(true);
  }

  /** 重播：停掉所有声音和粒子，回到第一年重新开场 */
  restart() {
    this.sound.stopAll();
    this.sound.setPaused(false);
    this.particles.clear();
    this.hud.clearToasts();
    this.hud.hideEnd();
    this.yearCursor = 0;
    this.lastYearIndex = -1;
    this.state = 'idle';
    this.start();
  }

  togglePause() {
    if (this.state === 'playing' || this.state === 'intro') {
      this.pausedFrom = this.state;
      this.state = 'paused';
      this.sound.setPaused(true);
      this.hud.setPlaying(false);
    } else if (this.state === 'paused') {
      this.state = this.pausedFrom;
      this.sound.setPaused(false);
      this.hud.setPlaying(true);
    } else if (this.state === 'ended') {
      this.restart();
    }
  }

  cycleSpeed() {
    this.speedIndex = (this.speedIndex + 1) % SPEED_OPTIONS.length;
    this.hud.setSpeedLabel(this.speed);
  }

  toggleMute() {
    this.isMuted = !this.isMuted;
    this.sound.setMuted(this.isMuted);
    this.hud.setMuted(this.isMuted);
  }

  /** 点击时间轴跳转：跳过的年份不触发里程碑，避免一次性炸一堆特效 */
  seek(ratio) {
    if (this.state === 'idle') return;
    const target = Math.min(Math.max(ratio, 0), 1) * (this.yearCount - 1);
    this.yearCursor = target;
    this.lastYearIndex = Math.floor(target);
    this.hud.hideEnd();
    this.hud.clearToasts();
    if (this.state === 'ended' || this.state === 'intro') {
      this.state = 'playing';
      this.hud.setPlaying(true);
    }
    this.sound.setIntensity(target / (this.yearCount - 1));
  }

  // ───────────────────────── 每帧主循环 ─────────────────────────

  tick(now) {
    // 帧间隔上限 0.1 秒：切到后台再回来时不会"瞬移"
    const deltaSeconds = Math.min((now - this.lastFrameTime) / 1000, 0.1);
    this.lastFrameTime = now;

    this.advanceTime(deltaSeconds);
    const values = this.sampleValues();
    this.clusters.steel.update(values.steel, deltaSeconds);
    this.clusters.power.update(values.power, deltaSeconds);
    this.updateHud(values);

    if (this.state !== 'idle' && this.state !== 'paused') {
      this.emitAmbientParticles(deltaSeconds);
      this.particles.update(deltaSeconds);
    }
    if (this.state !== 'paused') {
      const tallest = Math.max(this.clusters.steel.getTallestHeight(), this.clusters.power.getTallestHeight());
      this.director.update(deltaSeconds, tallest);
    }
    this.stage.render(deltaSeconds);
    this.labelGuard.update(deltaSeconds); // 标签摆好位置之后再查：碰到（或按速度马上要碰到）界面区域的淡出
    requestAnimationFrame((time) => this.tick(time));
  }

  /** 推进时间轴，并在跨过整数年份时触发事件 */
  advanceTime(deltaSeconds) {
    if (this.state === 'intro') {
      this.introElapsed += deltaSeconds;
      if (this.introElapsed >= INTRO_SECONDS) {
        this.state = 'playing';
        this.handleYearReached(0);
      }
      return;
    }
    if (this.state !== 'playing') return;

    this.yearCursor = Math.min(this.yearCursor + deltaSeconds / this.secondsPerYear, this.yearCount - 1);
    const reachedIndex = Math.floor(this.yearCursor);
    while (this.lastYearIndex < reachedIndex) {
      this.handleYearReached(this.lastYearIndex + 1);
    }
    if (this.yearCursor >= this.yearCount - 1) this.finish();
  }

  /** 到达第 yearIndex 年：排程音乐小节、触发该年里程碑 */
  handleYearReached(yearIndex) {
    this.lastYearIndex = yearIndex;
    this.sound.setIntensity(yearIndex / (this.yearCount - 1));
    if (yearIndex < this.yearCount - 1) this.sound.playYearBar(yearIndex, this.secondsPerYear);

    const events = this.milestones.filter((m) => m.yearIndex === yearIndex);
    if (events.length === 0) return;
    events.forEach((event) => this.hud.showToast(event));

    // 同一年有多条事件时，只按最重要的那条出"大动静"
    const headline = events[events.length - 1];
    const isMajor = headline.type !== 'surpass';
    if (isMajor) this.sound.playImpact();
    else this.sound.playWhoosh();

    const chinaBar = this.clusters[headline.metric].getBar('China');
    chinaBar.flash();
    const top = chinaBar.getTopWorldPosition(this.tempVector);
    this.particles.emit({
      origin: top,
      count: isMajor ? 320 : 110,
      color: '#ffd27a',
      spread: 1.6,
      speed: isMajor ? 9 : 5,
      upward: isMajor ? 9 : 6,
      gravity: 7,
      life: 1.8,
    });
    if (isMajor) this.director.focusOn(top);
  }

  /** 播放到最后一年 */
  finish() {
    this.state = 'ended';
    this.hud.setPlaying(false);
    this.sound.playFinale();
    const chinaBars = [this.clusters.steel.getBar('China'), this.clusters.power.getBar('China')];
    chinaBars.forEach((bar) => {
      bar.flash();
      this.particles.emit({ origin: bar.getTopWorldPosition(this.tempVector), count: 400, color: '#ffd27a', spread: 2, speed: 10, upward: 10, gravity: 6, life: 2.2 });
    });
    setTimeout(() => {
      if (this.state === 'ended') this.hud.showEnd(this.buildSummary());
    }, 2600);
  }

  /** 片尾总结：最后一年的对比 + 全程增长倍数 */
  buildSummary() {
    const last = this.yearCount - 1;
    const { steel, power, world, years } = this.data;
    const steelVsUs = steel.China[last] / steel['United States'][last];
    const powerVsUs = power.China[last] / power['United States'][last];
    return [
      {
        label: `⚙️ ${years[last]} 年粗钢产量`,
        value: `中国 ${formatSteel(steel.China[last])}，是美国的 ${steelVsUs.toFixed(1)} 倍，占全球 ${((steel.China[last] / world.steel[last]) * 100).toFixed(0)}%`,
      },
      {
        label: `⚡ ${years[last]} 年发电量`,
        value: `中国 ${formatPower(power.China[last])}，是美国的 ${powerVsUs.toFixed(1)} 倍，占全球 ${((power.China[last] / world.power[last]) * 100).toFixed(0)}%`,
      },
      {
        label: `📈 ${years[0]} → ${years[last]}`,
        value: `中国钢产量增长 ${(steel.China[last] / steel.China[0]).toFixed(1)} 倍，发电量增长 ${(power.China[last] / power.China[0]).toFixed(1)} 倍`,
      },
    ];
  }

  // ───────────────────────── 数据采样与表现 ─────────────────────────

  /** 按当前浮点年份插值出每个国家、全球的数值 */
  sampleValues() {
    const lower = Math.floor(this.yearCursor);
    const upper = Math.min(lower + 1, this.yearCount - 1);
    const t = easeSegment(this.yearCursor - lower);
    const lerpSeries = (series) => series[lower] + (series[upper] - series[lower]) * t;
    const result = { steel: {}, power: {}, yearIndex: lower };
    for (const key of this.countryKeys) {
      result.steel[key] = lerpSeries(this.data.steel[key]);
      result.power[key] = lerpSeries(this.data.power[key]);
    }
    result.worldSteel = lerpSeries(this.data.world.steel);
    result.worldPower = lerpSeries(this.data.world.power);
    return result;
  }

  updateHud(values) {
    this.hud.setYear(this.data.years[values.yearIndex]);
    this.hud.setShares(values.steel.China / values.worldSteel, values.power.China / values.worldPower);
    this.hud.setRatios(values.steel.China / values.steel['United States'], values.power.China / values.power['United States']);
    this.hud.setProgress(this.yearCursor / (this.yearCount - 1));
  }

  /** 持续粒子：钢柱顶溅火星（下落），电柱顶冒电光（上飘）；中国柱特别旺 */
  emitAmbientParticles(deltaSeconds) {
    for (const metricKey of ['steel', 'power']) {
      const cluster = this.clusters[metricKey];
      const isSteel = metricKey === 'steel';
      for (const bar of cluster.bars) {
        const isChina = bar.country.key === 'China';
        const heightRatio = bar.height / BAR_MAX_HEIGHT;
        const rate = isChina ? 22 + 50 * heightRatio : 1.5 + 8 * heightRatio; // 每秒粒子数
        const accumulatorKey = `${metricKey}-${bar.country.key}`;
        const pending = (this.emitAccumulators[accumulatorKey] || 0) + rate * deltaSeconds;
        const count = Math.floor(pending);
        this.emitAccumulators[accumulatorKey] = pending - count;
        if (count === 0) continue;
        this.particles.emit({
          origin: bar.getTopWorldPosition(this.tempVector),
          count,
          color: isSteel ? (isChina ? '#ffb347' : '#ff7a1a') : (isChina ? '#9ff3ff' : '#36d6ff'),
          spread: 1.6,
          speed: isSteel ? 2.6 : 0.8,
          upward: isSteel ? 4.5 : 1.5,
          gravity: isSteel ? 9 : -1.2,
          life: isSteel ? 1.3 : 2.0,
        });
      }
    }
  }
}

new App(DATASET);
