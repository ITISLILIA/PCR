'use client';

/**
 * WebGL 画质增强（Anime4K 风格实时放大）。
 *
 * 设计约束（lead 明确要求）：
 *  - 不改 player-shell 一行代码：本模块在外部拿 <video>，把帧画到自己的 <canvas> 上，
 *    由 anime-enhance-layer.tsx 负责定位叠加；
 *  - 任何一步失败（无 WebGL、着色器编译失败、跨域污染画布）都必须能无缝退回原始 <video>，
 *    即「降级」而不是「报错黑屏」。
 *
 * 管线（每帧）：
 *   1) 亮度通道做边缘检测，得到梯度幅度；
 *   2) 按梯度把像素分成「平坦/边缘」两类，平坦区直接双线性放大，边缘区做方向性插值；
 *   3) 对放大后的结果再跑一遍轻量锐化（unsharp），让线条更干净。
 * 这是 Anime4K 的近似实现（Anime4K 是逐级 CNN，这里用短着色器达到肉眼接近的效果）。
 */

export type EnhanceStrength = 'off' | 'light' | 'strong';

export interface EnhanceStats {
  /** 渲染帧率（每秒） */
  fps: number;
  /** 原始视频尺寸 */
  videoWidth: number;
  videoHeight: number;
  /** 输出画布尺寸 */
  canvasWidth: number;
  canvasHeight: number;
  /** 当前生效的强度 */
  strength: Exclude<EnhanceStrength, 'off'>;
}

export interface EnhanceRenderer {
  /** 渲染一帧；返回 false 表示当前无法取帧（视频未就绪/跨域），调用方应保持直出 */
  render(): boolean;
  /** 更新输出画布尺寸（CSS 像素 × devicePixelRatio） */
  resize(width: number, height: number): void;
  /** 切换强度 */
  setStrength(strength: Exclude<EnhanceStrength, 'off'>): void;
  getStats(): EnhanceStats | null;
  /** 是否真的在工作（上下文可用且至少成功渲染过一帧） */
  isActive(): boolean;
  dispose(): void;
}

const VERTEX_SOURCE = `
attribute vec2 a_position;
varying vec2 v_uv;
void main() {
  v_uv = vec2((a_position.x + 1.0) * 0.5, 1.0 - (a_position.y + 1.0) * 0.5);
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

/**
 * 单 pass 版的 Anime4K 近似：
 *  - 先取 4 邻域计算 luma 梯度；
 *  - 梯度小（平坦/渐变区）用更宽的 tent 采样，抑制噪点与振铃；
 *  - 梯度大（线条）沿梯度切向做插值并加强对比，让线条更锐；
 *  - 最后做一次很轻的 unsharp mask。
 */
const FRAGMENT_SOURCE = `
precision mediump float;

uniform sampler2D u_texture;
uniform vec2 u_texel;
uniform float u_edges;   // 边缘增强系数
uniform float u_sharpen; // unsharp 系数

varying vec2 v_uv;

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  vec2 t = u_texel;

  vec3 c  = texture2D(u_texture, v_uv).rgb;
  vec3 n  = texture2D(u_texture, v_uv + vec2(0.0, -t.y)).rgb;
  vec3 s  = texture2D(u_texture, v_uv + vec2(0.0,  t.y)).rgb;
  vec3 w  = texture2D(u_texture, v_uv + vec2(-t.x, 0.0)).rgb;
  vec3 e  = texture2D(u_texture, v_uv + vec2( t.x, 0.0)).rgb;

  float lc = luma(c);
  float gx = abs(luma(w) - luma(e));
  float gy = abs(luma(n) - luma(s));
  float grad = length(vec2(gx, gy));

  // 平坦区：更宽的 tent（对角采样）取平均，避免噪点被放大
  vec3 nw = texture2D(u_texture, v_uv + vec2(-t.x, -t.y)).rgb;
  vec3 ne = texture2D(u_texture, v_uv + vec2( t.x, -t.y)).rgb;
  vec3 sw = texture2D(u_texture, v_uv + vec2(-t.x,  t.y)).rgb;
  vec3 se = texture2D(u_texture, v_uv + vec2( t.x,  t.y)).rgb;
  vec3 smooth = (c * 4.0 + (n + s + w + e) * 2.0 + (nw + ne + sw + se)) / 16.0;

  // 边缘区：沿梯度切向插值，相当于「沿着线条方向」补点，线条更直
  vec3 edges;
  if (gx > gy) {
    vec3 up   = texture2D(u_texture, v_uv + vec2(-t.x, 0.0) * 1.5).rgb;
    vec3 down = texture2D(u_texture, v_uv + vec2( t.x, 0.0) * 1.5).rgb;
    edges = (c * 2.0 + up + down) * 0.25;
  } else {
    vec3 left  = texture2D(u_texture, v_uv + vec2(0.0, -t.y) * 1.5).rgb;
    vec3 right = texture2D(u_texture, v_uv + vec2(0.0,  t.y) * 1.5).rgb;
    edges = (c * 2.0 + left + right) * 0.25;
  }

  float edgeWeight = smoothstep(0.04, 0.24, grad);
  vec3 color = mix(smooth, edges, edgeWeight);

  // 边缘处提一点对比，线条更「干净」
  float boost = 1.0 + u_edges * edgeWeight;
  color = clamp((color - 0.5) * boost + 0.5, 0.0, 1.0);

  // 轻量 unsharp：用亮度差做细锐化，避免色边
  float lumaColor = luma(color);
  float lumaBlur = luma(smooth);
  color += (lumaColor - lumaBlur) * u_sharpen * vec3(1.0);

  gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

/** 创建增强渲染器；返回 null 表示当前设备不支持，调用方应回退到原始播放 */
export function createEnhanceRenderer(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  strength: Exclude<EnhanceStrength, 'off'> = 'light',
): EnhanceRenderer | null {
  const gl = (canvas.getContext('webgl', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  }) || canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
  if (!gl) return null;

  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE);
  if (!vertex || !fragment) {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }

  const program = gl.createProgram();
  if (!program) return null;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  gl.useProgram(program);

  const positionBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const positionLocation = gl.getAttribLocation(program, 'a_position');
  gl.enableVertexAttribArray(positionLocation);
  gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);

  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);

  const uTexel = gl.getUniformLocation(program, 'u_texel');
  const uEdges = gl.getUniformLocation(program, 'u_edges');
  const uSharpen = gl.getUniformLocation(program, 'u_sharpen');

  let current: Exclude<EnhanceStrength, 'off'> = strength;
  let frames = 0;
  let active = false;
  let disposed = false;
  let windowStart = 0;
  let windowFrames = 0;
  let fps = 0;
  let lastStats: EnhanceStats | null = null;
  let lastVideoW = 0;
  let lastVideoH = 0;

  const applyStrength = () => {
    const edges = current === 'strong' ? 0.18 : 0.1;
    const sharpen = current === 'strong' ? 0.16 : 0.09;
    gl.uniform1f(uEdges, edges);
    gl.uniform1f(uSharpen, sharpen);
  };
  applyStrength();

  return {
    render(): boolean {
      if (disposed) return false;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!vw || !vh || video.readyState < 2) return false;
      if (canvas.width === 0 || canvas.height === 0) return false;

      try {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, video);
      } catch {
        // 跨域视频会被污染，直接放弃增强（调用方回退直出）
        return false;
      }

      if (vw !== lastVideoW || vh !== lastVideoH) {
        lastVideoW = vw;
        lastVideoH = vh;
        gl.uniform2f(uTexel, 1 / vw, 1 / vh);
      }

      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      frames += 1;
      active = true;
      const now = performance.now();
      if (!windowStart) windowStart = now;
      windowFrames += 1;
      if (now - windowStart >= 1000) {
        fps = Math.round((windowFrames * 1000) / (now - windowStart));
        windowStart = now;
        windowFrames = 0;
      }
      lastStats = {
        fps,
        videoWidth: vw,
        videoHeight: vh,
        canvasWidth: canvas.width,
        canvasHeight: canvas.height,
        strength: current,
      };
      return true;
    },

    resize(width: number, height: number) {
      if (disposed) return;
      const w = Math.max(1, Math.round(width));
      const h = Math.max(1, Math.round(height));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
    },

    setStrength(next) {
      current = next;
      applyStrength();
    },

    getStats() {
      return lastStats;
    },

    isActive() {
      return active && frames > 0;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      gl.deleteTexture(texture);
      gl.deleteBuffer(positionBuffer);
      gl.deleteProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}

/** 设备是否「看起来」带得动画质增强：低并发/省电模式下直接不启用 */
export function isLowPerformanceDevice(): boolean {
  if (typeof navigator === 'undefined') return true;
  const cores = navigator.hardwareConcurrency || 0;
  if (cores > 0 && cores <= 4) return true;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (typeof memory === 'number' && memory > 0 && memory <= 4) return true;
  // 省流量/省电模式下用户明确希望轻量
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return true;
  return false;
}
