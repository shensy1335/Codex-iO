// Both the paired Host path and the signed local TLS path require an exact private endpoint.
export function privateEndpoint(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const parts = /^wss:\/\/(\d{1,3}(?:\.\d{1,3}){3}):7446\/codex$/.exec(url);
  if (!parts || parts[0] !== url) return false;
  const octets = parts[1].split('.');
  if (octets.some(n => String(Number(n)) !== n || Number(n) > 255)) return false;
  const a = Number(octets[0]), b = Number(octets[1]);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function grantError(error: unknown): string {
  const code = (error as {code?: string} | undefined)?.code;
  switch (code) {
    case 'PERMISSION_DENIED': return '手机未授权此地址 · 请确认雷鸟授权提示';
    case 'TLS_ERROR': return '证书校验失败 · 请核对 Mac 并重扫最新配对码';
    case 'UNSUPPORTED':
    case 'METHOD_NOT_FOUND': return '雷鸟宿主不支持扫码授权 · 请更新雷鸟 AI';
    case 'NETWORK_ERROR':
    case 'TIMEOUT': return '无法连接 Mac · 请检查私网，换 IP 后需重新扫码';
    default: return '授权未完成 · 可点重连或重新扫码';
  }
}
