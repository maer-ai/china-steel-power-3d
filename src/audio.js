/**
 * audio.js —— 声音引擎（单一职责：只负责"发声"，不关心画面）
 *
 * 全部声音都用 Web Audio API 实时合成，不依赖任何外部音频文件（无版权问题、可离线）：
 *   1. 氛围和弦铺底（pad）：Dm - B♭ - F - C 的史诗进行，随进度打开低通滤波器，越往后越"亮"越燃
 *   2. 低音 + 鼓点：每"一年"= 音乐上的一小节（4 拍），与画面年份推进严格同步
 *   3. 踩镲 / 军鼓 / 琶音：按进度分层加入，制造逐步推高的紧张感
 *   4. 事件音效：超越（风声扫频 whoosh）、登顶/突破（低频冲击 + 高频闪光）、片尾大和弦
 *
 * 用法（必须在用户点击之后 init，浏览器的自动播放策略要求）：
 *   const sound = new SoundEngine();
 *   sound.init();
 *   sound.playYearBar(yearIndex, secPerYear);  // 每到新的一年调用
 */

/** MIDI 音高编号 → 频率（Hz）。69 = A4 = 440Hz */
const convertMidiToHz = (midi) => 440 * Math.pow(2, (midi - 69) / 12);

// 和弦进行（MIDI 编号）：i - VI - III - VII，电影配乐里最常见的"史诗感"进行
const CHORD_PROGRESSION = [
  [50, 57, 62, 65], // Dm  : D3 A3 D4 F4
  [46, 53, 58, 62], // B♭  : B♭2 F3 B♭3 D4
  [53, 57, 60, 65], // F   : F3 A3 C4 F4
  [48, 55, 60, 64], // C   : C3 G3 C4 E4
];
// 片尾和弦：D 大三和弦（小调全曲最后落到大调，听感是"光明收束"）
const FINAL_CHORD = [38, 50, 57, 62, 66, 69, 74];
// 琶音的音序（和弦内音的下标），每小节 8 个八分音符
const ARP_PATTERN = [0, 1, 2, 3, 2, 1, 2, 3];

export class SoundEngine {
  constructor() {
    this.ctx = null;            // AudioContext，init 之后才有
    this.isMuted = false;
    this.intensity = 0;         // 0~1，当前"燃度"，决定哪些乐器层加入
    this.liveSources = [];      // 已排程的声源，重播时统一停止
    this.masterLevel = 0.85;
  }

  /** 创建音频上下文和整条混音链。只会执行一次 */
  init() {
    if (this.ctx) return;
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.ctx = ctx;

    // 总音量 → 压缩器（防止多个声音叠加时爆音）→ 扬声器
    this.master = ctx.createGain();
    this.master.gain.value = this.masterLevel;
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -16;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.25;
    this.master.connect(compressor).connect(ctx.destination);

    // 混响：用"指数衰减的白噪声"当作脉冲响应，模拟一个空旷的大厅
    this.reverb = ctx.createConvolver();
    this.reverb.buffer = this.createImpulseResponse(3.2, 2.8);
    const reverbReturn = ctx.createGain();
    reverbReturn.gain.value = 0.5;
    this.reverb.connect(reverbReturn).connect(this.master);

    // 两条总线：音乐、音效。各自送一部分信号进混响
    this.musicBus = this.createBus(0.9, 0.35);
    this.sfxBus = this.createBus(1.0, 0.55);

    // 白噪声素材（鼓、风声都靠它），只生成一次反复使用
    this.noiseBuffer = this.createNoiseBuffer(2);

    this.resetPadFilter();
  }

  /** 铺底和弦共用的低通滤波器；重播时新建一个，旧的直接断开即可静音 */
  resetPadFilter() {
    if (this.padFilter) this.padFilter.disconnect();
    this.padFilter = this.ctx.createBiquadFilter();
    this.padFilter.type = 'lowpass';
    this.padFilter.frequency.value = 450;
    this.padFilter.Q.value = 0.8;
    this.padFilter.connect(this.musicBus);
  }

  /** 创建一条"干声 + 混响发送"的总线 */
  createBus(level, reverbSendLevel) {
    const bus = this.ctx.createGain();
    bus.gain.value = level;
    bus.connect(this.master);
    const send = this.ctx.createGain();
    send.gain.value = reverbSendLevel;
    bus.connect(send).connect(this.reverb);
    return bus;
  }

  /** 生成混响脉冲响应：seconds 长度、decay 越大衰减越快 */
  createImpulseResponse(seconds, decay) {
    const rate = this.ctx.sampleRate;
    const length = Math.floor(rate * seconds);
    const buffer = this.ctx.createBuffer(2, length, rate);
    for (let channel = 0; channel < 2; channel++) {
      const samples = buffer.getChannelData(channel);
      for (let i = 0; i < length; i++) {
        samples[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
      }
    }
    return buffer;
  }

  /** 生成一段白噪声 */
  createNoiseBuffer(seconds) {
    const length = Math.floor(this.ctx.sampleRate * seconds);
    const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) samples[i] = Math.random() * 2 - 1;
    return buffer;
  }

  /** 当前音频时钟（秒） */
  get now() {
    return this.ctx.currentTime;
  }

  /** 记录声源，方便 stopAll 统一停止；顺便清理已经结束的 */
  trackSource(source, endTime) {
    this.liveSources.push({ source, endTime });
    if (this.liveSources.length > 400) {
      const now = this.now;
      this.liveSources = this.liveSources.filter((s) => s.endTime > now);
    }
  }

  /** 创建振荡器并登记 */
  createOscillator(type, midiOrHz, startTime, endTime, isHz = false) {
    const osc = this.ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = isHz ? midiOrHz : convertMidiToHz(midiOrHz);
    osc.start(startTime);
    osc.stop(endTime);
    this.trackSource(osc, endTime);
    return osc;
  }

  /** 创建噪声声源并登记 */
  createNoiseSource(startTime, duration) {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;
    src.start(startTime, Math.random() * 1.5);
    src.stop(startTime + duration);
    this.trackSource(src, startTime + duration);
    return src;
  }

  /** 生成一个"起音-衰减"包络的增益节点 */
  createEnvelope(startTime, peak, attack, decay, destination) {
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(peak, startTime + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + attack + decay);
    gain.connect(destination);
    return gain;
  }

  // ───────────────────────── 音乐部分 ─────────────────────────

  /** 设置燃度（0~1）：滤波器逐渐打开，后续小节会加入更多乐器层 */
  setIntensity(progress) {
    if (!this.ctx) return;
    this.intensity = progress;
    this.padFilter.frequency.setTargetAtTime(450 + progress * progress * 3200, this.now, 0.8);
  }

  /**
   * 每进入新的一年调用一次，排程这一小节（4 拍）的全部音乐内容
   * @param {number} yearIndex 年份序号（0 起）
   * @param {number} secPerYear 当前每年持续的秒数（随播放速度变化）
   */
  playYearBar(yearIndex, secPerYear) {
    if (!this.ctx) return;
    const startTime = this.now + 0.03;
    const beat = secPerYear / 4;
    const p = this.intensity;
    const chord = CHORD_PROGRESSION[Math.floor(yearIndex / 2) % CHORD_PROGRESSION.length];

    // 和弦每两年换一次
    if (yearIndex % 2 === 0) this.playPadChord(chord, startTime, secPerYear * 2);

    // 低音：根音降一个八度，第 1、3 拍
    this.playBass(chord[0] - 12, startTime, beat * 1.8);
    this.playBass(chord[0] - 12, startTime + beat * 2, beat * 1.8);

    // 鼓：按燃度分层加入
    this.playKick(startTime, 1.0);
    if (p > 0.15) this.playKick(startTime + beat * 2, 0.8);
    if (p > 0.3) {
      for (let i = 0; i < 8; i++) this.playHat(startTime + (i * beat) / 2, i % 2 ? 0.55 : 0.9);
    }
    if (p > 0.45) {
      this.playSnare(startTime + beat);
      this.playSnare(startTime + beat * 3);
    }
    if (p > 0.6) {
      ARP_PATTERN.forEach((noteIndex, i) => {
        this.playPluck(chord[noteIndex] + 12, startTime + (i * beat) / 2, beat * 0.45);
      });
    }
    if (p > 0.8) this.playKick(startTime + beat * 3.5, 0.6); // 后段加切分，推向高潮
  }

  /** 铺底和弦：每个音两个轻微失谐的锯齿波，叠出"合成弦乐"的厚度 */
  playPadChord(notes, startTime, duration, peak = 0.12, destination = this.padFilter) {
    const endTime = startTime + duration + 1.8;
    const envelope = this.ctx.createGain();
    envelope.gain.setValueAtTime(0, startTime);
    envelope.gain.linearRampToValueAtTime(peak, startTime + 1.0);
    envelope.gain.setValueAtTime(peak, startTime + duration);
    envelope.gain.linearRampToValueAtTime(0, endTime);
    envelope.connect(destination);
    notes.forEach((note) => {
      [-9, 9].forEach((detuneCents) => {
        const osc = this.createOscillator('sawtooth', note, startTime, endTime);
        osc.detune.value = detuneCents;
        const voiceGain = this.ctx.createGain();
        voiceGain.gain.value = 0.5;
        osc.connect(voiceGain).connect(envelope);
      });
    });
  }

  /** 低音：三角波 + 正弦亚低音，经过低通让它圆润 */
  playBass(note, startTime, duration) {
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 380;
    const envelope = this.createEnvelope(startTime, 0.32, 0.01, duration, this.musicBus);
    filter.connect(envelope);
    this.createOscillator('triangle', note, startTime, startTime + duration + 0.05).connect(filter);
    this.createOscillator('sine', note - 12, startTime, startTime + duration + 0.05).connect(filter);
  }

  /** 底鼓：正弦波音高从 150Hz 快速掉到 42Hz，就是"咚"的声音 */
  playKick(startTime, velocity) {
    const osc = this.createOscillator('sine', 150, startTime, startTime + 0.45, true);
    osc.frequency.setValueAtTime(150, startTime);
    osc.frequency.exponentialRampToValueAtTime(42, startTime + 0.12);
    osc.connect(this.createEnvelope(startTime, 0.9 * velocity, 0.003, 0.38, this.musicBus));
  }

  /** 军鼓：带通噪声 + 一点短促的音调 */
  playSnare(startTime) {
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 1800;
    filter.Q.value = 0.7;
    filter.connect(this.createEnvelope(startTime, 0.38, 0.002, 0.18, this.musicBus));
    this.createNoiseSource(startTime, 0.25).connect(filter);
    const tone = this.createOscillator('triangle', 190, startTime, startTime + 0.12, true);
    tone.connect(this.createEnvelope(startTime, 0.15, 0.002, 0.08, this.musicBus));
  }

  /** 踩镲：高通噪声，非常短 */
  playHat(startTime, velocity) {
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = 7500;
    filter.connect(this.createEnvelope(startTime, 0.11 * velocity, 0.001, 0.05, this.musicBus));
    this.createNoiseSource(startTime, 0.08).connect(filter);
  }

  /** 琶音拨弦：方波经过低通，短促明亮 */
  playPluck(note, startTime, duration) {
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(3200, startTime);
    filter.frequency.exponentialRampToValueAtTime(600, startTime + duration);
    filter.connect(this.createEnvelope(startTime, 0.07, 0.004, duration, this.musicBus));
    this.createOscillator('square', note, startTime, startTime + duration + 0.05).connect(filter);
  }

  // ───────────────────────── 事件音效 ─────────────────────────

  /** 开场：3 秒噪声扫频 + 上滑音，像"引擎点火" */
  playIntroRiser() {
    if (!this.ctx) return;
    const t = this.now + 0.02;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 3;
    filter.frequency.setValueAtTime(200, t);
    filter.frequency.exponentialRampToValueAtTime(5000, t + 3);
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.35, t + 2.8);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 3.3);
    filter.connect(gain).connect(this.sfxBus);
    this.createNoiseSource(t, 3.4).connect(filter);
    const rise = this.createOscillator('sawtooth', 55, t, t + 3.3, true);
    rise.frequency.exponentialRampToValueAtTime(440, t + 3);
    const riseFilter = this.ctx.createBiquadFilter();
    riseFilter.type = 'lowpass';
    riseFilter.frequency.value = 1200;
    rise.connect(riseFilter).connect(gain);
    this.playImpact(3.0);
  }

  /** 超越：带通噪声从左扫到右、从低扫到高，"嗖——" */
  playWhoosh() {
    if (!this.ctx) return;
    const t = this.now + 0.02;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 2;
    filter.frequency.setValueAtTime(300, t);
    filter.frequency.exponentialRampToValueAtTime(4500, t + 0.7);
    const panner = this.ctx.createStereoPanner();
    panner.pan.setValueAtTime(-0.8, t);
    panner.pan.linearRampToValueAtTime(0.8, t + 0.8);
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.4, t + 0.35);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
    filter.connect(panner).connect(gain).connect(this.sfxBus);
    this.createNoiseSource(t, 1).connect(filter);
  }

  /**
   * 登顶 / 突破：低频冲击（"轰"）+ 噪声爆裂 + 高频闪光
   * @param {number} delay 延迟多少秒触发
   */
  playImpact(delay = 0) {
    if (!this.ctx) return;
    const t = this.now + 0.02 + delay;
    // 低频轰鸣
    const boom = this.createOscillator('sine', 95, t, t + 2.6, true);
    boom.frequency.setValueAtTime(95, t);
    boom.frequency.exponentialRampToValueAtTime(28, t + 1.4);
    boom.connect(this.createEnvelope(t, 1.0, 0.005, 2.4, this.sfxBus));
    // 噪声爆裂
    const burstFilter = this.ctx.createBiquadFilter();
    burstFilter.type = 'lowpass';
    burstFilter.frequency.setValueAtTime(4000, t);
    burstFilter.frequency.exponentialRampToValueAtTime(300, t + 1.2);
    burstFilter.connect(this.createEnvelope(t, 0.5, 0.003, 1.3, this.sfxBus));
    this.createNoiseSource(t, 1.5).connect(burstFilter);
    // 高频闪光：D 大三和弦的高八度正弦，慢慢消散
    [86, 90, 93, 98].forEach((note, i) => {
      const shimmer = this.createOscillator('sine', note, t + i * 0.04, t + 3.5);
      shimmer.connect(this.createEnvelope(t + i * 0.04, 0.05, 0.02, 3.2, this.sfxBus));
    });
  }

  /** 片尾：D 大和弦长音渐强 + 冲击，滤波器全开 */
  playFinale() {
    if (!this.ctx) return;
    const t = this.now + 0.05;
    const openFilter = this.ctx.createBiquadFilter();
    openFilter.type = 'lowpass';
    openFilter.frequency.setValueAtTime(800, t);
    openFilter.frequency.exponentialRampToValueAtTime(4200, t + 4);
    openFilter.connect(this.musicBus);
    this.playPadChord(FINAL_CHORD, t, 7, 0.16, openFilter);
    this.playImpact(0);
    this.playKick(t, 1.2);
  }

  // ───────────────────────── 控制 ─────────────────────────

  /** 暂停/继续：直接挂起整个音频时钟，已排程的音符会一起"冻住" */
  setPaused(isPaused) {
    if (!this.ctx) return;
    if (isPaused) this.ctx.suspend();
    else this.ctx.resume();
  }

  /** 静音开关 */
  setMuted(isMuted) {
    this.isMuted = isMuted;
    if (!this.ctx) return;
    this.master.gain.setTargetAtTime(isMuted ? 0 : this.masterLevel, this.now, 0.05);
  }

  /** 停止全部已排程的声音（重播时用） */
  stopAll() {
    if (!this.ctx) return;
    const now = this.now;
    this.liveSources.forEach(({ source }) => {
      try {
        source.stop(now);
      } catch (error) {
        // 尚未开始的声源在某些浏览器里 stop(now) 会抛 InvalidStateError，此时直接断开即可
        source.disconnect();
      }
    });
    this.liveSources = [];
    this.resetPadFilter();
    this.intensity = 0;
  }
}
