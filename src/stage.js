/**
 * stage.js —— 3D 舞台（单一职责：渲染基础设施 + 环境布景）
 *
 * 包含：
 *   - WebGL 渲染器 + 带多重采样（MSAA）的泛光后期
 *   - CSS2D 标签渲染器（文字用 DOM 显示，任何缩放下都清晰）
 *   - 相机 + 轨道控制器（用户可以拖拽旋转、滚轮缩放）
 *   - 环境：深空背景、星空、解析式抗锯齿网格地面、灯光
 *
 * ⚠ 抗锯齿三处关键设置（这里踩过坑，改之前先读）：
 *   1) EffectComposer 用的是它自己的 render target，不会继承 renderer 的 antialias 设置。
 *      所以必须显式建一个 samples: 4 的 WebGLRenderTarget，否则一开后期，全屏都是锯齿。
 *   2) GridHelper 那种 1px 密网格在远处必然出摩尔纹，而且 MSAA 救不了（它不是几何边缘问题，
 *      是采样频率问题）。所以网格改成 ShaderMaterial 里的"解析式网格"：用 fwidth 把线宽在
 *      屏幕空间归一化，天然抗锯齿，再按半径淡出，远处不会留下噪点和硬边。
 *   3) 相机近裁面从 0.1 收到 0.5：深度精度提升 5 倍，消除地板与网格之间的 z-fighting。
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';

const BACKGROUND_COLOR = '#04060e';
const MSAA_SAMPLES = 4;   // 多重采样数：4 已经能明显消除边缘锯齿，再往上开销翻倍而收益递减
const CAMERA_NEAR = 0.5;  // 近裁面：越小深度精度越差，0.5 对"最近 10 个单位"的运镜完全够用

/** 网格地面：顶点着色器只把地面坐标传给片元着色器，真正的活都在片元里 */
const GRID_VERTEX_SHADER = /* glsl */ `
  varying vec2 vGroundPosition;
  void main() {
    // PlaneGeometry 在旋转前是 XY 平面，xy 就是"地面坐标"，用它算网格线
    vGroundPosition = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/**
 * 网格地面：片元着色器
 *   - gridMask() 是标准的"解析式网格线"写法：把到最近网格线的距离除以屏幕空间导数(fwidth)，
 *     得到以像素为单位的距离，于是线宽恒为 1 像素左右且自带抗锯齿，多远都不会摩尔纹。
 *   - 细网格 + 粗网格两层叠加，再用半径做 smoothstep 淡出，避免网格铺满整个视野产生噪点。
 */
const GRID_FRAGMENT_SHADER = /* glsl */ `
  varying vec2 vGroundPosition;
  uniform vec3 uFineColor;
  uniform vec3 uCoarseColor;
  uniform float uFineSpacing;
  uniform float uCoarseSpacing;
  uniform float uFadeStart;
  uniform float uFadeEnd;
  uniform float uOpacity;

  float gridMask(vec2 groundPosition, float spacing) {
    vec2 coord = groundPosition / spacing;
    vec2 derivative = max(fwidth(coord), vec2(1e-6)); // 防止除零
    vec2 distanceToLine = abs(fract(coord - 0.5) - 0.5) / derivative;
    return 1.0 - min(min(distanceToLine.x, distanceToLine.y), 1.0);
  }

  void main() {
    float fine = gridMask(vGroundPosition, uFineSpacing);
    float coarse = gridMask(vGroundPosition, uCoarseSpacing);
    float mask = max(fine * 0.45, coarse);              // 粗网格更亮，细网格压暗当底纹
    float radius = length(vGroundPosition);
    float fade = 1.0 - smoothstep(uFadeStart, uFadeEnd, radius);
    vec3 color = mix(uFineColor, uCoarseColor, coarse);
    gl_FragColor = vec4(color, mask * fade * uOpacity);
  }
`;

/** 用 Canvas 画一个中心亮、边缘透明的圆点，给星星当贴图（硬边 1px 方块在移动时会闪） */
function createStarTexture() {
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.35, 'rgba(255,255,255,0.55)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export class Stage {
  /** @param {HTMLElement} container 挂载画布的容器 */
  constructor(container) {
    this.container = container;
    const width = window.innerWidth;
    const height = window.innerHeight;

    // ── 渲染器 ──
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(width, height);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping; // 电影感色调映射
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    // ── 标签渲染器（叠在画布上方，不拦截鼠标） ──
    this.labelRenderer = new CSS2DRenderer();
    this.labelRenderer.setSize(width, height);
    this.labelRenderer.domElement.className = 'label-layer';
    container.appendChild(this.labelRenderer.domElement);

    // ── 场景与相机 ──
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BACKGROUND_COLOR);
    this.scene.fog = new THREE.FogExp2(BACKGROUND_COLOR, 0.0065);
    this.camera = new THREE.PerspectiveCamera(42, width / height, CAMERA_NEAR, 1200);
    this.camera.position.set(0, 90, 160);

    // ── 轨道控制器（拖拽旋转 / 滚轮缩放 / 右键平移） ──
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false; // 关闭阻尼，避免与自动运镜"打架"
    this.controls.maxPolarAngle = Math.PI * 0.49; // 不允许钻到地面以下
    this.controls.minDistance = 10;
    this.controls.maxDistance = 260;

    // ── 后期：渲染 → 泛光 → 输出（色调映射 + sRGB） ──
    // 关键：自己建带 MSAA 的 render target 交给 composer，否则 antialias: true 形同虚设
    const antialiasedTarget = new THREE.WebGLRenderTarget(width, height, {
      samples: MSAA_SAMPLES,
      type: THREE.HalfFloatType, // 半浮点：亮部不被截断，泛光和色调映射才有层次
    });
    this.composer = new EffectComposer(this.renderer, antialiasedTarget);
    this.composer.setSize(width, height); // 立刻按 CSS 尺寸 × pixelRatio 对齐一次
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    // 泛光阈值提到 0.72：只让真正过亮的东西（柱顶、金边、粒子）晕开，普通描边不再闪
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(width, height), 0.85, 0.55, 0.72);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());

    this.buildLights();
    this.buildGround();
    this.buildStars();

    window.addEventListener('resize', () => this.handleResize());
  }

  /** 灯光：环境光打底 + 暖色主光 + 冷色轮廓光，形成冷暖对比 */
  buildLights() {
    this.scene.add(new THREE.HemisphereLight('#7f9cff', '#1a0d08', 0.55));
    const keyLight = new THREE.DirectionalLight('#ffe2c4', 2.2);
    keyLight.position.set(30, 60, 40);
    this.scene.add(keyLight);
    const rimLight = new THREE.DirectionalLight('#3a7bff', 1.6);
    rimLight.position.set(-40, 30, -60);
    this.scene.add(rimLight);
  }

  /** 地面：深色反光地板 + 一层着色器网格（自带抗锯齿，远处平滑淡出） */
  buildGround() {
    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(400, 64),
      new THREE.MeshStandardMaterial({ color: '#070b16', metalness: 0.7, roughness: 0.55 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.36;
    this.scene.add(floor);

    this.grid = new THREE.Mesh(
      new THREE.PlaneGeometry(800, 800, 1, 1),
      new THREE.ShaderMaterial({
        uniforms: {
          uFineColor: { value: new THREE.Color('#1b3b5c') },
          uCoarseColor: { value: new THREE.Color('#3f8fd0') },
          uFineSpacing: { value: 2 },    // 细网格间距（与原来的 400/200 一致）
          uCoarseSpacing: { value: 20 },  // 粗网格间距（与原来的 400/20 一致）
          uFadeStart: { value: 70 },      // 从这里开始淡出
          uFadeEnd: { value: 230 },       // 到这里完全消失，杜绝远处摩尔纹
          uOpacity: { value: 0.9 },
        },
        vertexShader: GRID_VERTEX_SHADER,
        fragmentShader: GRID_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,               // 不写深度：网格不该遮挡任何东西
        blending: THREE.AdditiveBlending, // 加法混合：网格像"发光的地面刻线"
      }),
    );
    this.grid.rotation.x = -Math.PI / 2;
    this.grid.position.y = -0.34;
    this.scene.add(this.grid);
  }

  /** 星空：在半球壳上随机撒点，缓慢旋转 */
  buildStars() {
    const starCount = 2500;
    const positions = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      // 在单位球面上均匀取点，再乘半径
      const u = Math.random();
      const v = Math.random();
      const theta = 2 * Math.PI * u;
      const phi = Math.acos(2 * v - 1);
      const radius = 350 + Math.random() * 250;
      positions[i * 3] = radius * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = Math.abs(radius * Math.cos(phi)) * 0.8 + 20; // 只放在地平线以上
      positions[i * 3 + 2] = radius * Math.sin(phi) * Math.sin(theta);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.stars = new THREE.Points(
      geometry,
      new THREE.PointsMaterial({
        color: '#9fb8ff',
        size: 2.2,
        map: createStarTexture(),      // 柔边圆点：硬边方块在镜头移动时会闪烁
        sizeAttenuation: true,
        fog: false,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        opacity: 0.85,
      }),
    );
    this.scene.add(this.stars);
  }

  /** 3D 标签所在的 DOM 容器（标签避让要读里面每个标签的位置） */
  get labelLayer() {
    return this.labelRenderer.domElement;
  }

  /** 窗口大小变化时同步更新相机和所有渲染器 */
  handleResize() {
    const width = window.innerWidth;
    const height = window.innerHeight;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.composer.setSize(width, height);
    this.labelRenderer.setSize(width, height);
  }

  /** 渲染一帧 */
  render(deltaSeconds) {
    this.stars.rotation.y += deltaSeconds * 0.004;
    this.composer.render();
    this.labelRenderer.render(this.scene, this.camera);
  }
}
