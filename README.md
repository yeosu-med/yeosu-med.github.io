# 여수 지금 열림 — 응급실 · 병의원 · 약국 통합 의료맵

여수시의 밤·일요일·공휴일 의료 공백을 줄이기 위한 **무료 정적 웹앱**입니다.
국립중앙의료원·한국천문연구원 공공데이터를 **Cloudflare Worker 실시간 프록시(60초 캐시)** 와
GitHub Actions 자동 스냅샷(20분 주기, 폴백)으로 받아 GitHub Pages로 배포합니다.

- 사이트: <https://yeosu-med.github.io/>
- 저장소: <https://github.com/yeosu-med/yeosu-med.github.io>

## 주요 기능

- **긴급 배너**: 119 원클릭 전화 + 여수 응급실 4곳 실시간 가용병상(응급실·입원실·수술실·일반 중환자실, CT·MRI·조영촬영·인공호흡기·구급차 가용 여부)
  - 페이지를 열면 **on-demand 실시간 조회**(Cloudflare Worker, 60초 엣지 캐시), 열어둔 동안 **60초마다 자동 갱신**, **🔄 실시간 조회** 버튼으로 수동 새로고침
  - 상태 배지: `실시간 연결됨 · 60초 캐시` / `실시간 지연` / `스냅샷 모드 · 20분 자동 갱신`(실시간 프록시 실패 시 자동 폴백)
- **통합 탭**: 전체 / 응급실 / 약국 / 병·의원 / 소아과
- **빠른 필터**: 지금 영업 중만 · 일요일 영업 · 공휴일 영업 · 밤 10시 이후 심야
- **동네 필터**: 웅천동 · 소호동 · 학동 · 여서동 · 신기동 · 원도심 · 돌산읍 · 화양면 · 율촌·소라
- **브라우저 실시간 영업 판정**: `Intl.DateTimeFormat(..., { timeZone: 'Asia/Seoul' })`과 공휴일 목록으로
  분 단위까지 "지금 영업 중"을 계산합니다. 자정을 넘기는 시간(예: `09:00~24:00`, `18:00~02:00`)도 처리합니다.
- **검색·정렬**: 기관명·주소·진료과목(소아과 등)·공식 배지 검색. 영업 중 우선 / 이름순 / 내 위치 가까운 순
  (위치는 브라우저 안에서만 계산하며 서버로 보내지 않습니다)
- **지도**: Leaflet + OpenStreetMap, 필터와 연동. 응급실(빨강) · 약국(초록) · 병·의원(파랑) · 영업 종료(회색)
- **여수시 공식 안내 배지**: 여수시청 "야간운영 의약업소" 표(심야 약국 · 야간 약국 · 응급실 24시간)를 매칭해 표시

## SEO · 공유 · 수익화 슬롯

- **검색 유입**: `robots.txt`·`sitemap.xml`, `canonical`, Open Graph/Twitter 카드(`assets/og-yeosu-med.png`, 1200×630), JSON-LD(`WebSite` + `MedicalWebPage` + `FAQPage`)
- **하단 가이드·FAQ**: 응급실 실시간 병상 갱신 주기, 야간·심야 약국, 일요일·공휴일 병원, 소아과 주말·야간 진료, 방문 전 확인사항 4문항(화면 FAQ와 JSON-LD `FAQPage` 문구가 동일)
- **공유하기 버튼**: 모바일 Web Share API → 미지원 시 클립보드 복사 + 토스트
- **검색엔진 소유권 확인**: `index.html` `<head>`의 `naver-site-verification`·`google-site-verification` 주석 자리에 각 콘솔에서 발급받은 값을 넣고 주석을 풀면 됩니다.
- **하단 수익화 슬롯(`data/affiliate.json`)**: `enabled: true`이고 `items`에 `https://link.coupang.com/` 로 시작하는 검증된 쿠팡 파트너스 링크가 하나 이상 있을 때만 맨 아래 `밤에 약국 문 닫기 전 집에 두는 상비템` 섹션이 나타납니다. 비어 있으면 섹션은 `hidden`으로 남아 화면에 보이지 않습니다. 응급실 119 배너·지도와는 완전히 분리되어 있으며, 노출 시 쿠팡 파트너스 대가성 고지 문구가 함께 표시됩니다.
  - `items` 항목 형식: `{"name": "체온계", "note": "한 줄 설명", "price": "12,900원", "link": "https://link.coupang.com/..."}` (`note`·`price`는 생략 가능)

## 데이터

| 파일 | 내용 | 갱신 주기 |
| --- | --- | --- |
| `data/medical.json` | 약국 125곳 · 병·의원 370곳 · 응급의료기관 4곳 · 공휴일 · 여수시 야간운영 안내 | 매일 04:10 KST |
| `data/er_live.json` | 응급실 실시간 가용병상 스냅샷(3곳, 여수한국병원은 미신고) — 실시간 프록시 실패 시 폴백 | 20분마다 (GitHub Actions) |
| Cloudflare Worker `/er-live` | 응급실 실시간 가용병상 **실시간** 응답 — 사이트가 직접 호출 | 요청 시 60초 캐시 (on-demand) |

### 실시간 응급실 병상 프록시 (Cloudflare Worker)

- 주소: <https://yeosu-med-api.yeosu-med.workers.dev/er-live> (헬스 체크 `/health`) — Workers Free 플랜(0원)
- 소스: [`worker/yeosu-med-api.js`](worker/yeosu-med-api.js) · 설명: [`worker/README.md`](worker/README.md)
- 응답은 `data/er_live.json`과 같은 스키마에 `provider`, `cacheMaxAgeSec`, `liveMeta`가 추가된 JSON입니다.
- 공공데이터포털 인증키는 Worker Secret `DATA_GO_KR_KEY`에만 저장하며 코드·응답·오류·로그에 나오지 않습니다.
- CORS는 `https://yeosu-med.github.io`만 허용합니다.
- 업스트림 장애 시 마지막 정상 응답을 `STALE`로 서빙하고, 그것도 없으면 사이트가 `data/er_live.json` 스냅샷으로 폴백합니다.

수집 스크립트는 표준 라이브러리만 쓰는 `scripts/fetch_medical.py`입니다.

- 두 시도 명칭(`전남광주통합특별시`, `전라남도`)을 모두 조회해 `hpid`로 병합합니다(2026-07 행정통합 과도기 대응).
- 응급실 실시간 가용병상은 `STAGE1` 두 값을 모두 조회해 병합합니다.
- 공휴일은 한국천문연구원 특일 정보에서 지난달~12개월 뒤까지 수집합니다.

### 데이터 출처

- 국립중앙의료원: 약국 정보, 병·의원 정보, 응급의료기관 목록, 응급실 실시간 가용병상 (공공데이터포털)
- 한국천문연구원: 특일 정보 (공공데이터포털)
- 여수시청: [야간운영 의약업소 안내](https://yeosu.go.kr/health/info/medical/night_operation) (보강 배지, 실패 시 건너뜀)

공공데이터포털 이용허락범위: 제한 없음.

## 자동화

`.github/workflows/update-data.yml`

- `7,27,47 * * * *` (UTC) → 매시 7·27·47분(20분 간격)에 응급실 실시간 병상 스냅샷만 갱신 (정각 :00은 예약 실행이 몰려 피함). 사이트는 Cloudflare Worker 실시간 조회를 우선 사용하고, 이 스냅샷은 폴백·백업입니다.
- 공공데이터포털 개발계정 일일 한도(API당 1,000회)를 지키기 위해 실시간 프록시는 60초에 최대 1회만 원본을 호출합니다.
- `10 19 * * *` (UTC) → 매일 04:10 KST 전체 데이터 갱신
- `workflow_dispatch` → 수동 실행 (`mode`: `auto` / `full` / `er`)
- 데이터가 바뀐 경우에만 `github-actions[bot]`이 `data/` 파일을 커밋합니다.
- 저장소 시크릿 `DATA_GO_KR_KEY`(공공데이터포털 일반 인증키)가 필요하며, 코드·데이터·로그에 값이 찍히지 않습니다.

## 로컬 실행

```bash
export DATA_GO_KR_KEY='<공공데이터포털 인증키>'
python3 scripts/fetch_medical.py --mode full --out data
python3 -m http.server 8000   # http://localhost:8000
```

## 안내

> 본 서비스는 국립중앙의료원·한국천문연구원 공공데이터를 기반으로 안내하며, 실제 운영시간은 휴무·임시변동될 수 있습니다.
> 방문 전 반드시 전화 확인하세요. 위급 시 즉시 119에 연락하세요.

공공데이터에 휴일·야간 운영시간이 등록되지 않은 기관은 '정보 없음·휴무'로 표시되며 실제로는 진료·판매 중일 수 있습니다.
운영시간 오류는 [이슈](https://github.com/yeosu-med/yeosu-med.github.io/issues/new)로 제보할 수 있습니다.

## 라이선스

- 코드: MIT (`LICENSE`)
- 데이터: 각 제공기관 및 공공데이터포털 이용조건에 따름
