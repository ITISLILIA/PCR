/**
 * 源请求失败的可行动文案（与 Next Route 分开：Route 文件只能导出 HTTP 方法等固定字段）。
 */
/**
 * 把底层异常翻译成用户能行动的错误文案。
 *
 * 只做「说清楚」：真正的原因差异（DNS 被污染、出口被 Cloudflare 拦、网络不通）
 * 在 UI 上都只显示成一句 fetch failed，用户无法判断该换源还是该换网络。
 */
export function describeSourceError(err: unknown): string {
  if (err instanceof Error && err.message) {
    // undici 的 fetch 失败统一报 "fetch failed"，真实原因在 cause.code
    if (err.message !== 'fetch failed') return err.message;
  }
  const cause = err instanceof Error ? (err.cause as { code?: string } | undefined) : undefined;
  const code = cause?.code;
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return '域名解析失败（本机 DNS 无解析结果，可能被劫持/污染）';
    case 'ECONNRESET':
      return '连接被重置（源站或中间设备断开）';
    case 'ECONNREFUSED':
      return '连接被拒绝';
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return '连接超时';
    case 'CERT_HAS_EXPIRED':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      return 'HTTPS 证书校验失败';
    default:
      return code ? `网络错误（${code}）` : '请求失败';
  }
}
