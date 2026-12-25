/* 여수 지금 열림 — 응급실 · 병의원 · 약국 통합 의료맵
 * 정적 JSON(data/medical.json, data/er_live.json)을 읽어
 * 한국 표준시(Asia/Seoul) 기준으로 "지금 영업 중"을 브라우저에서 직접 계산한다.
 */
(() => {
  'use strict';

  const TZ = 'Asia/Seoul';
  const PAGE_SIZE = 48;
  const REPO_URL = 'https://github.com/yeosu-med/yeosu-med.github.io';
  // 응급실 실시간 가용병상 Cloudflare Worker 프록시 (60초 엣지 캐시, on-demand).
  // 실패하면 GitHub Actions 스냅샷(data/er_live.json)으로 폴백한다.
  const LIVE_API_URL = 'https://yeosu-med-api.yeosu-med.workers.dev/er-live';
  const LIVE_REFRESH_MS = 60000;
  const LIVE_FETCH_TIMEOUT_MS = 9000;
  const CITY_CENTER = [34.751, 127.703];
  const STALE_LIVE_MIN = 45;
  const STALE_REPORT_MIN = 90;

  const DAY_FULL = { 1: '월요일', 2: '화요일', 3: '수요일', 4: '목요일', 5: '금요일', 6: '토요일', 7: '일요일', 8: '공휴일' };

  const DISTRICTS = [
    { id: '웅천동', label: '웅천동' },
    { id: '소호동', label: '소호동' },
    { id: '학동', label: '학동' },
    { id: '여서동', label: '여서동' },
    { id: '신기동', label: '신기동' },
    {
      id: '원도심',
      label: '원도심(중앙·교동·충무·관문·고소·신월·국동·봉산)',
      title: '중앙·교동·충무·관문·고소·신월·국동·봉산 (+ 광무·서교·공화동 포함)',
    },
    { id: '돌산읍', label: '돌산읍' },
    { id: '화양면', label: '화양면' },
    { id: '율촌·소라', label: '율촌·소라' },
  ];

  const CAT_LABEL = { 1: '월', 2: '화', 3: '수', 4: '목', 5: '금', 6: '토', 7: '일', 8: '공휴일' };

  const $ = (sel) => document.querySelector(sel);

  const els = {
    nowDate: $('#now-date'),
    nowTime: $('#now-time'),
    holidayTag: $('#holiday-tag'),
    erCount: $('#er-count'),
    erLiveTime: $('#er-live-time'),
    erStale: $('#er-stale'),
    erCards: $('#er-cards'),
    liveBadge: $('#live-badge'),
    liveRefresh: $('#live-refresh'),
    search: $('#search'),
    searchClear: $('#search-clear'),
    tabs: $('#tabs'),
    chips: document.querySelectorAll('.chip-toggle'),
    districtPills: $('#district-pills'),
    resultSummary: $('#result-summary'),
    sort: $('#sort'),
    geoBtn: $('#geo-btn'),
    geoNote: $('#geo-note'),
    viewButtons: document.querySelectorAll('.view-toggle button'),
    results: $('#results'),
    listPane: $('#list-pane'),
    resultList: $('#result-list'),
    stateBox: $('#state-box'),
    loadMoreWrap: $('#load-more-wrap'),
    loadMore: $('#load-more'),
    mapPane: $('#map-pane'),
    map: $('#map'),
    mapFallback: $('#map-fallback'),
    metaMedical: $('#meta-medical'),
    metaLive: $('#meta-live'),
    metaCounts: $('#meta-counts'),
    reportLink: $('#report-link'),
    shareBtn: $('#share-btn'),
    toast: $('#toast'),
  };

  const state = {
    data: null,
    live: null,
    records: [],
    byId: new Map(),
    erList: [],
    erShort: new Map(),
    liveById: new Map(),
    holidaySet: new Set(),
    holidayNames: new Map(),
    tab: 'all',
    filters: { open: false, sunday: false, holiday: false, late: false },
    district: '',
    query: '',
    queryTokens: [],
    sort: 'open',
    view: 'list',
    userLoc: null,
    visibleCount: PAGE_SIZE,
    statusMap: new Map(),
    filtered: [],
    lastSig: '',
    map: null,
    markerLayer: null,
    markersById: new Map(),
    mapReady: false,
    timer: null,
    liveSource: null, // 'live' | 'snapshot' | null
    liveMeta: null,
    liveHealthy: false,
    liveError: '',
    liveLoading: false,
    lastLiveAttempt: 0,
    liveTimer: null,
  };

  // ------------------------------------------------------------------ utils
  const esc = (value) =>
    String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const kstPartsFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const kstHmFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const kstDateLabelFmt = new Intl.DateTimeFormat('ko-KR', {
    timeZone: TZ,
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  });

  function kstNow(date = new Date()) {
    const parts = {};
    for (const p of kstPartsFmt.formatToParts(date)) parts[p.type] = p.value;
    const y = Number(parts.year);
    const mo = Number(parts.month);
    const d = Number(parts.day);
    const hh = Number(parts.hour) % 24;
    const mm = Number(parts.minute);
    const ss = Number(parts.second);
    const dateStr = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay(); // 0=일 … 6=토
    return {
      y, mo, d, hh, mm, ss, dateStr, dow,
      apiDay: dow === 0 ? 7 : dow,
      nowMin: hh * 60 + mm,
      nowSec: hh * 3600 + mm * 60 + ss,
    };
  }

  function shiftDate(dateStr, delta) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + delta));
    const dow = dt.getUTCDay();
    const ds = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
    return { dateStr: ds, dow, apiDay: dow === 0 ? 7 : dow };
  }

  function toMin(hhmm) {
    if (typeof hhmm !== 'string' || !/^\d{4}$/.test(hhmm)) return null;
    const h = Number(hhmm.slice(0, 2));
    const m = Number(hhmm.slice(2));
    if (h > 24 || m > 59 || (h === 24 && m > 0)) return null;
    return h * 60 + m;
  }

  function fmtMin(min) {
    if (min == null) return '';
    const h = Math.floor(min / 60);
    const m = min % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  function fmtRange(range) {
    return `${fmtMin(toMin(range[0]))}~${fmtMin(toMin(range[1]))}`;
  }

  function fmtIsoKst(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    const p = {};
    for (const x of kstHmFmt.formatToParts(d)) p[x.type] = x.value;
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }

  function isoKstHm(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return null;
    const p = {};
    for (const x of kstHmFmt.formatToParts(d)) p[x.type] = x.value;
    const dateStr = `${p.year}-${p.month}-${p.day}`;
    return { dateStr, hhmm: `${p.hour}:${p.minute}`, epoch: d.getTime() };
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const rad = Math.PI / 180;
    const p1 = lat1 * rad;
    const p2 = lat2 * rad;
    const dphi = (lat2 - lat1) * rad;
    const dl = (lon2 - lon1) * rad;
    const a = Math.sin(dphi / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(a));
  }

  function debounce(fn, wait) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), wait);
    };
  }

  let toastTimer = null;
  function showToast(text) {
    els.toast.textContent = text;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 3200);
  }

  // ------------------------------------------------------- opening hours logic
  function hoursForDay(rec, apiDay, isHoliday) {
    const h = rec.hours || {};
    if (isHoliday) {
      if (h['8']) return { range: h['8'], kind: 'holiday' };
      if (h['7']) return { range: h['7'], kind: 'holiday-sun' };
      return { range: null, kind: 'holiday-none' };
    }
    if (h[String(apiDay)]) return { range: h[String(apiDay)], kind: 'weekday' };
    return { range: null, kind: 'none' };
  }

  function findNextOpen(rec, now, holidaySet) {
    for (let off = 1; off <= 14; off++) {
      const d = shiftDate(now.dateStr, off);
      const h = hoursForDay(rec, d.apiDay, holidaySet.has(d.dateStr));
      if (h.range) {
        const s = toMin(h.range[0]);
        if (s != null) {
          let label;
          if (off === 1) label = '내일';
          else if (off <= 6) label = DAY_FULL[d.apiDay];
          else label = `${off}일 후`;
          return { offset: off, start: fmtMin(s), label, dateStr: d.dateStr };
        }
      }
    }
    return null;
  }

  /** 상태 계산: 응급실 24시간 / 영업 중 / 영업 전 / 영업 종료 / 오늘 휴무 */
  function computeStatus(rec, now, holidaySet) {
    if (rec.is_er) {
      return {
        key: 'er',
        open: true,
        pill: '응급실 24시간',
        pillClass: 'status-er',
        whenClass: 'is-er',
        when: '<strong>응급실 24시간 운영</strong>',
        closeLabel: null,
        today: null,
        next: null,
      };
    }

    const todayHoliday = holidaySet.has(now.dateStr);
    const today = hoursForDay(rec, now.apiDay, todayHoliday);
    const yDate = shiftDate(now.dateStr, -1);
    const yRange = hoursForDay(rec, yDate.apiDay, holidaySet.has(yDate.dateStr)).range;

    let open = false;
    let closeAt = null;
    let wrap = false;

    // 어제 밤부터 자정을 넘겨 이어지는 영업(예: 18:00~02:00)
    if (yRange) {
      const ys = toMin(yRange[0]);
      const ye = toMin(yRange[1]);
      if (ys != null && ye != null && ye <= ys && now.nowMin < ye) {
        open = true;
        closeAt = ye;
        wrap = true;
      }
    }

    let startAt = null;
    let endAt = null;
    if (today.range) {
      startAt = toMin(today.range[0]);
      endAt = toMin(today.range[1]);
      if (startAt != null && endAt != null && endAt <= startAt) endAt += 1440;
    }
    if (!open && today.range && startAt != null && endAt != null && now.nowMin >= startAt && now.nowMin < endAt) {
      open = true;
      closeAt = endAt;
      wrap = endAt > 1440;
    }

    let todayLabel = null;
    if (today.range) {
      todayLabel = fmtRange(today.range);
      if (today.kind === 'holiday') todayLabel += ' · 공휴일 시간표';
      else if (today.kind === 'holiday-sun') todayLabel += ' · 일요일 시간표 적용(휴일 시간 미등록)';
    }

    if (open) {
      let closeLabel;
      if (closeAt === 1440) closeLabel = '24:00';
      else if (closeAt > 1440) closeLabel = '새벽 ' + fmtMin(closeAt - 1440);
      else closeLabel = (wrap ? '새벽 ' : '') + fmtMin(closeAt);
      return {
        key: 'open',
        open: true,
        pill: '영업 중',
        pillClass: 'status-open',
        whenClass: 'is-open',
        when: `<strong>지금 영업 중</strong><span class="sub">· ${esc(closeLabel)}까지</span>`,
        closeLabel,
        today: todayLabel,
        next: null,
      };
    }

    if (today.range && now.nowMin < startAt) {
      return {
        key: 'soon',
        open: false,
        pill: '영업 전',
        pillClass: 'status-soon',
        whenClass: 'is-soon',
        when: `<strong>오늘 ${esc(fmtMin(startAt))}에 엽니다</strong>`,
        closeLabel: null,
        today: todayLabel,
        next: null,
      };
    }

    const next = findNextOpen(rec, now, holidaySet);
    const nextText = next ? `${next.label} ${next.start} 시작` : '';

    if (today.range) {
      return {
        key: 'closed',
        open: false,
        pill: '영업 종료',
        pillClass: 'status-closed',
        whenClass: 'is-closed',
        when: next
          ? `<strong>오늘 영업 종료</strong><span class="sub">· 다음 영업 ${esc(nextText)}</span>`
          : '<strong>오늘 영업 종료</strong>',
        closeLabel: null,
        today: todayLabel,
        next,
      };
    }
    // 공휴일이고 휴일·일요일 시간표가 모두 비어 있으면 '휴무'로 단정하지 않는다.
    if (todayHoliday) {
      return {
        key: 'holiday-unknown',
        open: false,
        pill: '공휴일 정보 없음',
        pillClass: 'status-closed',
        whenClass: 'is-off',
        when: next
          ? `<strong>공휴일 운영시간 미등록</strong><span class="sub">· 다음 영업 ${esc(nextText)}</span>`
          : '<strong>공휴일 운영시간 미등록</strong><span class="sub">· 전화 확인 필요</span>',
        closeLabel: null,
        today: null,
        next,
      };
    }
    return {
      key: 'off',
      open: false,
      pill: '오늘 휴무',
      pillClass: 'status-closed',
      whenClass: 'is-off',
      when: next
        ? `<strong>오늘 휴무</strong><span class="sub">· 다음 영업 ${esc(nextText)}</span>`
        : '<strong>오늘 휴무</strong><span class="sub">· 등록된 운영시간 없음</span>',
      closeLabel: null,
      today: null,
      next,
    };
  }

  function hasSunday(rec) {
    if (rec.hours && rec.hours['7']) return true;
    if (rec.official && /일요일/.test(rec.official.note || '')) return true;
    return false;
  }

  function hasHolidayHours(rec) {
    if (rec.hours && (rec.hours['8'] || rec.hours['7'])) return true;
    if (rec.official && /일요일/.test(rec.official.note || '')) return true;
    return false;
  }

  function lateNightInfo(rec) {
    for (const day of ['1', '2', '3', '4', '5', '6', '7', '8']) {
      const r = rec.hours && rec.hours[day];
      if (!r) continue;
      const s = toMin(r[0]);
      const e = toMin(r[1]);
      if (s == null || e == null) continue;
      const end = e <= s ? e + 1440 : e;
      if (end > 22 * 60) {
        return { late: true, until: end > 1440 ? '새벽 ' + fmtMin(end - 1440) : fmtMin(end) };
      }
    }
    const off = rec.official;
    if (off) {
      if (off.tier === '심야') return { late: true, until: (off.hours || '').split('~').pop() };
      const m = /~\s*(\d{1,2}):(\d{2})/.exec(off.hours || '');
      if (m) {
        const end = Number(m[1]) * 60 + Number(m[2]);
        if (end > 22 * 60 || end === 0) return { late: true, until: (off.hours || '').split('~').pop() };
      }
    }
    return { late: false };
  }

  function buildSearchText(rec) {
    const parts = [rec.name, rec.addr, rec.dong || '', rec.district || '', rec.category || ''];
    if (rec.kind === 'pharmacy') {
      parts.push('약국');
    } else {
      parts.push('병원 의원');
      if (rec.div === 'N') parts.push('치과 치과의원');
      if (rec.div === 'G') parts.push('한의원 한방');
      if (rec.div === 'R') parts.push('보건소 보건지소 보건진료소');
      if (rec.category === '요양병원') parts.push('요양');
      if (rec.div === 'W') parts.push('구급차');
    }
    if (rec.is_er) parts.push('응급실 응급의료기관 24시간 24시');
    if (rec.er_class) parts.push(rec.er_class);
    if (rec.pediatric) parts.push('소아과 소아청소년과 어린이 소아');
    if (rec.official) parts.push('여수시 공식 ' + (rec.official.label || '') + ' ' + (rec.official.tier || '') + ' ' + (rec.official.note || ''));
    return normalize(parts.join(' '));
  }

  function normalize(text) {
    return String(text || '').toLowerCase().replace(/\s+/g, '');
  }

  // ------------------------------------------------------------- filter/sort
  function passTab(rec) {
    switch (state.tab) {
      case 'er': return !!rec.is_er;
      case 'pharmacy': return rec.kind === 'pharmacy';
      case 'hospital': return rec.kind === 'hospital';
      case 'pediatric': return !!rec.pediatric;
      default: return true;
    }
  }

  function passes(rec) {
    if (!passTab(rec)) return false;
    if (state.district && rec.district !== state.district) return false;
    const st = state.statusMap.get(rec.id);
    if (state.filters.open && !(st && st.open)) return false;
    if (state.filters.sunday && !rec._sunday) return false;
    if (state.filters.holiday && !rec._holiday) return false;
    if (state.filters.late && !(rec._late && rec._late.late)) return false;
    if (state.queryTokens.length) {
      for (const t of state.queryTokens) {
        if (!rec._search.includes(t)) return false;
      }
    }
    return true;
  }

  function distanceOf(rec) {
    if (!state.userLoc || rec.lat == null || rec.lon == null) return null;
    return haversineKm(state.userLoc.lat, state.userLoc.lon, rec.lat, rec.lon);
  }

  function sortRecords(list) {
    const byName = (a, b) => a.name.localeCompare(b.name, 'ko');
    if (state.sort === 'name') return list.sort(byName);
    if (state.sort === 'distance' && state.userLoc) {
      return list.sort((a, b) => {
        const da = distanceOf(a);
        const db = distanceOf(b);
        if (da == null && db == null) return byName(a, b);
        if (da == null) return 1;
        if (db == null) return -1;
        if (da !== db) return da - db;
        return byName(a, b);
      });
    }
    return list.sort((a, b) => {
      const oa = state.statusMap.get(a.id)?.open ? 0 : 1;
      const ob = state.statusMap.get(b.id)?.open ? 0 : 1;
      if (oa !== ob) return oa - ob;
      return byName(a, b);
    });
  }

  function computeAllStatuses(now) {
    const map = new Map();
    for (const rec of state.records) map.set(rec.id, computeStatus(rec, now, state.holidaySet));
    state.statusMap = map;
  }

  // -------------------------------------------------------------------- HTML
  function mapLinks(rec, lat, lon, label) {
    const name = label || rec.name;
    const kmap = (lat != null && lon != null)
      ? `https://map.kakao.com/link/to/${encodeURIComponent(name)},${lat},${lon}`
      : `https://map.kakao.com/link/search/${encodeURIComponent(name + ' 여수')}`;
    const nmap = `https://map.naver.com/p/search/${encodeURIComponent(name + ' 여수')}`;
    return { kmap, nmap };
  }

  function daysTableHTML(rec, now) {
    const todayHoliday = state.holidaySet.has(now.dateStr);
    const todayHighlight = todayHoliday ? (rec.hours['8'] ? 8 : (rec.hours['7'] ? 7 : 8)) : now.apiDay;
    let rows = '';
    for (let d = 1; d <= 8; d++) {
      const r = rec.hours ? rec.hours[String(d)] : null;
      const cls = d === todayHighlight ? ' class="is-today"' : '';
      const val = r ? fmtRange(r) : '<span class="none">—</span>';
      rows += `<tr${cls}><th scope="row">${DAY_FULL[d]}</th><td>${val}</td></tr>`;
    }
    return `<table class="hours-table"><caption>${rec.is_er ? '요일별 외래 진료시간 (응급실은 24시간 운영)' : '요일별 등록 운영시간 (공공데이터)'}</caption><tbody>${rows}</tbody></table>`;
  }

  function liveSummary(rec) {
    if (!rec.is_er) return '';
    const live = state.liveById.get(rec.id);
    if (!live) {
      return '<div class="card-live"><span class="live-muted">실시간 병상 정보 미신고 · 전화로 확인하세요</span></div>';
    }
    const b = live.beds || {};
    const er = b.er;
    let erText = '—';
    if (typeof er === 'number') erText = er < 0 ? `${er} (과밀)` : String(er);
    const bits = [];
    if (b.inpatient != null) bits.push(`입원실 ${b.inpatient}`);
    if (b.or != null) bits.push(`수술실 ${b.or}`);
    if (b.icu != null) bits.push(`일반ICU ${b.icu}`);
    const rep = live.reported_at ? isoKstHm(live.reported_at) : null;
    const stale = rep ? (Date.now() - rep.epoch) / 60000 > STALE_REPORT_MIN : false;
    const repText = rep ? `<span class="live-muted${stale ? ' is-stale' : ''}">병원 신고 ${esc(rep.hhmm)}${stale ? ' (오래됨)' : ''}</span>` : '';
    return `<div class="card-live">응급실 가용병상 <b>${esc(erText)}</b>${bits.length ? `<span>· ${esc(bits.join(' · '))}</span>` : ''}${repText}</div>`;
  }

  function cardHTML(rec, now) {
    const st = state.statusMap.get(rec.id);
    const er = !!rec.is_er;
    const displayName = er && state.erShort.get(rec.id) ? state.erShort.get(rec.id) : rec.name;
    const catClass = er ? 'cat-er' : rec.kind === 'pharmacy' ? 'cat-pharm' : 'cat-hosp';
    const catLabel = er ? (rec.er_class || '응급실') : rec.kind === 'pharmacy' ? '약국' : rec.category;

    const dist = distanceOf(rec);
    const distText = dist != null ? `<span class="dist">${dist < 1 ? Math.round(dist * 1000) + 'm' : dist.toFixed(1) + 'km'}</span>` : '';
    const dongText = rec.dong ? `<span class="dong-tag">${esc(rec.dong)}</span>` : '';

    const badges = [];
    if (rec.official && rec.official.tier !== 'er24') {
      const o = rec.official;
      const note = o.note ? ` · ${o.note}` : '';
      badges.push(`<span class="badge badge-official" title="여수시청 야간운영 의약업소 안내 (${esc(o.updated || '')} 기준)">여수시 <strong>${esc(o.label || o.tier)}</strong> ${esc(o.hours || '')}${esc(note)}</span>`);
    }
    if (rec.pediatric) badges.push('<span class="badge badge-ped">소아청소년 진료</span>');

    const links = mapLinks(rec, rec.lat, rec.lon, displayName);
    const telBtn = rec.tel_digits
      ? `<a class="btn btn-tel" href="tel:${esc(rec.tel_digits)}" aria-label="${esc(rec.name)} 전화 걸기">${esc(rec.tel)}</a>`
      : '';
    const flyBtn = rec.lat != null ? `<button type="button" class="btn btn-view-map" data-fly="${esc(rec.id)}">지도에서 보기</button>` : '';

    const officialNote = rec.official && rec.official.tier !== 'er24'
      ? `<div class="detail-note official"><b>여수시청 안내</b> (${esc(rec.official.updated || '기준일 미상')} 기준): ${esc(rec.official.label || '')} · ${esc(rec.official.hours || '')}${rec.official.note ? ' · ' + esc(rec.official.note) : ''}</div>`
      : '';
    const recNote = rec.note ? `<div class="detail-note"><b>기관 안내</b> ${esc(rec.note)}</div>` : '';

    const todayLine = st.today
      ? `<p class="card-today">오늘 운영 <b>${esc(st.today)}</b></p>`
      : er
        ? '<p class="card-today">응급실은 연중 24시간 운영합니다.</p>'
        : '';

    return `<article class="card" data-id="${esc(rec.id)}">
      <div class="card-top">
        <div class="card-title">
          <span class="cat ${catClass}">${esc(catLabel)}</span>
          <h3 title="${esc(rec.name)}">${esc(displayName)}</h3>
        </div>
        <span class="status ${st.pillClass}">${esc(st.pill)}</span>
      </div>
      <p class="card-when ${st.whenClass}"><span class="dot" aria-hidden="true"></span>${st.when}</p>
      ${todayLine}
      ${liveSummary(rec)}
      <p class="card-addr">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11z"/><circle cx="12" cy="10" r="2.3"/></svg>
        <span>${esc(rec.addr)}</span>${distText}${dongText}
      </p>
      ${badges.length ? `<div class="badges">${badges.join('')}</div>` : ''}
      <div class="card-actions">
        ${telBtn}
        <a class="btn" href="${esc(links.kmap)}" target="_blank" rel="noopener">카카오맵</a>
        <a class="btn" href="${esc(links.nmap)}" target="_blank" rel="noopener">네이버지도</a>
        ${flyBtn}
      </div>
      <details class="hours-details">
        <summary>주간 시간표 · 상세 정보</summary>
        <div class="hours-body">
          ${daysTableHTML(rec, now)}
          ${officialNote}
          ${recNote}
          <p class="detail-foot">등록 시간이 없는 요일은 '—'로 표시되며 휴무·미신고일 수 있습니다. 공휴일은 공휴일 시간표가 없으면 일요일 시간표를 따릅니다.</p>
        </div>
      </details>
    </article>`;
  }

  function erCardHTML(er) {
    const live = state.liveById.get(er.id);
    const shortName = er.short_name || er.name;
    const b = (live && live.beds) || {};
    let mainClass = 'beds-unknown';
    let num = '—';
    let tag = '정보 없음';
    if (live && typeof b.er === 'number') {
      if (b.er < 0) { mainClass = 'beds-full'; num = String(b.er); tag = '과밀'; }
      else if (b.er === 0) { mainClass = 'beds-full'; num = '0'; tag = '만실'; }
      else if (b.er >= 10) { mainClass = 'beds-good'; num = String(b.er); tag = '여유'; }
      else { mainClass = 'beds-ok'; num = String(b.er); tag = '가용'; }
    } else if (live) {
      tag = '미신고';
    }

    const subBits = [];
    if (typeof b.inpatient === 'number') subBits.push(`입원실 <b>${b.inpatient}</b>`);
    if (typeof b.or === 'number') subBits.push(`수술실 <b>${b.or}</b>`);
    if (typeof b.icu === 'number') subBits.push(`일반ICU <b>${b.icu}</b>`);

    const caps = [];
    const eq = (live && live.equipment) || {};
    const capDefs = [
      ['ct', 'CT'], ['mri', 'MRI'], ['angio', '조영촬영'], ['ventilator', '인공호흡기'], ['ambulance', '구급차'],
    ];
    for (const [key, label] of capDefs) {
      if (eq[key] === true) caps.push(`<li>${label}</li>`);
      else if (eq[key] === false) caps.push(`<li class="off" title="가용하지 않음">${label}</li>`);
    }

    let updatedText = '';
    let staleCls = '';
    if (live && live.reported_at) {
      const rep = isoKstHm(live.reported_at);
      if (rep) {
        updatedText = `신고 ${rep.hhmm}`;
        if ((Date.now() - rep.epoch) / 60000 > STALE_REPORT_MIN) staleCls = ' is-stale';
      }
    }

    const links = mapLinks(er, er.lat, er.lon, shortName);
    return `<article class="er-card" role="listitem" aria-label="${esc(shortName)} 응급실 실시간 현황">
      <div class="er-card-head">
        <span class="er-class">${esc(er.class || '응급의료기관')}</span>
        <span class="er-updated${staleCls}">${esc(updatedText || (live ? '신고 시각 없음' : '실시간 미신고'))}</span>
      </div>
      <h3 class="er-name" title="${esc(er.name)}">${esc(shortName)}</h3>
      <div class="er-beds">
        <div class="er-bed-main ${mainClass}">
          <span class="num">${esc(num)}</span>
          <span class="unit">응급실 가용병상</span>
          <span class="tag">${esc(tag)}</span>
        </div>
      </div>
      <p class="er-sub-beds">${subBits.length ? subBits.join(' · ') : (live ? '세부 병상 정보 없음' : '국립중앙의료원 실시간 병상 정보 미신고')}</p>
      ${caps.length ? `<ul class="er-caps" aria-label="가용 장비">${caps.join('')}</ul>` : ''}
      <div class="er-actions">
        ${er.tel_digits ? `<a class="btn btn-tel" href="tel:${esc(er.tel_digits)}" aria-label="${esc(shortName)} 응급실 전화">전화</a>` : ''}
        <a class="btn" href="${esc(links.kmap)}" target="_blank" rel="noopener">카카오맵</a>
        <a class="btn" href="${esc(links.nmap)}" target="_blank" rel="noopener">네이버지도</a>
      </div>
    </article>`;
  }

  function popupHTML(rec) {
    const st = state.statusMap.get(rec.id);
    const er = !!rec.is_er;
    const displayName = er && state.erShort.get(rec.id) ? state.erShort.get(rec.id) : rec.name;
    const catLabel = er ? (rec.er_class || '응급실') : rec.kind === 'pharmacy' ? '약국' : rec.category;
    const statusText = er ? '응급실 24시간' : st.open ? `지금 영업 중 · ${st.closeLabel}까지` : st.pill;
    const statusCls = er ? 'er' : st.open ? 'open' : 'closed';
    let liveLine = '';
    if (er) {
      const live = state.liveById.get(rec.id);
      if (live && typeof live.beds?.er === 'number') {
        const rep = live.reported_at ? isoKstHm(live.reported_at) : null;
        liveLine = `<div class="pop-meta">응급실 가용병상 <b>${esc(live.beds.er)}</b>${rep ? ` · 신고 ${esc(rep.hhmm)}` : ''}</div>`;
      } else {
        liveLine = '<div class="pop-meta">실시간 병상 정보 미신고</div>';
      }
    }
    const links = mapLinks(rec, rec.lat, rec.lon, displayName);
    return `<div class="map-pop">
      <h4>${esc(displayName)}</h4>
      <div class="pop-cat">${esc(catLabel)} · ${esc(rec.dong || '여수시')}</div>
      <div class="pop-status ${statusCls}">${esc(statusText)}</div>
      ${liveLine}
      <div class="pop-meta">${esc(rec.addr)}</div>
      <div class="pop-actions">
        ${rec.tel_digits ? `<a class="tel" href="tel:${esc(rec.tel_digits)}">전화</a>` : ''}
        <a href="${esc(links.kmap)}" target="_blank" rel="noopener">카카오맵</a>
        <a href="${esc(links.nmap)}" target="_blank" rel="noopener">네이버지도</a>
      </div>
    </div>`;
  }

  function updateMapPopups() {
    if (!state.mapReady) return;
    state.markersById.forEach((mk, id) => {
      const rec = state.byId.get(id);
      if (rec && typeof mk.setPopupContent === 'function') mk.setPopupContent(popupHTML(rec));
    });
  }

  // ---------------------------------------------------------------- rendering
  function updateClock(now) {
    els.nowDate.textContent = kstDateLabelFmt.format(new Date());
    els.nowTime.textContent = `${String(now.hh).padStart(2, '0')}:${String(now.mm).padStart(2, '0')} KST`;
    const hname = state.holidayNames.get(now.dateStr);
    if (hname) {
      els.holidayTag.hidden = false;
      els.holidayTag.textContent = `오늘 공휴일 · ${hname}`;
    } else {
      els.holidayTag.hidden = true;
    }
  }

  function renderErBanner() {
    const list = state.erList;
    els.erCount.textContent = String(list.length);
    els.erCards.innerHTML = list.map(erCardHTML).join('');
  }

  function updateFreshness(now) {
    const live = state.live;
    if (!live) {
      setLiveBadge();
      return;
    }
    const upd = live.updated_at ? isoKstHm(live.updated_at) : null;
    els.erLiveTime.textContent = upd ? `${upd.hhmm} 기준` : '시각 정보 없음';
    const epoch = live.updated_epoch ? live.updated_epoch * 1000 : upd ? upd.epoch : null;
    const ageMin = epoch ? (Date.now() - epoch) / 60000 : null;
    const delayed = state.liveSource === 'live' && (!state.liveHealthy || (state.liveMeta && state.liveMeta.stale));
    if (delayed) {
      els.erStale.hidden = false;
      els.erStale.textContent = `실시간 조회가 일시 지연되어 ${upd ? upd.hhmm : '—'} 기준 마지막 정상 데이터를 표시하고 있습니다. 방문 전 전화로 확인하세요.`;
    } else if (ageMin != null && ageMin > STALE_LIVE_MIN) {
      els.erStale.hidden = false;
      els.erStale.textContent = `실시간 병상 정보가 ${upd ? upd.hhmm : '—'} 이후 갱신되지 않았습니다(자동 갱신 지연). 방문 전 전화로 확인하세요.`;
    } else {
      els.erStale.hidden = true;
    }
    setLiveBadge();
  }

  function setLiveBadge(kind) {
    const el = els.liveBadge;
    if (!el) return;
    const meta = state.liveMeta || {};
    const src = state.liveSource;
    el.classList.remove('is-live', 'is-snapshot', 'is-loading', 'is-delay');
    let text = '실시간 연결 확인 중…';
    let title = '';
    if (kind === 'loading' || state.liveLoading) {
      el.classList.add('is-loading');
      text = '실시간 조회 중…';
    } else if (src === 'live' && state.liveHealthy && !meta.stale) {
      el.classList.add('is-live');
      text = '실시간 연결됨 · 60초 캐시';
      const cacheLabel = meta.cacheStatus === 'HIT'
        ? `캐시 HIT (${meta.cacheAgeSec ?? 0}초 경과)`
        : '캐시 MISS (공공데이터 원본 조회)';
      title = `${cacheLabel} · 응답 ${meta.latencyMs ?? '-'}ms · 엣지 ${meta.edgeColo || '-'} · 조회 ${meta.servedAt || meta.fetchedAt || '-'}`;
    } else if (src === 'live') {
      el.classList.add('is-delay');
      text = '실시간 지연 · 마지막 정상 데이터';
      title = `업스트림 오류(${meta.upstreamError || 'unknown'}) · 마지막 정상 조회 ${meta.fetchedAt || meta.servedAt || '-'}`;
    } else if (src === 'snapshot') {
      el.classList.add('is-snapshot');
      text = '스냅샷 모드 · 20분 자동 갱신';
      title = `실시간 프록시 연결 실패${state.liveError ? ' (' + state.liveError + ')' : ''} · GitHub Actions 스냅샷 사용 중`;
    } else {
      el.classList.add('is-delay');
      text = '실시간 연결 지연';
      title = state.liveError ? `실시간 조회 실패: ${state.liveError}` : '';
    }
    el.textContent = text;
    el.title = title;
    el.dataset.state = kind === 'loading' || state.liveLoading ? 'loading' : (src || 'none');
  }

  function renderFooterMeta() {
    const d = state.data;
    els.metaMedical.textContent = 'KST ' + fmtIsoKst(d.generated_at);
    if (state.live && state.live.updated_at) {
      let liveText = 'KST ' + fmtIsoKst(state.live.updated_at);
      if (state.liveSource === 'live') liveText += (state.liveMeta && state.liveMeta.stale) ? ' · 실시간(지연)' : ' · 실시간(60초 캐시)';
      else if (state.liveSource === 'snapshot') liveText += ' · 스냅샷(20분 자동갱신)';
      els.metaLive.textContent = liveText;
    } else {
      els.metaLive.textContent = '—';
    }
    const c = d.counts || {};
    const liveN = state.live?.counts?.hospitals;
    els.metaCounts.textContent = `약국 ${c.pharmacies ?? '-'}곳 · 병·의원 ${c.hospitals ?? '-'}곳 · 응급실 ${c.er_hospitals ?? '-'}곳 (실시간 병상 ${liveN ?? '-'}곳)`;
    const body = [
      '### 운영시간 수정 제보',
      '',
      '- 기관명: ',
      '- 주소: ',
      '- 현재 표시되는 운영시간: ',
      '- 실제 운영시간: ',
      '- 확인 방법(전화/방문/공식 안내): ',
      '- 확인 날짜: ',
      '',
      '※ 개인정보나 환자 정보는 적지 마세요.',
    ].join('\n');
    els.reportLink.href = `${REPO_URL}/issues/new?title=${encodeURIComponent('[운영시간 수정 제보] ')}&body=${encodeURIComponent(body)}`;
  }

  function renderDistrictPills() {
    const counts = {};
    for (const r of state.records) {
      if (r.district) counts[r.district] = (counts[r.district] || 0) + 1;
    }
    const parts = ['<button type="button" class="pill is-active" data-district="" aria-pressed="true">전체</button>'];
    for (const d of DISTRICTS) {
      parts.push(`<button type="button" class="pill" data-district="${esc(d.id)}" aria-pressed="false"${d.title ? ` title="${esc(d.title)}"` : ''}>${esc(d.label)}<span class="pill-count">${counts[d.id] || 0}</span></button>`);
    }
    els.districtPills.innerHTML = parts.join('');
  }

  function renderTabCounts() {
    const counts = {
      all: state.records.length,
      er: state.records.filter((r) => r.is_er).length,
      pharmacy: state.records.filter((r) => r.kind === 'pharmacy').length,
      hospital: state.records.filter((r) => r.kind === 'hospital').length,
      pediatric: state.records.filter((r) => r.pediatric).length,
    };
    document.querySelectorAll('.tab-count').forEach((el) => {
      const n = counts[el.dataset.count];
      el.textContent = n == null ? '' : n.toLocaleString('ko-KR');
    });
  }

  function renderSummary(list) {
    let openCount = 0;
    for (const r of list) if (state.statusMap.get(r.id)?.open) openCount += 1;
    els.resultSummary.innerHTML = `조건에 맞는 곳 <b>${list.length.toLocaleString('ko-KR')}</b>곳 <span class="muted">·</span> <span class="open-count">지금 영업 중 ${openCount.toLocaleString('ko-KR')}곳</span>`;
  }

  function renderList(list, now) {
    if (list.length === 0) {
      els.resultList.innerHTML = '';
      els.loadMoreWrap.hidden = true;
      els.stateBox.hidden = false;
      els.stateBox.className = 'state-box';
      els.stateBox.innerHTML = `<strong>조건에 맞는 기관이 없습니다</strong><p>검색어나 필터를 조금 넓혀 보세요. (예: '지금 영업 중만' 해제, 동네 '전체')</p><button type="button" class="btn" id="reset-filters">필터 초기화</button>`;
      const reset = document.getElementById('reset-filters');
      if (reset) reset.addEventListener('click', resetFilters);
      return;
    }
    els.stateBox.hidden = true;
    const slice = list.slice(0, state.visibleCount);
    els.resultList.innerHTML = slice.map((rec) => cardHTML(rec, now)).join('');
    const remain = list.length - state.visibleCount;
    els.loadMoreWrap.hidden = remain <= 0;
    if (remain > 0) els.loadMore.textContent = `더 보기 (남은 ${remain.toLocaleString('ko-KR')}곳)`;
  }

  function showLoadingState() {
    els.stateBox.hidden = false;
    els.stateBox.className = 'state-box';
    els.stateBox.innerHTML = '<strong>의료기관 정보를 불러오는 중…</strong><p>잠시만 기다려 주세요.</p>';
  }

  function showErrorState(err) {
    els.resultList.innerHTML = '';
    els.loadMoreWrap.hidden = true;
    els.stateBox.hidden = false;
    els.stateBox.className = 'state-box is-error';
    els.stateBox.innerHTML = `<strong>의료기관 정보를 불러오지 못했습니다</strong><p>네트워크 상태를 확인한 뒤 다시 시도해 주세요. ${esc(err && err.message ? '(' + err.message + ')' : '')}</p><button type="button" class="btn" id="retry-btn">다시 시도</button>`;
    const btn = document.getElementById('retry-btn');
    if (btn) btn.addEventListener('click', load);
  }

  // --------------------------------------------------------------------- map
  function ensureMap() {
    if (state.mapReady) return true;
    if (typeof window.L === 'undefined') {
      els.mapFallback.hidden = false;
      els.map.style.display = 'none';
      return false;
    }
    try {
      state.map = window.L.map('map', {
        center: CITY_CENTER,
        zoom: 12,
        minZoom: 9,
        maxZoom: 18,
        scrollWheelZoom: false,
      });
      window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
      }).addTo(state.map);
      state.markerLayer = window.L.layerGroup().addTo(state.map);
      state.mapReady = true;
      return true;
    } catch (err) {
      els.mapFallback.hidden = false;
      els.map.style.display = 'none';
      return false;
    }
  }

  function isMapVisible() {
    return state.view === 'map' || window.matchMedia('(min-width: 1040px)').matches;
  }

  function fitMap(list) {
    if (!state.map) return;
    const pts = list.filter((r) => r.lat != null && r.lon != null);
    if (pts.length === 0) {
      state.map.setView(CITY_CENTER, 12);
      return;
    }
    if (pts.length > 150) {
      // 섬 지역까지 모두 담으면 시내가 너무 작아지므로 시내 중심으로 시작한다.
      state.map.setView(CITY_CENTER, 12);
      return;
    }
    const bounds = window.L.latLngBounds(pts.map((r) => [r.lat, r.lon]));
    state.map.fitBounds(bounds.pad(0.22), { maxZoom: 15, animate: false });
  }

  function renderMap(list, now) {
    if (!ensureMap()) return;
    state.markerLayer.clearLayers();
    state.markersById = new Map();
    for (const rec of list) {
      if (rec.lat == null || rec.lon == null) continue;
      const st = state.statusMap.get(rec.id);
      const color = rec.is_er ? '#dc2626' : !st.open ? '#94a3b8' : rec.kind === 'pharmacy' ? '#16a34a' : '#2563eb';
      const marker = window.L.circleMarker([rec.lat, rec.lon], {
        radius: rec.is_er ? 9 : 6.5,
        fillColor: color,
        color: '#ffffff',
        weight: 1.6,
        opacity: 1,
        fillOpacity: 0.95,
      });
      marker.bindPopup(popupHTML(rec), { maxWidth: 270, autoPan: true });
      marker.addTo(state.markerLayer);
      state.markersById.set(rec.id, marker);
    }
    if (isMapVisible()) {
      state.map.invalidateSize();
      fitMap(list);
    }
  }

  function setView(view) {
    state.view = view;
    els.results.dataset.view = view;
    els.viewButtons.forEach((btn) => {
      const active = btn.dataset.view === view;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    if (view === 'map') {
      if (ensureMap()) {
        requestAnimationFrame(() => {
          state.map.invalidateSize();
          fitMap(state.filtered);
        });
      }
    }
  }

  function flyTo(id) {
    const rec = state.byId.get(id);
    if (!rec || rec.lat == null || rec.lon == null) return;
    setView('map');
    if (!ensureMap()) return;
    requestAnimationFrame(() => {
      state.map.invalidateSize();
      state.map.setView([rec.lat, rec.lon], 16, { animate: true });
      const mk = state.markersById.get(id);
      if (mk) mk.openPopup();
      els.mapPane.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  // ---------------------------------------------------------- render pipeline
  function buildSignature(list) {
    const statusBits = list.map((r) => `${r.id}:${state.statusMap.get(r.id)?.key || ''}`).join(',');
    return [state.tab, state.district, JSON.stringify(state.filters), state.query, state.sort, state.userLoc ? 'g1' : 'g0', statusBits].join('|');
  }

  function fullRender() {
    if (!state.data) return;
    const now = kstNow();
    updateClock(now);
    computeAllStatuses(now);
    const filtered = state.records.filter(passes);
    const sorted = sortRecords(filtered);
    state.filtered = sorted;
    state.lastSig = buildSignature(sorted);
    renderSummary(sorted);
    renderList(sorted, now);
    renderMap(sorted, now);
    updateFreshness(now);
  }

  function tick() {
    if (!state.data) return;
    const now = kstNow();
    updateClock(now);
    computeAllStatuses(now);
    const filtered = state.records.filter(passes);
    const sorted = sortRecords(filtered);
    const sig = buildSignature(sorted);
    if (sig !== state.lastSig) {
      state.filtered = sorted;
      state.lastSig = sig;
      renderSummary(sorted);
      renderList(sorted, now);
      renderMap(sorted, now);
      renderErBanner();
    }
    updateFreshness(now);
  }

  // ------------------------------------------------------------------ filters
  function setTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.tab').forEach((btn) => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    state.visibleCount = PAGE_SIZE;
    fullRender();
  }

  function resetFilters() {
    state.tab = 'all';
    state.district = '';
    state.query = '';
    state.queryTokens = [];
    state.filters = { open: false, sunday: false, holiday: false, late: false };
    els.search.value = '';
    els.searchClear.hidden = true;
    els.chips.forEach((c) => c.setAttribute('aria-pressed', 'false'));
    document.querySelectorAll('.tab').forEach((btn) => {
      const active = btn.dataset.tab === 'all';
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    els.districtPills.querySelectorAll('.pill').forEach((p) => {
      const active = p.dataset.district === '';
      p.classList.toggle('is-active', active);
      p.setAttribute('aria-pressed', String(active));
    });
    if (state.sort !== 'distance') {
      state.sort = 'open';
      els.sort.value = 'open';
    }
    state.visibleCount = PAGE_SIZE;
    fullRender();
  }

  function showGeoNote(text, isError) {
    els.geoNote.hidden = false;
    els.geoNote.textContent = text;
    els.geoNote.classList.toggle('is-error', !!isError);
  }

  function toggleGeo() {
    if (state.userLoc) {
      state.userLoc = null;
      els.geoBtn.setAttribute('aria-pressed', 'false');
      els.geoNote.hidden = true;
      const distOpt = els.sort.querySelector('option[value="distance"]');
      if (distOpt) distOpt.disabled = true;
      if (state.sort === 'distance') {
        state.sort = 'open';
        els.sort.value = 'open';
      }
      fullRender();
      showToast('내 위치 기준 정렬을 해제했습니다.');
      return;
    }
    if (!('geolocation' in navigator)) {
      showGeoNote('이 브라우저에서는 위치 기능을 사용할 수 없습니다.', true);
      return;
    }
    els.geoBtn.disabled = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        els.geoBtn.disabled = false;
        state.userLoc = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        els.geoBtn.setAttribute('aria-pressed', 'true');
        const distOpt = els.sort.querySelector('option[value="distance"]');
        if (distOpt) distOpt.disabled = false;
        state.sort = 'distance';
        els.sort.value = 'distance';
        showGeoNote('내 위치에서 가까운 순으로 정렬했습니다. 위치 정보는 이 기기에서만 계산되며 서버로 전송·저장되지 않습니다.', false);
        state.visibleCount = PAGE_SIZE;
        fullRender();
      },
      (err) => {
        els.geoBtn.disabled = false;
        const msg = err && err.code === 1
          ? '위치 권한이 거부되었습니다. 브라우저 설정에서 이 사이트의 위치 권한을 허용해 주세요.'
          : '현재 위치를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.';
        showGeoNote(msg, true);
      },
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 }
    );
  }

  // ------------------------------------------------------------------- 공유
  const SHARE_URL = 'https://yeosu-med.github.io/';
  const SHARE_TITLE = '여수 지금 열림 — 응급실 · 병의원 · 약국 통합 의료맵';
  const SHARE_TEXT = '여수 응급실 실시간 병상과 지금 문 연 약국·병원을 한 화면에서 확인하세요.';
  const SHARE_COPIED_MSG = '링크를 복사했어요! 단톡방·카페에 붙여 넣어 보세요.';

  function legacyCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  async function sharePage() {
    // 모바일: Web Share API(카카오톡·문자 등 시스템 공유 시트), 미지원·실패 시 클립보드 복사
    if (navigator.share) {
      try {
        await navigator.share({ title: SHARE_TITLE, text: SHARE_TEXT, url: SHARE_URL });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return; // 사용자가 공유를 취소함
      }
    }
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(SHARE_URL);
        showToast(SHARE_COPIED_MSG);
        return;
      } catch (err) { /* 레거시 복사로 폴백 */ }
    }
    if (legacyCopy(SHARE_URL)) showToast(SHARE_COPIED_MSG);
    else showToast('주소창의 링크를 복사해 단톡방·카페에 공유해 주세요.');
  }

  // ------------------------------------------- 하단 수익화 슬롯 (조건부 표시)
  // data/affiliate.json의 items에 검증된 쿠팡 파트너스(link.coupang.com) 링크가
  // 하나 이상 들어올 때만 섹션을 노출한다. 비어 있으면 DOM은 hidden 상태로 남는다.
  const AFFILIATE_LINK_PREFIX = 'https://link.coupang.com/';
  const AFFILIATE_DISCLOSURE = '이 페이지의 추천 링크는 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.';

  function isAffiliateItem(item) {
    return !!item
      && typeof item.name === 'string' && item.name.trim().length > 0
      && typeof item.link === 'string' && item.link.startsWith(AFFILIATE_LINK_PREFIX);
  }

  async function loadAffiliate() {
    const section = document.getElementById('affiliate');
    const list = document.getElementById('affiliate-list');
    const disclosure = document.getElementById('affiliate-disclosure');
    const heading = document.getElementById('affiliate-heading');
    if (!section || !list) return;
    let cfg = null;
    try {
      const res = await fetch(`data/affiliate.json?v=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) return;
      cfg = await res.json();
    } catch (err) { return; }
    if (!cfg || cfg.enabled !== true) return;
    const items = (Array.isArray(cfg.items) ? cfg.items : []).filter(isAffiliateItem);
    if (!items.length) return;
    if (heading && typeof cfg.heading === 'string' && cfg.heading.trim()) heading.textContent = cfg.heading.trim();
    list.innerHTML = items.map((it) => {
      const note = typeof it.note === 'string' && it.note.trim()
        ? `<span class="affiliate-note">${esc(it.note.trim())}</span>` : '';
      const price = typeof it.price === 'string' && it.price.trim()
        ? `<span class="affiliate-price">${esc(it.price.trim())}</span>` : '';
      return '<li class="affiliate-item">'
        + `<span class="affiliate-name">${esc(it.name.trim())}</span>`
        + note + price
        + `<a class="btn btn-affiliate" href="${esc(it.link)}" target="_blank" rel="noopener noreferrer sponsored">쿠팡에서 보기 ↗</a>`
        + '</li>';
    }).join('');
    disclosure.textContent = typeof cfg.disclosure === 'string' && cfg.disclosure.trim()
      ? cfg.disclosure.trim() : AFFILIATE_DISCLOSURE;
    section.hidden = false;
  }

  // ------------------------------------------------------------------- events
  function bindEvents() {
    if (els.shareBtn) els.shareBtn.addEventListener('click', sharePage);
    if (els.liveRefresh) {
      els.liveRefresh.addEventListener('click', () => refreshLive({ manual: true }));
    }
    const onSearch = debounce(() => {
      state.query = els.search.value.trim();
      state.queryTokens = state.query ? state.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
      els.searchClear.hidden = state.query.length === 0;
      state.visibleCount = PAGE_SIZE;
      fullRender();
    }, 120);
    els.search.addEventListener('input', onSearch);
    els.search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        els.search.blur();
      }
    });
    els.searchClear.addEventListener('click', () => {
      els.search.value = '';
      state.query = '';
      state.queryTokens = [];
      els.searchClear.hidden = true;
      state.visibleCount = PAGE_SIZE;
      fullRender();
      els.search.focus();
    });

    els.tabs.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tab]');
      if (btn) setTab(btn.dataset.tab);
    });

    els.chips.forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.dataset.filter;
        state.filters[name] = !state.filters[name];
        btn.setAttribute('aria-pressed', String(state.filters[name]));
        state.visibleCount = PAGE_SIZE;
        fullRender();
      });
    });

    els.districtPills.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-district]');
      if (!btn) return;
      state.district = btn.dataset.district;
      els.districtPills.querySelectorAll('.pill').forEach((p) => {
        const active = p.dataset.district === state.district;
        p.classList.toggle('is-active', active);
        p.setAttribute('aria-pressed', String(active));
      });
      state.visibleCount = PAGE_SIZE;
      fullRender();
    });

    els.sort.addEventListener('change', () => {
      state.sort = els.sort.value;
      state.visibleCount = PAGE_SIZE;
      fullRender();
    });

    els.geoBtn.addEventListener('click', toggleGeo);

    els.viewButtons.forEach((btn) => {
      btn.addEventListener('click', () => setView(btn.dataset.view));
    });

    els.loadMore.addEventListener('click', () => {
      state.visibleCount += PAGE_SIZE;
      renderList(state.filtered, kstNow());
    });

    els.resultList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-fly]');
      if (btn) flyTo(btn.dataset.fly);
    });
  }

  // --------------------------------------------------------------- bootstrap
  function prepareData(medical, live) {
    state.data = medical;
    state.live = live;
    state.holidaySet = new Set((medical.holidays || []).map((h) => h.date));
    state.holidayNames = new Map((medical.holidays || []).map((h) => [h.date, h.name]));
    state.erList = medical.er_hospitals || [];
    state.erShort = new Map(state.erList.map((e) => [e.id, e.short_name || e.name]));
    state.liveById = new Map(((live && live.hospitals) || []).map((h) => [h.id, h]));

    const records = [];
    for (const p of medical.pharmacies || []) records.push(p);
    for (const h of medical.hospitals || []) records.push(h);
    const ids = new Set(records.map((r) => r.id));
    for (const er of state.erList) {
      if (ids.has(er.id)) continue;
      records.push({
        id: er.id, kind: 'hospital', name: er.name, category: '응급의료기관', div: '',
        er_class: er.class, is_er: true, pediatric: false, addr: er.addr, tel: er.tel,
        tel_digits: er.tel_digits, lat: er.lat, lon: er.lon, hours: {}, official: er.official || null,
        note: er.note || '', dong: er.dong || null, district: er.district || null,
      });
    }
    for (const rec of records) {
      rec._sunday = hasSunday(rec);
      rec._holiday = hasHolidayHours(rec);
      rec._late = lateNightInfo(rec);
      rec._search = buildSearchText(rec);
    }
    state.records = records;
    state.byId = new Map(records.map((r) => [r.id, r]));
  }

  // ------------------------------------------------------ 실시간 병상 (on-demand)
  async function fetchLiveFromWorker() {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), LIVE_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(`${LIVE_API_URL}?_=${Date.now()}`, {
        cache: 'no-store',
        signal: ctrl.signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`live API HTTP ${res.status}`);
      const data = await res.json();
      if (!data || !Array.isArray(data.hospitals) || !data.updated_at) throw new Error('live API 응답 형식 오류');
      return data;
    } finally {
      clearTimeout(to);
    }
  }

  async function fetchLiveSnapshot() {
    const res = await fetch(`data/er_live.json?v=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`er_live.json HTTP ${res.status}`);
    return res.json();
  }

  /** 실시간 Worker → 실패하면 GitHub Actions 스냅샷(data/er_live.json) 순으로 시도 */
  async function fetchLiveData() {
    try {
      const live = await fetchLiveFromWorker();
      return { live, source: 'live', meta: live.liveMeta || {}, error: '' };
    } catch (err) {
      const error = err && err.name === 'AbortError' ? 'timeout' : String((err && err.message) || err);
      try {
        const live = await fetchLiveSnapshot();
        return { live, source: 'snapshot', meta: {}, error };
      } catch (err2) {
        return { live: null, source: null, meta: {}, error };
      }
    }
  }

  function applyLiveResult(result) {
    if (result.live && result.source === 'live') {
      state.live = result.live;
      state.liveSource = 'live';
      state.liveMeta = result.meta || {};
      state.liveError = '';
      state.liveById = new Map((result.live.hospitals || []).map((h) => [h.id, h]));
      return true;
    }
    if (result.live && result.source === 'snapshot') {
      const cur = state.live && state.live.updated_epoch ? state.live.updated_epoch : 0;
      const snap = result.live.updated_epoch || 0;
      // 이미 실시간 데이터를 받은 상태면 더 오래된 스냅샷으로 되돌리지 않는다.
      if (state.liveSource !== 'live' || snap > cur) {
        state.live = result.live;
        state.liveSource = 'snapshot';
        state.liveMeta = {};
        state.liveError = result.error || '';
        state.liveById = new Map((result.live.hospitals || []).map((h) => [h.id, h]));
        return true;
      }
    }
    state.liveError = result.error || state.liveError || '';
    return false;
  }

  async function refreshLive(opts = {}) {
    if (state.liveLoading) return;
    state.liveLoading = true;
    setLiveBadge('loading');
    if (els.liveRefresh) {
      els.liveRefresh.disabled = true;
      els.liveRefresh.classList.add('is-busy');
    }
    try {
      const result = await fetchLiveData();
      state.liveHealthy = result.source === 'live';
      const changed = applyLiveResult(result);
      state.lastLiveAttempt = Date.now();
      if (changed || result.source !== 'live') {
        renderErBanner();
        renderFooterMeta();
        updateMapPopups();
      }
      updateFreshness(kstNow());
      if (opts.manual) {
        if (result.source === 'live') showToast('응급실 실시간 병상을 새로 불러왔습니다.');
        else if (result.source === 'snapshot') showToast('실시간 프록시 연결이 지연되어 스냅샷을 표시합니다.');
        else showToast('실시간 병상을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
      }
    } finally {
      state.liveLoading = false;
      if (els.liveRefresh) {
        els.liveRefresh.disabled = false;
        els.liveRefresh.classList.remove('is-busy');
      }
      setLiveBadge();
    }
  }

  function startLiveTimer() {
    if (state.liveTimer) return;
    // 탭이 보일 때만 60초마다 자동 갱신 (숨긴 탭에서는 요청하지 않는다)
    state.liveTimer = setInterval(() => {
      if (document.visibilityState === 'visible') refreshLive();
    }, LIVE_REFRESH_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - state.lastLiveAttempt >= LIVE_REFRESH_MS) {
        refreshLive();
      }
    });
  }

  async function load() {
    showLoadingState();
    try {
      const bust = Date.now();
      const [mRes, liveResult] = await Promise.all([
        fetch(`data/medical.json?v=${bust}`, { cache: 'no-store' }),
        fetchLiveData(),
      ]);
      if (!mRes.ok) throw new Error(`medical.json HTTP ${mRes.status}`);
      const medical = await mRes.json();
      prepareData(medical, liveResult.live);
      state.liveHealthy = liveResult.source === 'live';
      applyLiveResult(liveResult);
      state.lastLiveAttempt = Date.now();
      els.stateBox.hidden = true;
      renderErBanner();
      renderFooterMeta();
      renderDistrictPills();
      renderTabCounts();
      updateFreshness(kstNow());
      fullRender();
      if (!state.timer) state.timer = setInterval(tick, 30000);
      startLiveTimer();
    } catch (err) {
      showErrorState(err);
    }
  }

  function init() {
    bindEvents();
    els.nowDate.textContent = kstDateLabelFmt.format(new Date());
    load();
    loadAffiliate();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
