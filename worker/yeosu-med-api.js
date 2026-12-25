/**
 * 여수 지금 열림 — 응급실 실시간 가용병상 Cloudflare Worker 프록시
 *
 * GET /er-live : 국립중앙의료원 응급실 실시간 가용병상 (60초 엣지 캐시, 60초마다 갱신)
 * GET /health  : 헬스 체크 (업스트림 호출 없음)
 *
 * 환경변수(Worker Secret): DATA_GO_KR_KEY — 공공데이터포털 일반 인증키.
 *   응답·오류 메시지·헤더·로그 어디에도 값을 넣지 않는다.
 *
 * 응답 형식은 저장소의 data/er_live.json(app.js가 읽는 스키마)과 같고,
 * provider / cacheMaxAgeSec / liveMeta 필드가 추가된다.
 */

const ALLOWED_ORIGINS = new Set([
  'https://yeosu-med.github.io',
]);
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const SIDO_NAMES = ['전남광주통합특별시', '전라남도'];
const CITY = '여수시';
const API_BASE = 'https://apis.data.go.kr/B552657';
const URL_ER_LIVE = `${API_BASE}/ErmctInfoInqireService/getEmrrmRltmUsefulSckbdInfoInqire`;
const URL_ER_LIST = `${API_BASE}/ErmctInfoInqireService/getEgytListInfoInqire`;

const LIVE_CACHE_TTL = 60; // 응급실 실시간 병상 응답 캐시(초)
const LIST_CACHE_TTL = 21600; // 응급의료기관 목록 캐시(초) — 6시간
const STALE_CACHE_TTL = 21600; // 업스트림 장애 대비 마지막 정상 응답 백업(초) — 6시간
const STALE_RETRY_TTL = 30; // 장애 중 재시도 간격(초)
const UPSTREAM_TIMEOUT_MS = 8000;

const LIVE_CACHE_KEY = 'https://yeosu-med-live.internal/er-live/v1';
const STALE_CACHE_KEY = 'https://yeosu-med-live.internal/er-live-stale/v1';
const LIST_CACHE_KEY = 'https://yeosu-med-live.internal/er-facilities/v1';

const NOTICE =
  '실시간 병상은 각 병원이 국립중앙의료원 E-Gen에 신고한 값입니다. 실제 입원 가능 여부는 병원에 전화로 확인하세요.';

class UpstreamError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// ------------------------------------------------------------------ CORS / 응답
function allowedOrigin(request) {
  const origin = request.headers.get('Origin') || '';
  if (!origin) return null;
  if (ALLOWED_ORIGINS.has(origin) || LOCAL_ORIGIN_RE.test(origin)) return origin;
  return null;
}

function corsHeaders(origin) {
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers': 'X-Cache, X-Cache-Age, X-Live-Source, X-Data-Updated-At',
    Vary: 'Origin',
  };
}

function jsonResponse(obj, status, origin, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(origin),
      ...extraHeaders,
    },
  });
}

// ------------------------------------------------------------------ 시간 / 값 변환
function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Date → KST(+09:00) ISO 8601 문자열 */
function isoKst(date) {
  const t = new Date(date.getTime() + 9 * 3600 * 1000);
  return (
    `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}` +
    `T${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}:${pad2(t.getUTCSeconds())}+09:00`
  );
}

/** hvidate(YYYYMMDDHHMMSS, KST) → ISO 8601. 형식이 어긋나면 null. */
function fromHvidate(raw) {
  const s = String(raw || '').trim();
  if (!/^\d{14}$/.test(s)) return null;
  const y = Number(s.slice(0, 4));
  const mo = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  const h = Number(s.slice(8, 10));
  const mi = Number(s.slice(10, 12));
  const se = Number(s.slice(12, 14));
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null;
  const check = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d
  ) {
    return null;
  }
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+09:00`;
}

function flag(value) {
  const v = String(value == null ? '' : value).trim().toUpperCase();
  if (v === 'Y' || v === '1' || v === 'TRUE') return true;
  if (v === '') return null;
  return false;
}

function toInt(value) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(String(value).trim());
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function telDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function formatTel(value) {
  const digits = telDigits(value);
  if (digits.length === 10 && digits.startsWith('06')) {
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 9) return `${digits.slice(0, 2)}-${digits.slice(2, 5)}-${digits.slice(5)}`;
  if (digits.length === 8) return `${digits.slice(0, 4)}-${digits.slice(4)}`;
  return String(value || '').trim();
}

// ------------------------------------------------------------------ XML 파싱
function unescapeXml(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** data.go.kr XML(<response><header>…<body><items><item>…) → {code, msg, total, items} */
function parseXmlItems(text) {
  const rcMatch = text.match(/<resultCode>\s*([^<]*?)\s*<\/resultCode>/);
  const msgMatch = text.match(/<resultMsg>\s*([^<]*?)\s*<\/resultMsg>/);
  const totalMatch = text.match(/<totalCount>\s*([^<]*?)\s*<\/totalCount>/);
  const code = (rcMatch ? rcMatch[1] : '').trim();
  const msg = (msgMatch ? msgMatch[1] : '')
    .trim()
    .replace(/[^\w\s가-힣().:=-]/g, '')
    .slice(0, 120);
  const total = totalMatch ? parseInt(totalMatch[1], 10) || 0 : 0;
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(text)) !== null) {
    const rec = {};
    const fieldRe = /<([A-Za-z_][\w.-]*)>([\s\S]*?)<\/\1>/g;
    let f;
    while ((f = fieldRe.exec(m[1])) !== null) {
      rec[f[1]] = unescapeXml(f[2]).trim();
    }
    if (Object.keys(rec).length > 0) items.push(rec);
  }
  return { code, msg, total, items };
}

// ------------------------------------------------------------------ 업스트림 호출
async function fetchUpstreamText(url) {
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: '*/*',
        'User-Agent': 'yeosu-med-now/1.0 (+https://github.com/yeosu-med/yeosu-med.github.io)',
      },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    const name = err && err.name ? String(err.name) : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new UpstreamError('upstream_timeout', '공공데이터 API 응답 시간이 초과되었습니다.', 504);
    }
    throw new UpstreamError('upstream_unreachable', '공공데이터 API에 연결하지 못했습니다.', 502);
  }
  if (!res.ok) {
    // 본문·URL에는 serviceKey가 들어 있으므로 오류 메시지에 담지 않는다.
    throw new UpstreamError('upstream_http_error', `공공데이터 API HTTP ${res.status}`, 502);
  }
  return res.text();
}

function codeForResultCode(code) {
  if (code === '22') return 'quota_exceeded'; // 일일 호출 한도 초과
  if (code === '20' || code === '30' || code === '31' || code === '32') return 'upstream_auth_error';
  return 'upstream_api_error';
}

async function callErLive(sido, key) {
  const qs = new URLSearchParams({
    STAGE1: sido,
    STAGE2: CITY,
    pageNo: '1',
    numOfRows: '100',
  });
  const url = `${URL_ER_LIVE}?${qs.toString()}&serviceKey=${encodeURIComponent(key)}`;
  const text = await fetchUpstreamText(url);
  const parsed = parseXmlItems(text);
  if (parsed.code !== '00' && parsed.code !== '0') {
    const code = codeForResultCode(parsed.code);
    const status = code === 'quota_exceeded' ? 503 : 502;
    throw new UpstreamError(code, `공공데이터 API 응답 오류 (resultCode=${parsed.code})`, status);
  }
  return { sido, total: parsed.total, items: parsed.items };
}

async function callErList(sido, key) {
  const qs = new URLSearchParams({
    Q0: sido,
    Q1: CITY,
    pageNo: '1',
    numOfRows: '100',
  });
  const url = `${URL_ER_LIST}?${qs.toString()}&serviceKey=${encodeURIComponent(key)}`;
  const text = await fetchUpstreamText(url);
  const parsed = parseXmlItems(text);
  if (parsed.code !== '00' && parsed.code !== '0') {
    throw new UpstreamError(codeForResultCode(parsed.code), `응급의료기관 목록 조회 오류 (resultCode=${parsed.code})`, 502);
  }
  return parsed.items
    .map((it) => ({ id: String(it.hpid || '').trim(), name: String(it.dutyName || '').trim() }))
    .filter((x) => x.id && x.name);
}

/** 응급의료기관 목록(미신고 기관 판정용) — 6시간 캐시. 실패해도 실시간 조회는 계속한다. */
async function getErFacilities(key, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(LIST_CACHE_KEY);
  try {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const arr = await hit.json();
      if (Array.isArray(arr)) return arr;
    }
  } catch (_) {
    // 캐시 조회 실패는 무시하고 업스트림으로 진행
  }

  const settled = await Promise.allSettled(SIDO_NAMES.map((sido) => callErList(sido, key)));
  const map = new Map();
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue;
    for (const f of r.value) if (!map.has(f.id)) map.set(f.id, f);
  }
  const list = [...map.values()];
  if (list.length > 0 && ctx && typeof ctx.waitUntil === 'function') {
    const stored = new Response(JSON.stringify(list), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${LIST_CACHE_TTL}, s-maxage=${LIST_CACHE_TTL}`,
      },
    });
    ctx.waitUntil(cache.put(cacheKey, stored).catch(() => {}));
  }
  return list;
}

// ------------------------------------------------------------------ 응급실 실시간 JSON 조립
function buildHospital(it) {
  const repRaw = String(it.hvidate || '').trim();
  const telRaw = String(it.dutyTel3 || it.dutyTel1 || '').trim();
  const raw = {};
  for (const [k, v] of Object.entries(it)) if (k.startsWith('hv')) raw[k] = v;
  return {
    id: String(it.hpid || '').trim(),
    name: String(it.dutyName || '').trim(),
    tel: formatTel(telRaw),
    tel_digits: telDigits(telRaw),
    reported_raw: repRaw,
    reported_at: fromHvidate(repRaw),
    beds: {
      er: toInt(it.hvec),
      inpatient: toInt(it.hvgc),
      or: toInt(it.hvoc),
      icu: toInt(it.hvicc),
    },
    equipment: {
      ct: flag(it.hvctayn),
      mri: flag(it.hvmriayn),
      angio: flag(it.hvangioayn),
      ventilator: flag(it.hvventiayn),
      ambulance: flag(it.hvamyn),
    },
    raw,
  };
}

async function buildLivePayload(env, ctx) {
  const key = String((env && env.DATA_GO_KR_KEY) || '').trim();
  if (!key) {
    throw new UpstreamError('not_configured', '실시간 조회 설정이 완료되지 않았습니다.', 503);
  }

  const listPromise = getErFacilities(key, ctx).catch(() => []);
  const settled = await Promise.allSettled(SIDO_NAMES.map((sido) => callErLive(sido, key)));

  const records = new Map();
  const queries = [];
  let firstError = null;
  settled.forEach((r, i) => {
    const sido = SIDO_NAMES[i];
    if (r.status === 'fulfilled') {
      const v = r.value;
      queries.push({ param: `STAGE1=${sido}`, total_count: v.total, fetched: v.items.length, ok: true });
      for (const it of v.items) {
        const hp = String(it.hpid || '').trim();
        if (hp) records.set(hp, it);
      }
    } else {
      const e = r.reason;
      if (!firstError) firstError = e;
      queries.push({
        param: `STAGE1=${sido}`,
        total_count: 0,
        fetched: 0,
        ok: false,
        error: e && e.code ? e.code : 'upstream_error',
      });
    }
  });

  if (records.size === 0) {
    if (firstError instanceof UpstreamError) throw firstError;
    throw new UpstreamError('empty_upstream', '응급실 실시간 데이터가 비어 있습니다.', 502);
  }

  const hospitals = [...records.values()]
    .map(buildHospital)
    .filter((h) => h.id && h.name)
    .sort((a, b) => {
      const ae = a.beds.er;
      const be = b.beds.er;
      if (ae === null && be === null) return a.name.localeCompare(b.name, 'ko');
      if (ae === null) return 1;
      if (be === null) return -1;
      if (be !== ae) return be - ae;
      return a.name.localeCompare(b.name, 'ko');
    });

  const facilities = await listPromise;
  const missing = facilities
    .filter((f) => f.id && !records.has(f.id))
    .map((f) => ({ id: f.id, name: f.name, reason: '실시간 병상 정보 미신고' }));

  const now = new Date();
  const epoch = Math.floor(now.getTime() / 1000);
  return {
    schema: 1,
    updated_at: isoKst(now),
    updated_epoch: epoch,
    provider: 'cloudflare-worker-live',
    cacheMaxAgeSec: LIVE_CACHE_TTL,
    source: {
      name: '국립중앙의료원_전국 응급의료기관 정보 조회 서비스(응급실 실시간 가용병상)',
      endpoint: URL_ER_LIVE,
      queries,
    },
    counts: { hospitals: hospitals.length, missing: missing.length },
    hospitals,
    missing,
    notice: NOTICE,
    liveMeta: {
      fetchedAt: isoKst(now),
      cachedAtEpoch: epoch,
      cacheStatus: 'MISS',
      cacheAgeSec: 0,
      stale: false,
      upstreamError: null,
      edgeColo: null,
      latencyMs: 0,
    },
  };
}

// ------------------------------------------------------------------ /er-live
async function handleErLive(request, env, ctx, origin) {
  const started = Date.now();
  const cache = caches.default;
  const cacheKey = new Request(LIVE_CACHE_KEY);

  let payload = null;
  let cacheStatus = 'MISS';
  let servedTtl = LIVE_CACHE_TTL;

  try {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const parsed = await hit.json();
      if (parsed && Array.isArray(parsed.hospitals) && parsed.updated_at) {
        payload = parsed;
        cacheStatus = 'HIT';
      }
    }
  } catch (_) {
    payload = null;
  }

  if (!payload) {
    try {
      payload = await buildLivePayload(env, ctx);
      cacheStatus = 'MISS';
      servedTtl = LIVE_CACHE_TTL;

      const bodyText = JSON.stringify(payload);
      const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${LIVE_CACHE_TTL}, s-maxage=${LIVE_CACHE_TTL}`,
      };
      const toCache = new Response(bodyText, { headers });
      const toBackup = new Response(bodyText, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${STALE_CACHE_TTL}, s-maxage=${STALE_CACHE_TTL}`,
        },
      });
      ctx.waitUntil(cache.put(cacheKey, toCache).catch(() => {}));
      ctx.waitUntil(cache.put(new Request(STALE_CACHE_KEY), toBackup).catch(() => {}));
    } catch (err) {
      const code = err instanceof UpstreamError ? err.code : 'upstream_error';
      const status = err instanceof UpstreamError ? err.status : 502;
      const message =
        err instanceof UpstreamError ? err.message : '공공데이터 API를 불러오지 못했습니다.';

      // 업스트림 장애 시: 마지막 정상 응답(백업 캐시)으로 서빙
      let stale = null;
      try {
        const backupHit = await cache.match(new Request(STALE_CACHE_KEY));
        if (backupHit) stale = await backupHit.json();
      } catch (_) {
        stale = null;
      }

      if (stale && Array.isArray(stale.hospitals) && stale.updated_at) {
        stale.liveMeta = {
          ...(stale.liveMeta || {}),
          cacheStatus: 'STALE',
          stale: true,
          upstreamError: code,
        };
        const staleText = JSON.stringify(stale);
        const toCache = new Response(staleText, {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': `public, max-age=${STALE_RETRY_TTL}, s-maxage=${STALE_RETRY_TTL}`,
          },
        });
        ctx.waitUntil(cache.put(cacheKey, toCache).catch(() => {}));
        return jsonResponse(
          {
            ...stale,
            liveMeta: {
              ...stale.liveMeta,
              edgeColo: (request.cf && request.cf.colo) || null,
              latencyMs: Date.now() - started,
              servedAt: isoKst(new Date()),
            },
          },
          200,
          origin,
          {
            'Cache-Control': `public, max-age=${STALE_RETRY_TTL}, s-maxage=${STALE_RETRY_TTL}`,
            'X-Cache': 'STALE',
            'X-Live-Source': 'cloudflare-worker-live',
            'X-Data-Updated-At': stale.updated_at || '',
          }
        );
      }

      return jsonResponse(
        {
          error: code,
          message,
          updated_at: null,
          liveMeta: {
            cacheStatus: 'ERROR',
            stale: false,
            upstreamError: code,
            edgeColo: (request.cf && request.cf.colo) || null,
            latencyMs: Date.now() - started,
            servedAt: isoKst(new Date()),
          },
        },
        status,
        origin,
        { 'X-Cache': 'ERROR', 'X-Live-Source': 'cloudflare-worker-live' }
      );
    }
  }

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const cachedAtEpoch =
    payload.liveMeta && typeof payload.liveMeta.cachedAtEpoch === 'number'
      ? payload.liveMeta.cachedAtEpoch
      : payload.updated_epoch || null;
  const ageSec = cachedAtEpoch ? Math.max(0, nowSec - cachedAtEpoch) : 0;
  const isStale = !!(payload.liveMeta && payload.liveMeta.stale);
  const effectiveStatus = payload.liveMeta && payload.liveMeta.cacheStatus === 'STALE' ? 'STALE' : cacheStatus;

  const body = {
    ...payload,
    liveMeta: {
      ...(payload.liveMeta || {}),
      cacheStatus: effectiveStatus,
      cacheAgeSec: ageSec,
      edgeColo: (request.cf && request.cf.colo) || null,
      latencyMs: Date.now() - started,
      servedAt: isoKst(new Date(nowMs)),
    },
  };

  return jsonResponse(body, 200, origin, {
    'Cache-Control': `public, max-age=${servedTtl}, s-maxage=${servedTtl}`,
    'X-Cache': effectiveStatus,
    'X-Cache-Age': String(ageSec),
    'X-Live-Source': 'cloudflare-worker-live',
    'X-Data-Updated-At': payload.updated_at || '',
    'X-Stale': isStale ? '1' : '0',
  });
}

// ------------------------------------------------------------------ 엔트리
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = allowedOrigin(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'method_not_allowed', message: 'GET만 지원합니다.' }, 405, origin);
    }

    if (url.pathname === '/health' || url.pathname === '/') {
      return jsonResponse(
        {
          ok: true,
          service: 'yeosu-med-live',
          endpoints: ['/er-live', '/health'],
          cacheMaxAgeSec: LIVE_CACHE_TTL,
          time: isoKst(new Date()),
        },
        200,
        origin
      );
    }

    if (url.pathname === '/er-live') {
      return handleErLive(request, env, ctx, origin);
    }

    return jsonResponse({ error: 'not_found', message: '알 수 없는 경로입니다.' }, 404, origin);
  },
};
