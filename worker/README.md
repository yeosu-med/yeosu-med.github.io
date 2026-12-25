# yeosu-med-api — 응급실 실시간 가용병상 Cloudflare Worker 프록시

`https://yeosu-med-api.yeosu-med.workers.dev/er-live`

여수 지금 열림(<https://yeosu-med.github.io/>)이 페이지를 열거나 **실시간 조회** 버튼을 누를 때
국립중앙의료원 응급실 실시간 가용병상 API를 **그때그때(on-demand)** 호출해 돌려주는 무료 Cloudflare Worker입니다.
`data.go.kr` 인증키는 Worker Secret(`DATA_GO_KR_KEY`)에만 저장되고 응답·오류·코드 어디에도 나오지 않습니다.

## 엔드포인트

| 경로 | 설명 |
| --- | --- |
| `GET /er-live` | 응급실 실시간 가용병상 JSON (60초 엣지 캐시 `caches.default`) |
| `GET /health` | 헬스 체크 (업스트림 호출 없음) |

- `OPTIONS` 프리플라이트 지원, CORS 허용 Origin은 `https://yeosu-med.github.io`(및 로컬 테스트용 `http://localhost:*`)뿐입니다.
- 응답 헤더: `X-Cache: HIT|MISS|STALE|ERROR`, `X-Cache-Age`(초), `Cache-Control: public, max-age=60, s-maxage=60`.

## 동작

1. `캐시 조회` → 60초 안에 받은 응답이 있으면 그대로 반환 (`HIT`, 업스트림 호출 0회)
2. 없으면 두 시도 명칭(`전남광주통합특별시`, `전라남도`)으로 `getEmrrmRltmUsefulSckbdInfoInqire`를 병렬 호출 (`MISS`)
   - 각 호출은 `AbortSignal.timeout(8000)`으로 끊고, 실패해도 다른 쪽 결과가 있으면 사용
3. 응급의료기관 목록(`getEgytListInfoInqire`)은 미신고 기관(`missing`) 판정용이며 6시간 캐시
4. 정상 응답을 60초 캐시 + 6시간 백업 캐시에 저장
5. 업스트림이 타임아웃/오류/일일 한도 초과(resultCode 22)면 → 백업 캐시(마지막 정상 응답)를 `STALE`로 서빙(30초 간격 재시도), 백업도 없으면 502/503/504 JSON 오류

## 응답 스키마

저장소의 `data/er_live.json`과 같은 스키마(`schema`, `updated_at`, `updated_epoch`, `source`, `counts`, `hospitals`, `missing`, `notice`)에
아래 필드가 추가됩니다.

```jsonc
{
  "provider": "cloudflare-worker-live",
  "cacheMaxAgeSec": 60,
  "liveMeta": {
    "fetchedAt": "2026-12-26T00:55:00+09:00", // 업스트림에서 받아온 시각 (KST)
    "cachedAtEpoch": 1798214100,
    "cacheStatus": "HIT",                     // HIT | MISS | STALE
    "cacheAgeSec": 12,
    "stale": false,
    "upstreamError": null,                    // 예: "upstream_timeout", "quota_exceeded"
    "edgeColo": "ICN",
    "latencyMs": 3,
    "servedAt": "2026-12-26T00:55:12+09:00"
  }
}
```

## 배포

Cloudflare 대시보드 → Compute → Workers & Pages → `yeosu-med-api` → Edit code 에서 `yeosu-med-api.js`를 붙여넣거나,
Cloudflare API(Workers Scripts:Edit)로 업로드합니다.

- Worker 이름: `yeosu-med-api`, workers.dev 서브도메인: `yeosu-med`
- 호환성 날짜: `2026-12-01` (모듈 워커, `export default { fetch }`)
- 시크릿: `DATA_GO_KR_KEY` (Type: Secret) — 공공데이터포털 일반 인증키
- 플랜: Workers Free (0원, 하루 100,000 요청)

## 주의

- 공공데이터포털 개발계정 일일 호출 한도는 API당 1,000회입니다. 이 Worker는 **누가 조회할 때만, 60초에 최대 1번** 업스트림을 호출하므로
  방문이 적으면 한도와 무관하지만, 트래픽이 아주 많아지면 한도에 닿을 수 있습니다.
  그때는 `STALE`(마지막 정상 데이터) 또는 오류 응답을 주고, 사이트는 20분마다 갱신되는 GitHub Actions 스냅샷으로 폴백합니다.
- 실시간 병상 값은 각 병원이 국립중앙의료원 E-Gen에 **신고한 시각과 값**입니다. 신고 주기는 병원마다 다릅니다.
