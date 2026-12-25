#!/usr/bin/env python3
"""여수 지금 열림 — 공공데이터 수집 스크립트.

국립중앙의료원(약국·병의원·응급의료기관·응급실 실시간 병상)과 한국천문연구원(특일 정보)
공공데이터 API를 호출해 GitHub Pages용 정적 JSON(data/medical.json, data/er_live.json)을
만든다. 표준 라이브러리만 사용한다.

환경변수
  DATA_GO_KR_KEY : 공공데이터포털 일반 인증키(Decoding). 절대 출력·기록하지 않는다.

사용법
  python3 scripts/fetch_medical.py --mode auto  --out data
  python3 scripts/fetch_medical.py --mode full  --out data
  python3 scripts/fetch_medical.py --mode er    --out data
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path

try:  # GitHub Actions(ubuntu-latest)에는 tzdata가 있다. 없으면 고정 +09:00 사용.
    from zoneinfo import ZoneInfo

    KST = ZoneInfo("Asia/Seoul")
except Exception:  # pragma: no cover
    KST = timezone(timedelta(hours=9))

# 2026-07 행정통합으로 시도 명칭이 '전남광주통합특별시'로 바뀌는 과도기다.
# 두 명칭을 모두 조회해 hpid 기준으로 합치면 누락이 없다.
SIDO_NAMES = ["전남광주통합특별시", "전라남도"]
CITY = "여수시"

BASE = "https://apis.data.go.kr/B552657"
URL_PHARMACY = f"{BASE}/ErmctInsttInfoInqireService/getParmacyListInfoInqire"
URL_HOSPITAL = f"{BASE}/HsptlAsembySearchService/getHsptlMdcncListInfoInqire"
URL_ER_LIVE = f"{BASE}/ErmctInfoInqireService/getEmrrmRltmUsefulSckbdInfoInqire"
URL_ER_LIST = f"{BASE}/ErmctInfoInqireService/getEgytListInfoInqire"
URL_HOLIDAY = "https://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo"
URL_OFFICIAL_NIGHT = "https://yeosu.go.kr/health/info/medical/night_operation"

PAGE_ROWS = 1000
MAX_PAGES = 10

# 동네 필터(지도 UI의 알약 버튼)와 법정동 매핑
DISTRICT_MAP = {
    "웅천동": {"웅천동"},
    "소호동": {"소호동"},
    "학동": {"학동"},
    "여서동": {"여서동"},
    "신기동": {"신기동"},
    "원도심": {
        "중앙동", "교동", "충무동", "관문동", "고소동", "신월동", "국동", "봉산동",
        "광무동", "서교동", "공화동",
    },
    "돌산읍": {"돌산읍"},
    "화양면": {"화양면"},
    "율촌·소라": {"율촌면", "소라면"},
}
DONG_TO_DISTRICT = {d: name for name, ds in DISTRICT_MAP.items() for d in ds}

# 괄호 없이 주소에 등장해도 동으로 인식할 여수 읍·면·동 목록(법정동 + 데이터에서 관측된 동)
KNOWN_DONGS = {
    "돌산읍", "남면", "화양면", "화정면", "삼산면", "율촌면", "소라면",
    "한려동", "중앙동", "충무동", "광림동", "서강동", "대교동", "국동", "월호동",
    "여서동", "문수동", "미평동", "둔덕동", "만덕동", "쌍봉동", "여천동", "시전동",
    "신기동", "웅천동", "소호동", "학동", "교동", "관문동", "고소동", "신월동",
    "봉산동", "공화동", "광무동", "서교동", "덕충동", "안산동", "봉계동", "화장동",
    "화치동", "월내동", "월하동", "평여동", "오림동", "경호동", "묘도동", "상암동",
    "화산동", "연등동", "종화동", "수정동", "선원동", "전도동", "중앙동",
}
EUP_MYEON = ["돌산읍", "화양면", "율촌면", "소라면", "화정면", "삼산면", "남면"]

PEDIATRIC_RE = re.compile(r"소아청소년과|소아과|소아 진료|소아야간")


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #
def _scrub(text: str, key: str) -> str:
    if key:
        text = text.replace(key, "[REDACTED]")
        text = text.replace(urllib.parse.quote(key, safe=""), "[REDACTED]")
    return text


def http_get(url: str, params: dict, key: str, retries: int = 6, timeout: int = 20) -> bytes:
    """공공데이터 API 호출. 게이트웨이가 간헐적으로 오래 멈추므로 짧은 타임아웃으로 여러 번 재시도한다."""
    query = urllib.parse.urlencode(params)
    full = f"{url}?{query}&serviceKey=" + urllib.parse.quote(key, safe="")
    headers = {
        "User-Agent": "yeosu-med-now/1.0 (+https://github.com/tjsgur0916-droid/yeosu-med-now)",
        "Accept": "*/*",
    }
    last_err = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(full, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            last_err = RuntimeError(f"HTTP {exc.code} from {url}")
            if exc.code in (400, 401, 403, 404):
                break
        except Exception as exc:  # URLError, timeout, reset ...
            last_err = RuntimeError(_scrub(f"{type(exc).__name__}: {exc}", key))
        if attempt < retries - 1:
            print(f"  retry {attempt + 1}/{retries - 1} ({url.split('/')[-1]}): {last_err}", file=sys.stderr)
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"request failed ({url.split('/')[-1]}): {last_err}")


def parse_xml_items(body: bytes) -> tuple[int, list[dict]]:
    """Ermct/Hsptl 계열 API의 XML 응답을 (totalCount, item 목록)으로 변환."""
    import xml.etree.ElementTree as ET

    try:
        root = ET.fromstring(body)
    except ET.ParseError as exc:
        raise RuntimeError(f"invalid XML response: {exc}") from None
    code = ((root.findtext("./header/resultCode") or root.findtext(".//resultCode") or "")).strip()
    msg = ((root.findtext("./header/resultMsg") or root.findtext(".//resultMsg") or "")).strip()
    if code not in ("00", "0"):
        raise RuntimeError(f"API resultCode={code} resultMsg={msg}")
    total_text = (root.findtext("./body/totalCount") or root.findtext(".//totalCount") or "0").strip()
    try:
        total = int(total_text)
    except ValueError:
        total = 0
    items = []
    for node in root.iter("item"):
        rec = {}
        for child in node:
            rec[child.tag] = (child.text or "").strip()
        items.append(rec)
    return total, items


def fetch_paginated(url: str, params: dict, key: str) -> tuple[list[dict], int]:
    out: list[dict] = []
    total = 0
    for page in range(1, MAX_PAGES + 1):
        body = http_get(url, {"pageNo": page, "numOfRows": PAGE_ROWS, **params}, key)
        page_total, items = parse_xml_items(body)
        total = max(total, page_total)
        if not items:
            break
        out.extend(items)
        if len(items) < PAGE_ROWS or len(out) >= total:
            break
    return out, total


def _nonempty_score(rec: dict) -> int:
    return sum(1 for v in rec.values() if str(v).strip())


def fetch_merged(url: str, p_sido: str, p_city: str, key: str) -> tuple[list[dict], list[dict]]:
    """두 시도 명칭으로 각각 조회해 hpid로 중복 제거한다."""
    merged: dict[str, dict] = {}
    queries = []
    for sido in SIDO_NAMES:
        items, total = fetch_paginated(url, {p_sido: sido, p_city: CITY}, key)
        queries.append({"param": f"{p_sido}={sido}", "total_count": total, "fetched": len(items)})
        for it in items:
            hp = (it.get("hpid") or "").strip()
            if not hp:
                hp = "nohpid:" + (it.get("dutyName", "") + "|" + it.get("dutyAddr", ""))
            prev = merged.get(hp)
            if prev is None or _nonempty_score(it) > _nonempty_score(prev):
                merged[hp] = it
    return list(merged.values()), queries


# --------------------------------------------------------------------------- #
# 날짜/시간 유틸
# --------------------------------------------------------------------------- #
def parse_hm(value: str) -> str | None:
    if not value:
        return None
    value = value.strip()
    if not re.fullmatch(r"\d{3,4}", value):
        return None
    value = value.zfill(4)
    hour, minute = int(value[:2]), int(value[2:])
    if minute > 59 or hour > 24 or (hour == 24 and minute != 0):
        return None
    return value


def build_hours(rec: dict) -> dict:
    """dutyTime1..8 (1=월 … 7=일, 8=공휴일) → {"1": ["0900","2100"], ...}"""
    hours: dict[str, list[str]] = {}
    for day in range(1, 9):
        start = parse_hm(rec.get(f"dutyTime{day}s", ""))
        end = parse_hm(rec.get(f"dutyTime{day}c", ""))
        if start and end:
            if start == end:
                # 시작=종료는 24시간 운영으로 신고된 경우로 본다.
                hours[str(day)] = ["0000", "2400"]
            else:
                hours[str(day)] = [start, end]
    return hours


def iso_kst(dt: datetime) -> str:
    return dt.astimezone(KST).replace(microsecond=0).isoformat()


def from_hvidate(raw: str) -> str | None:
    raw = (raw or "").strip()
    if not re.fullmatch(r"\d{14}", raw):
        return None
    try:
        dt = datetime.strptime(raw, "%Y%m%d%H%M%S").replace(tzinfo=KST)
    except ValueError:
        return None
    return dt.isoformat()


# --------------------------------------------------------------------------- #
# 전화번호
# --------------------------------------------------------------------------- #
def tel_digits(value: str) -> str:
    return re.sub(r"\D", "", value or "")


def format_tel(value: str) -> str:
    digits = tel_digits(value)
    if len(digits) == 10 and digits.startswith("06"):
        return f"{digits[:3]}-{digits[3:6]}-{digits[6:]}"
    if len(digits) == 11 and digits.startswith("0"):
        return f"{digits[:3]}-{digits[3:7]}-{digits[7:]}"
    if len(digits) == 9:
        return f"{digits[:2]}-{digits[2:5]}-{digits[5:]}"
    if len(digits) == 8:
        return f"{digits[:4]}-{digits[4:]}"
    return (value or "").strip()


def clean_text(value: str, limit: int = 200) -> str:
    text = re.sub(r"\s+", " ", (value or "").replace("\r", " ").replace("\n", " ").replace("\t", " ")).strip()
    if len(text) > limit:
        text = text[: limit - 1].rstrip() + "…"
    return text


# --------------------------------------------------------------------------- #
# 동(법정동)·권역 추정
# --------------------------------------------------------------------------- #
PAREN_RE = re.compile(r"\(([^()]*)\)")
DONG_TOKEN_RE = re.compile(r"^[가-힣]{1,6}(?:동|읍|면)$")


def dong_from_parens(addr: str) -> str | None:
    """주소의 괄호 안 토큰에서 법정동을 찾는다. '(학동, (학동))' 같은 중첩도 처리."""
    # 중첩 괄호까지 보려면 괄호 문자를 공백으로 바꿔 토큰을 훑는다.
    tokens = re.split(r"[,\s()]+", addr or "")
    for tok in tokens:
        tok = tok.strip()
        if tok in KNOWN_DONGS and DONG_TOKEN_RE.match(tok):
            # 도로명 안의 토큰(예: '학동1길')은 제외된다(정규식에 숫자 없음).
            return tok
    return None


def road_name(addr: str) -> str | None:
    a = (addr or "").strip()
    for prefix in ("전남광주통합특별시 여수시 ", "전라남도 여수시 ", "여수시 "):
        if a.startswith(prefix):
            a = a[len(prefix):]
            break
    m = re.match(r"^([가-힣0-9]+?(?:로|길))\s", a)
    return m.group(1) if m else None


def guess_dong_simple(addr: str) -> str | None:
    """괄호 없이도 알 수 있는 경우: 읍·면 이름 포함, 도로명에 동 이름 포함."""
    addr = addr or ""
    for eup in EUP_MYEON:
        if eup in addr:
            return eup
    for dong in sorted(KNOWN_DONGS, key=lambda d: (-len(d), d)):
        if dong in addr:
            return dong
    for dong in sorted(KNOWN_DONGS, key=lambda d: (-len(d), d)):
        stem = dong[:-1]
        if len(stem) >= 2 and re.search(re.escape(stem) + r"(?:\d|길|로|동)", addr):
            return dong
    return None


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def assign_dongs(records: list[dict]) -> None:
    """모든 레코드에 dong / district 를 채운다 (규칙 → 도로명 통계 → 최근접 동 중심)."""
    # 1차: 신뢰할 수 있는 괄호/문자열 기반 추정
    resolved: dict[str, str | None] = {}
    for rec in records:
        resolved[rec["id"]] = dong_from_parens(rec["addr"]) or guess_dong_simple(rec["addr"])

    # 도로명 → 동 통계, 동별 좌표 중심 계산 (확정된 레코드만 사용)
    road_counter: dict[str, Counter] = defaultdict(Counter)
    dong_points: dict[str, list[tuple[float, float]]] = defaultdict(list)
    for rec in records:
        dong = resolved.get(rec["id"])
        if not dong:
            continue
        road = road_name(rec["addr"])
        if road:
            road_counter[road][dong] += 1
        if rec.get("lat") is not None and rec.get("lon") is not None:
            dong_points[dong].append((rec["lat"], rec["lon"]))

    centroids = {
        d: (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
        for d, pts in dong_points.items()
        if pts
    }

    for rec in records:
        dong = resolved.get(rec["id"])
        if not dong:
            road = road_name(rec["addr"])
            cand = road_counter.get(road)
            top = None
            if cand:
                ranked = cand.most_common()
                if len(ranked) == 1 or ranked[0][1] / sum(cand.values()) >= 0.8:
                    top = ranked[0][0]
                else:
                    # 여러 동에 걸친 도로: 후보 동 중심 중 가장 가까운 곳
                    if rec.get("lat") is not None and rec.get("lon") is not None:
                        best = None
                        for d, cnt in ranked:
                            if d in centroids:
                                dist = haversine_km(rec["lat"], rec["lon"], *centroids[d])
                                if best is None or dist < best[0]:
                                    best = (dist, d)
                        if best and best[0] <= 1.5:
                            top = best[1]
            if not top and rec.get("lat") is not None and rec.get("lon") is not None:
                # 마지막 수단: 가장 가까운 동 중심 (2.5km 이내일 때만)
                best = None
                for d, (clat, clon) in centroids.items():
                    dist = haversine_km(rec["lat"], rec["lon"], clat, clon)
                    if best is None or dist < best[0]:
                        best = (dist, d)
                if best and best[0] <= 2.5:
                    top = best[1]
            dong = top
        rec["dong"] = dong
        rec["district"] = DONG_TO_DISTRICT.get(dong) if dong else None


# --------------------------------------------------------------------------- #
# 공휴일 (한국천문연구원 특일 정보)
# --------------------------------------------------------------------------- #
def fetch_holidays(key: str, now: datetime) -> tuple[list[dict], list[dict]]:
    months_log = []
    holidays: dict[str, str] = {}
    for delta in range(-1, 13):  # 지난달 ~ 12개월 뒤
        year = now.year + (now.month - 1 + delta) // 12
        month = (now.month - 1 + delta) % 12 + 1
        ym = f"{year}-{month:02d}"
        try:
            body = http_get(
                URL_HOLIDAY,
                {"solYear": year, "solMonth": f"{month:02d}", "numOfRows": 100, "_type": "json"},
                key,
            )
            payload = json.loads(body)
            header = payload.get("response", {}).get("header", {})
            if str(header.get("resultCode")) not in ("00", "0"):
                raise RuntimeError(f"resultCode={header.get('resultCode')}")
            items = (payload.get("response", {}).get("body", {}) or {}).get("items") or {}
            its = items.get("item", []) if isinstance(items, dict) else []
            if isinstance(its, dict):
                its = [its]
            count = 0
            for it in its:
                if str(it.get("isHoliday", "")).upper() != "Y":
                    continue
                loc = str(it.get("locdate", ""))
                if len(loc) != 8:
                    continue
                date = f"{loc[:4]}-{loc[4:6]}-{loc[6:]}"
                name = (it.get("dateName") or "").strip() or "공휴일"
                if date in holidays and name not in holidays[date]:
                    holidays[date] += " / " + name
                else:
                    holidays.setdefault(date, name)
                count += 1
            months_log.append({"month": ym, "ok": True, "count": count})
        except Exception as exc:  # noqa: BLE001
            months_log.append({"month": ym, "ok": False, "error": _scrub(str(exc), key)})
    ordered = [{"date": d, "name": holidays[d]} for d in sorted(holidays)]
    return ordered, months_log


# --------------------------------------------------------------------------- #
# 여수시청 야간운영 의약업소 안내 (선택 보강)
# --------------------------------------------------------------------------- #
class _TableCollector(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.tables: list[dict] = []
        self._table: dict | None = None
        self._in_caption = False
        self._row: list[dict] | None = None
        self._cell: dict | None = None
        self._buf: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self._table = {"caption": "", "rows": []}
            return
        if self._table is None:
            return
        if tag == "caption":
            self._in_caption = True
            self._buf = []
        elif tag == "tr":
            self._row = []
        elif tag in ("td", "th"):
            a = dict(attrs)
            try:
                rowspan = int(a.get("rowspan", "1") or 1)
            except ValueError:
                rowspan = 1
            try:
                colspan = int(a.get("colspan", "1") or 1)
            except ValueError:
                colspan = 1
            self._cell = {"rowspan": max(1, rowspan), "colspan": max(1, colspan), "text": ""}
            self._buf = []

    def handle_endtag(self, tag):
        if self._table is None:
            return
        if tag == "caption" and self._in_caption:
            self._table["caption"] = re.sub(r"\s+", " ", "".join(self._buf)).strip()
            self._in_caption = False
        elif tag in ("td", "th") and self._cell is not None and self._row is not None:
            self._cell["text"] = re.sub(r"\s+", " ", "".join(self._buf)).strip()
            self._row.append(self._cell)
            self._cell = None
        elif tag == "tr" and self._row is not None:
            if self._row:
                self._table["rows"].append(self._row)
            self._row = None
        elif tag == "table":
            self.tables.append(self._table)
            self._table = None

    def handle_data(self, data):
        if self._cell is not None or self._in_caption:
            self._buf.append(data)


def _expand_table(rows: list[list[dict]]) -> list[list[str]]:
    occupied: dict[tuple[int, int], str] = {}
    for r, row in enumerate(rows):
        c = 0
        for cell in row:
            while (r, c) in occupied:
                c += 1
            for dr in range(cell["rowspan"]):
                for dc in range(cell["colspan"]):
                    occupied[(r + dr, c + dc)] = cell["text"]
            c += cell["colspan"]
    if not occupied:
        return []
    nrows = max(r for r, _ in occupied) + 1
    ncols = max(c for _, c in occupied) + 1
    return [[occupied.get((r, c), "") for c in range(ncols)] for r in range(nrows)]


def fetch_official_night() -> dict:
    """여수시청 '야간운영 의약업소' 표를 읽어 온다. 실패하면 ok=False."""
    req = urllib.request.Request(URL_OFFICIAL_NIGHT, headers={"User-Agent": "Mozilla/5.0 (yeosu-med-now)"})
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            html = resp.read().decode("utf-8", "replace")
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"{type(exc).__name__}", "entries": []}

    collector = _TableCollector()
    collector.feed(html)
    target = None
    for table in collector.tables:
        if "야간운영" in table.get("caption", ""):
            target = table
            break
    if target is None:
        return {"ok": False, "error": "table_not_found", "entries": []}

    grid = _expand_table(target["rows"])
    header_idx = next((i for i, row in enumerate(grid) if "명칭" in row), None)
    if header_idx is None:
        return {"ok": False, "error": "header_not_found", "entries": []}
    header = grid[header_idx]

    def col(name: str) -> int | None:
        return header.index(name) if name in header else None

    idx = {k: col(k) for k in ("구분", "명칭", "소재지", "전화번호", "운영시간", "비고")}
    updated = None
    m = re.search(r"최종업데이트[^0-9]{0,200}?(\d{4})\.(\d{1,2})\.(\d{1,2})", html, re.S)
    if m:
        updated = f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"

    entries = []
    for row in grid[header_idx + 1:]:
        def get(name: str) -> str:
            i = idx.get(name)
            return row[i].strip() if i is not None and i < len(row) else ""

        name = get("명칭")
        if not name:
            continue
        group = get("구분")
        # 구분 칸이 '약국'으로 병합된 경우, 두 번째 구분 칸(심야 약국/야간 약국 등)은
        # 헤더가 colspan=2라 grid에서는 '구분' 다음 열에 들어온다.
        tier = ""
        gi = idx.get("구분")
        if gi is not None and gi + 1 < len(row) and row[gi + 1] != group and "명칭" not in row[gi + 1]:
            tier = row[gi + 1].strip()
        entries.append(
            {
                "name": name,
                "group": group,
                "tier": tier,
                "addr": get("소재지"),
                "tel": get("전화번호"),
                "hours": get("운영시간"),
                "note": "" if get("비고") in ("-", "") else get("비고"),
            }
        )
    return {
        "ok": True,
        "url": URL_OFFICIAL_NIGHT,
        "updated": updated,
        "entries": entries,
    }


def norm_name(value: str) -> str:
    return re.sub(r"\s+", "", value or "")


def attach_official(pharmacies: list[dict], hospitals: list[dict], er_hospitals: list[dict], official: dict) -> dict:
    """여수시 안내를 이름으로 매칭해 official 배지를 붙인다. 실패 시 matched=0."""
    if not official.get("ok"):
        return official
    by_ph = {norm_name(p["name"]): p for p in pharmacies}
    by_hs = {norm_name(h["name"]): h for h in hospitals}
    matched = 0
    for e in official.get("entries", []):
        key = norm_name(e["name"])
        base = {
            "label": e["tier"] or e["group"],
            "tier": ("심야" if "심야" in (e["tier"] or e["group"]) else "야간" if "야간" in (e["tier"] or e["group"]) else e["group"]),
            "hours": e["hours"],
            "note": e["note"],
            "updated": official.get("updated"),
            "source_url": official.get("url"),
        }
        hs_base = {
            "label": "응급실 24시 운영",
            "tier": "er24",
            "hours": e["hours"],
            "note": e["note"],
            "updated": official.get("updated"),
            "source_url": official.get("url"),
        }
        target = by_ph.get(key)
        if target is not None:
            target["official"] = base
            matched += 1
            continue
        target = by_hs.get(key)
        if target is not None:
            target["official"] = hs_base
            matched += 1
            continue
        # 이름이 살짝 다른 경우(공백·법인명 등) 부분 일치
        found = False
        for k, t in by_ph.items():
            if key and len(key) >= 3 and (key in k or k in key):
                t["official"] = base
                matched += 1
                found = True
                break
        if found:
            continue
        for k, t in by_hs.items():
            if key and len(key) >= 3 and (key in k or k in key):
                t["official"] = hs_base
                matched += 1
                break
    for er in er_hospitals:
        base = by_hs.get(norm_name(er["name"]))
        if base and base.get("official"):
            er["official"] = base["official"]
    official["matched"] = matched
    return official


# --------------------------------------------------------------------------- #
# 레코드 변환
# --------------------------------------------------------------------------- #
def to_float(value: str) -> float | None:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    if v == 0:
        return None
    return round(v, 7)


def normalize_div(name: str) -> str:
    return (name or "기타").strip() or "기타"


def build_pharmacy(rec: dict) -> dict:
    tel_raw = rec.get("dutyTel1") or rec.get("dutyTel3") or ""
    note = clean_text(" / ".join(x for x in [rec.get("dutyEtc", ""), rec.get("dutyInf", "")] if x))
    return {
        "id": rec.get("hpid", ""),
        "kind": "pharmacy",
        "name": rec.get("dutyName", "").strip(),
        "category": "약국",
        "addr": rec.get("dutyAddr", "").strip(),
        "tel": format_tel(tel_raw),
        "tel_digits": tel_digits(tel_raw),
        "lat": to_float(rec.get("wgs84Lat", "")),
        "lon": to_float(rec.get("wgs84Lon", "")),
        "hours": build_hours(rec),
        "official": None,
        "note": note,
    }


def build_hospital(rec: dict, er_ids: set[str]) -> dict:
    tel_raw = rec.get("dutyTel1") or rec.get("dutyTel3") or ""
    div = rec.get("dutyDiv", "")
    note = clean_text(" / ".join(x for x in [rec.get("dutyEtc", ""), rec.get("dutyInf", "")] if x))
    pediatric = bool(PEDIATRIC_RE.search(rec.get("dutyName", "") + " " + rec.get("dutyInf", "") + " " + rec.get("dutyEtc", "")))
    if div == "N" or div == "G":  # 치과의원·한의원은 '소아과' 탭에서 제외
        pediatric = False
    emcls = (rec.get("dutyEmclsName") or "").strip()
    er_class = None if (not emcls or emcls == "응급의료기관 이외") else emcls
    return {
        "id": rec.get("hpid", ""),
        "kind": "hospital",
        "name": rec.get("dutyName", "").strip(),
        "category": normalize_div(rec.get("dutyDivNam", "")),
        "div": div,
        "er_class": er_class,
        "er_class_code": (rec.get("dutyEmcls") or "") if er_class else None,
        "is_er": rec.get("hpid", "") in er_ids,
        "pediatric": pediatric,
        "addr": rec.get("dutyAddr", "").strip(),
        "tel": format_tel(tel_raw),
        "tel_digits": tel_digits(tel_raw),
        "lat": to_float(rec.get("wgs84Lat", "")),
        "lon": to_float(rec.get("wgs84Lon", "")),
        "hours": build_hours(rec),
        "official": None,
        "note": note,
    }


ER_CLASS_RANK = {"G006": 0, "G007": 1, "G008": 2, "G009": 3}


def short_hospital_name(name: str) -> str:
    """법인명이 붙은 긴 기관명에서 표시용 짧은 이름을 만든다 (예: 의료법인한마음의료재단여수제일병원 → 여수제일병원)."""
    s = (name or "").strip()
    for prefix in (r"^의료법인\s*[가-힣A-Za-z0-9]{0,16}?(?:의료재단|재단|의료원)\s*", r"^의료법인\s*", r"^사단법인\s*", r"^재단법인\s*", r"^사회복지법인\s*"):
        s = re.sub(prefix, "", s)
    return s if len(s) >= 3 else name


def build_er_list(er_items: list[dict], hospitals: list[dict]) -> list[dict]:
    by_id = {h["id"]: h for h in hospitals}
    out = []
    for rec in er_items:
        hp = rec.get("hpid", "")
        hs = by_id.get(hp)
        tel_raw = rec.get("dutyTel3") or rec.get("dutyTel1") or (hs["tel"] if hs else "")
        full_name = rec.get("dutyName", "").strip()
        out.append({
            "id": hp,
            "name": full_name,
            "short_name": short_hospital_name(full_name),
            "class": rec.get("dutyEmclsName", "").strip(),
            "class_code": rec.get("dutyEmcls", "").strip(),
            "addr": rec.get("dutyAddr", "").strip(),
            "tel": format_tel(tel_raw),
            "tel_digits": tel_digits(tel_raw),
            "lat": to_float(rec.get("wgs84Lat", "")) or (hs["lat"] if hs else None),
            "lon": to_float(rec.get("wgs84Lon", "")) or (hs["lon"] if hs else None),
            "official": hs.get("official") if hs else None,
            "note": "응급실 24시간 운영",
        })
    out.sort(key=lambda x: (ER_CLASS_RANK.get(x["class_code"], 9), x["name"]))
    return out


def pick(parts: list[tuple[list[dict], bool]]) -> list[dict]:
    """여러 경로로 모은 레코드를 id 기준으로 합친다(필드가 더 많은 쪽 우선)."""
    merged: dict[str, dict] = {}
    for records, _ in parts:
        for rec in records:
            rid = rec["id"]
            prev = merged.get(rid)
            if prev is None:
                merged[rid] = rec
                continue
            for k, v in rec.items():
                if v not in (None, "", {}, []) and prev.get(k) in (None, "", {}, []):
                    prev[k] = v
    return list(merged.values())


# --------------------------------------------------------------------------- #
# 응급실 실시간
# --------------------------------------------------------------------------- #
def flag(value: str) -> bool | None:
    v = (value or "").strip().upper()
    if v in ("Y", "1", "TRUE"):
        return True
    if v in ("", None):
        return None
    return False


def to_int(value: str) -> int | None:
    try:
        if value is None or str(value).strip() == "":
            return None
        return int(float(value))
    except (TypeError, ValueError):
        return None


def fetch_er_live(key: str, er_hospitals: list[dict], now: datetime) -> dict:
    records: dict[str, dict] = {}
    queries = []
    for sido in SIDO_NAMES:
        items, total = fetch_paginated(URL_ER_LIVE, {"STAGE1": sido, "STAGE2": CITY}, key)
        queries.append({"param": f"STAGE1={sido}", "total_count": total, "fetched": len(items)})
        for it in items:
            hp = (it.get("hpid") or "").strip()
            if hp:
                records[hp] = it
    if not records:
        raise RuntimeError("응급실 실시간 데이터가 비어 있습니다")

    hospitals = []
    for hp, it in records.items():
        reported_raw = (it.get("hvidate") or "").strip()
        hospitals.append({
            "id": hp,
            "name": (it.get("dutyName") or "").strip(),
            "tel": format_tel(it.get("dutyTel3") or it.get("dutyTel1") or ""),
            "tel_digits": tel_digits(it.get("dutyTel3") or it.get("dutyTel1") or ""),
            "reported_raw": reported_raw,
            "reported_at": from_hvidate(reported_raw),
            "beds": {
                "er": to_int(it.get("hvec")),
                "inpatient": to_int(it.get("hvgc")),
                "or": to_int(it.get("hvoc")),
                "icu": to_int(it.get("hvicc")),
            },
            "equipment": {
                "ct": flag(it.get("hvctayn", "")),
                "mri": flag(it.get("hvmriayn", "")),
                "angio": flag(it.get("hvangioayn", "")),
                "ventilator": flag(it.get("hvventiayn", "")),
                "ambulance": flag(it.get("hvamyn", "")),
            },
            "raw": {k: v for k, v in it.items() if k.startswith("hv")},
        })
    hospitals.sort(key=lambda x: (x["beds"]["er"] is None, -(x["beds"]["er"] or 0)))
    missing = [
        {"id": er["id"], "name": er["name"], "reason": "실시간 병상 정보 미신고"}
        for er in er_hospitals
        if er["id"] not in records
    ]
    return {
        "schema": 1,
        "updated_at": iso_kst(now),
        "updated_epoch": int(now.timestamp()),
        "source": {
            "name": "국립중앙의료원_전국 응급의료기관 정보 조회 서비스(응급실 실시간 가용병상)",
            "endpoint": URL_ER_LIVE,
            "queries": queries,
        },
        "counts": {"hospitals": len(hospitals), "missing": len(missing)},
        "hospitals": hospitals,
        "missing": missing,
        "notice": "실시간 병상은 각 병원이 국립중앙의료원 E-Gen에 신고한 값입니다. 실제 입원 가능 여부는 병원에 전화로 확인하세요.",
    }


# --------------------------------------------------------------------------- #
# 파일 입출력
# --------------------------------------------------------------------------- #
def write_atomic(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def load_json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return None


def decide_mode(requested: str, outdir: Path, now: datetime) -> str:
    if requested == "full":
        return "full"
    med_path = outdir / "medical.json"
    if requested == "er":
        return "er" if med_path.exists() else "full"
    # auto
    prev = load_json(med_path) if med_path.exists() else None
    if not prev:
        return "full"
    try:
        generated = datetime.fromisoformat(prev["generated_at"])
    except Exception:  # noqa: BLE001
        return "full"
    age = (now - generated.astimezone(KST)).total_seconds()
    if age > 22 * 3600:
        return "full"
    if now.hour == 4 and generated.astimezone(KST).date() != now.date():
        return "full"
    return "er"


# --------------------------------------------------------------------------- #
# 메인
# --------------------------------------------------------------------------- #
def run_full(key: str, outdir: Path, now: datetime) -> dict:
    med_path = outdir / "medical.json"
    prev_med = load_json(med_path) if med_path.exists() else None

    pharm_raw, pharm_queries = fetch_merged(URL_PHARMACY, "Q0", "Q1", key)
    hosp_raw, hosp_queries = fetch_merged(URL_HOSPITAL, "Q0", "Q1", key)
    er_raw, er_queries = fetch_merged(URL_ER_LIST, "Q0", "Q1", key)
    er_ids = {(r.get("hpid") or "").strip() for r in er_raw}

    pharmacies = [build_pharmacy(r) for r in pharm_raw if (r.get("dutyName") or "").strip()]
    hospitals = [build_hospital(r, er_ids) for r in hosp_raw if (r.get("dutyName") or "").strip()]
    pharmacies = pick([(pharmacies, True)])
    hospitals = pick([(hospitals, True)])
    er_hospitals = build_er_list(er_raw, hospitals)

    # 공휴일
    holidays, holiday_log = fetch_holidays(key, now)
    holiday_failed = sum(1 for m in holiday_log if not m["ok"])
    if holiday_failed and prev_med and prev_med.get("holidays"):
        known = {h["date"]: h["name"] for h in holidays}
        for h in prev_med["holidays"]:
            known.setdefault(h["date"], h["name"])
        holidays = [{"date": d, "name": known[d]} for d in sorted(known)]

    # 여수시청 야간운영 안내 (선택)
    official = fetch_official_night()
    if official.get("ok"):
        official = attach_official(pharmacies, hospitals, er_hospitals, official)
    else:
        # 실패 시 이전 데이터의 official 배지 승계
        prev_map: dict[str, dict] = {}
        if prev_med:
            for rec in prev_med.get("pharmacies", []) + prev_med.get("hospitals", []):
                if rec.get("official"):
                    prev_map[rec["id"]] = rec["official"]
        for rec in pharmacies + hospitals:
            if rec["id"] in prev_map:
                rec["official"] = prev_map[rec["id"]]
        official = {"ok": False, "error": official.get("error", "fetch_failed"), "url": URL_OFFICIAL_NIGHT,
                    "updated": (prev_med or {}).get("sources", {}).get("official_night", {}).get("updated"), "matched": 0}

    # 동·권역 추정 (응급실 목록 포함)
    all_for_geo = [
        {"id": p["id"], "addr": p["addr"], "lat": p["lat"], "lon": p["lon"]} for p in pharmacies
    ] + [
        {"id": h["id"], "addr": h["addr"], "lat": h["lat"], "lon": h["lon"]} for h in hospitals
    ]
    assign_dongs(all_for_geo)
    geo = {r["id"]: (r["dong"], r["district"]) for r in all_for_geo}
    for rec in pharmacies + hospitals:
        rec["dong"], rec["district"] = geo.get(rec["id"], (None, None))

    er_geo = []
    for er in er_hospitals:
        hs = next((h for h in hospitals if h["id"] == er["id"]), None)
        er["dong"] = hs["dong"] if hs else dong_from_parens(er["addr"]) or guess_dong_simple(er["addr"])
        er["district"] = hs["district"] if hs else DONG_TO_DISTRICT.get(er["dong"])
        er_geo.append({"id": er["id"], "addr": er["addr"], "lat": er["lat"], "lon": er["lon"]})
    assign_dongs(er_geo)
    egeo = {r["id"]: (r["dong"], r["district"]) for r in er_geo}
    for er in er_hospitals:
        er["dong"], er["district"] = egeo.get(er["id"], (er.get("dong"), er.get("district")))
        if er["district"] is None and er["dong"]:
            er["district"] = DONG_TO_DISTRICT.get(er["dong"])

    pharmacies.sort(key=lambda r: r["name"])
    hospitals.sort(key=lambda r: r["name"])

    pediatric_count = sum(1 for h in hospitals if h.get("pediatric"))

    medical = {
        "schema": 1,
        "region": CITY,
        "title": "여수 지금 열림",
        "generated_at": iso_kst(now),
        "generated_epoch": int(now.timestamp()),
        "counts": {
            "pharmacies": len(pharmacies),
            "hospitals": len(hospitals),
            "er_hospitals": len(er_hospitals),
            "holidays": len(holidays),
            "pediatric": pediatric_count,
        },
        "sources": {
            "pharmacies": {
                "name": "국립중앙의료원_약국 정보 조회 서비스",
                "endpoint": URL_PHARMACY,
                "queries": pharm_queries,
            },
            "hospitals": {
                "name": "국립중앙의료원_병·의원 정보 조회 서비스",
                "endpoint": URL_HOSPITAL,
                "queries": hosp_queries,
            },
            "er_facilities": {
                "name": "국립중앙의료원_응급의료기관 목록정보",
                "endpoint": URL_ER_LIST,
                "queries": er_queries,
            },
            "holidays": {
                "name": "한국천문연구원_특일 정보",
                "endpoint": URL_HOLIDAY,
                "months": holiday_log,
            },
            "official_night": official,
        },
        "holidays": holidays,
        "er_hospitals": er_hospitals,
        "pharmacies": pharmacies,
        "hospitals": hospitals,
    }
    write_atomic(med_path, medical)
    return medical


def main() -> int:
    parser = argparse.ArgumentParser(description="여수 지금 열림 데이터 수집")
    parser.add_argument("--mode", choices=["auto", "full", "er"], default="auto")
    parser.add_argument("--out", default="data")
    args = parser.parse_args()

    key = os.environ.get("DATA_GO_KR_KEY", "").strip()
    if not key:
        print("ERROR: DATA_GO_KR_KEY 환경변수가 비어 있습니다.", file=sys.stderr)
        return 2

    outdir = Path(args.out)
    outdir.mkdir(parents=True, exist_ok=True)
    now = datetime.now(KST)
    mode = decide_mode(args.mode, outdir, now)
    print(f"[yeosu-med-now] requested={args.mode} -> mode={mode} at {iso_kst(now)}")

    med_path = outdir / "medical.json"
    live_path = outdir / "er_live.json"

    try:
        medical = None
        if mode == "full":
            medical = run_full(key, outdir, now)
            c = medical["counts"]
            off = medical["sources"]["official_night"]
            print(f"  pharmacies={c['pharmacies']} hospitals={c['hospitals']} er_hospitals={c['er_hospitals']} "
                  f"holidays={c['holidays']} pediatric={c['pediatric']} official_night={'ok' if off.get('ok') else 'skipped'}(matched={off.get('matched', 0)})")
            for q in medical["sources"]["pharmacies"]["queries"] + medical["sources"]["hospitals"]["queries"] + medical["sources"]["er_facilities"]["queries"]:
                print(f"    {q['param']}: total={q['total_count']} fetched={q['fetched']}")
        else:
            medical = load_json(med_path)
            if not medical:
                print("ERROR: medical.json 이 없어 er 모드를 진행할 수 없습니다.", file=sys.stderr)
                return 2

        er_hospitals = medical.get("er_hospitals", [])
        er_live = fetch_er_live(key, er_hospitals, now)
        write_atomic(live_path, er_live)
        print(f"  er_live hospitals={er_live['counts']['hospitals']} missing={er_live['counts']['missing']} "
              f"beds={[ (h['name'], h['beds']['er']) for h in er_live['hospitals'] ]}")

        # medical.json의 마지막 실시간 병상 갱신 시각도 함께 기록해 두면 UI가 한 파일만 봐도 된다.
        if mode == "full":
            medical["er_live_updated_at"] = er_live["updated_at"]
            write_atomic(med_path, medical)
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: {_scrub(str(exc), key)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
