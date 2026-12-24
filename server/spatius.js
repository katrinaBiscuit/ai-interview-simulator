/**
 * Spatius Console API 封装。
 * 只在 Node 后端调用：API Key 永远不进入浏览器。
 * 文档：https://docs.spatius.ai/api-reference/auth
 * 字段与区域处理对照官方示例 servers/python/app.py、config.py。
 */

const CONSOLE_HOSTS = {
  'us-west': 'https://console.us-west.spatius.ai',
  'ap-northeast': 'https://console.ap-northeast.spatius.ai',
  // 国内版控制台域名与国际版不同（见官方 API 文档 Regions 一节）
  'cn-beijing': 'https://console.cn-beijing.spatialwalk.top',
};

/**
 * 拼出 Session Token 接口的 base URL（到 /v1/console 为止）。
 * - 显式 SPATIUS_CONSOLE_ENDPOINT 优先级最高；
 * - auto/空 时签发服务回退到 us-west（官方说明：token 不与签发区域绑定，
 *   客户端 SDK 仍可自行选择最近接入区域）；
 * - cn-beijing 使用国内域名。
 */
function resolveConsoleBase({ region, endpoint }) {
  if (endpoint) return endpoint.replace(/\/+$/, '');
  if (region === 'cn-beijing') {
    return `${CONSOLE_HOSTS['cn-beijing']}/v1/console`;
  }
  const resolvedRegion = !region || region === 'auto' ? 'us-west' : region;
  const host = CONSOLE_HOSTS[resolvedRegion] ?? `https://console.${resolvedRegion}.spatius.ai`;
  return `${host}/v1/console`;
}

/** 不同版本控制台返回字段可能不同，按优先级提取 token。 */
function extractToken(payload) {
  const directKeys = ['sessionToken', 'sessionKey', 'token'];
  for (const key of directKeys) {
    if (payload?.[key]) return payload[key];
  }
  const nested = payload?.data;
  if (nested && typeof nested === 'object') {
    for (const key of directKeys) {
      if (nested[key]) return nested[key];
    }
  }
  return null;
}

/**
 * 用 API Key 换取短期 Session Token，供浏览器直连 Motion Server。
 * @param {object} opts
 * @param {string} opts.apiKey
 * @param {string} [opts.region] us-west | ap-northeast | cn-beijing | auto
 * @param {string} [opts.endpoint] 自定义控制台 base URL
 * @param {number} [opts.ttlSeconds]
 * @returns {Promise<string>}
 */
export async function createSessionToken({
  apiKey,
  region = 'auto',
  endpoint = '',
  ttlSeconds = 55 * 60,
}) {
  const base = resolveConsoleBase({ region, endpoint });
  const expireAt = Math.floor(Date.now() / 1000) + ttlSeconds;

  const res = await fetch(`${base}/session-tokens`, {
    method: 'POST',
    headers: {
      'X-Api-Key': apiKey,
      'Content-Type': 'application/json',
    },
    // modelVersion 传空字符串表示使用 App 当前默认模型版本（与官方示例一致）
    body: JSON.stringify({ expireAt, modelVersion: '' }),
  });

  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`Spatius Token 接口返回 ${res.status}：${raw.slice(0, 500)}`);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Spatius Token 接口返回无法解析：${raw.slice(0, 500)}`);
  }

  if (data.errors) {
    throw new Error(`Spatius Token 接口报错：${JSON.stringify(data.errors).slice(0, 500)}`);
  }

  const token = extractToken(data);
  if (!token) {
    throw new Error(`Spatius Token 接口未返回可识别的 token 字段：${raw.slice(0, 300)}`);
  }
  return token;
}
