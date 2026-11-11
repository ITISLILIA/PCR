/**
 * 设备互连 —— 票据生成（仅服务端）。
 *
 * 为什么要和 pairing.ts 分开：手机端组件（device-pair-scanner.tsx）会直接
 * import pairing.ts 里的 parsePairTarget，一旦那里引入 node:crypto，
 * webpack 打包客户端 bundle 时会报 UnhandledSchemeError: node:crypto。
 */
import { randomBytes } from 'node:crypto';

/** 生成票据：24 字节随机，base64url 无填充，避免二维码里出现需要转义的字符 */
export function newTicket(): string {
  return randomBytes(24).toString('base64url');
}
