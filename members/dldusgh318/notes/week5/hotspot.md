---
type: note
author: dldusgh318
created: 2026-12-03
status: draft
tags: [partitioning, hot-key, hot-partition, skew, write-sharding, load-based-splitting]
---

# 데이터가 한곳에 몰리면 어떻게 찾아서 풀까?

- 직접 눌러보며 정리한 인터랙션 페이지: <https://claude.ai/artifact/A1Q4nhHbG5jxf2DRrX3rkk>

## 이번에 답하려는 질문

- 해시 파티셔닝을 써도 핫스팟이 생기는 이유는 무엇이고, 핫 키는 어떻게 찾고 어떻게 푸는가?
- 책(2017)에서는 "DB가 자동으로 못 푼다"고 했는데, 지금은 어디까지 해결됐는가?

## 한 줄 요약

지금 DB들은 키 **범위**에 몰리는 부하는 자동으로 쪼개서 푼다. 하지만 키 **하나**에 몰리는 부하는 여전히 못 푼다. 그래서 핫 키를 찾아내고 애플리케이션에서 푸는 일은 지금도 개발자 몫이다.

## 핵심 내용

### 1. 쏠림, 핫 키, 핫 파티션: 원인에서 결과로

| 용어 | 뜻 | 역할 | 예시 |
| --- | --- | --- | --- |
| Skewed workload | 데이터나 요청이 키마다 고르지 않은 상태 | 출발점(원인) | 인기 게시물 몇 개가 조회의 대부분을 차지함 |
| Hot key | 그 쏠림이 키 하나에 모인 것 | 원인의 단위 | `post:777:likes`, 선착순 쿠폰 `coupon:stock:1` |
| Hot partition / 핫스팟 | 파티션 하나, 노드 하나에 부하가 과하게 몰린 상태 | 결과 | 10대 중 1대만 CPU 100% (책 201쪽) |

쏠린 워크로드가 핫 키를 만들고, 핫 키가 핫 파티션을 만든다. 핫 파티션의 원인은 두 가지다.

| 원인 | 설계로 피할 수 있는가? | 책 |
| --- | --- | --- |
| 키 설계 문제: 타임스탬프나 AUTO_INCREMENT를 범위 파티셔닝에 쓰면 새 쓰기가 마지막 파티션으로만 감 | 가능. 해시를 쓰거나 키 앞에 다른 값을 붙인다 | 202~203쪽 |
| 단일 키 집중: 같은 키 하나에 요청이 몰림 | 불가능. 해시해도 같은 키는 같은 파티션으로 간다 | 205쪽 |

### 2. 핫 키는 어떻게 찾나

책 205쪽은 "어떤 키가 쪼개졌는지 추적할 방법이 있어야 한다"고만 하고 탐지 방법은 다루지 않는다. 도구는 키 단위(어떤 키인지 바로 알려 줌)와 범위 단위(히트맵으로 구간을 보여 줌)로 나뉜다.

| 도구 | 단위 | 어떻게 찾나 | 알아둘 점 |
| --- | --- | --- | --- |
| Redis `--hotkeys`, `OBJECT FREQ` | 키 | 키를 일부 뽑아 사용 빈도를 확인 | `maxmemory-policy`가 LFU일 때만 키마다 사용 횟수를 세므로 LFU가 아니면 동작하지 않는다 |
| ElastiCache (Valkey/Redis) | 키 | `valkey-cli --hotkeys` | AWS 가이드도 LFU 규칙일 때 이 명령으로 찾으라고 한다 |
| DynamoDB Contributor Insights | 키 | 가장 많이 읽힌/쓰인 키, 스로틀링된 키 순위 | 상위 25개까지. 스로틀링은 되는데 튀는 키가 없으면 연속 키 순차 쓰기를 의심하라고 안내한다 |
| Bigtable Key Visualizer + Hot tablets | 범위 | 키 순서 히트맵 | 히트맵은 15분 단위라 짧은 폭주는 Hot tablets로 따로 본다 |
| Spanner Hotspot insights | split | split별 부하 | 요청 절반 이상이 막히면 warm, 전부 막히면 hot. `HOT_ROW`는 행 하나라 못 쪼갠다는 뜻이다 |
| CockroachDB Hot Ranges + 로그 | range | 요청 많은 range 순위, 로그 | `popular key`는 키 하나 집중, `clear direction`은 키가 한 방향으로 늘어나는 패턴이다 |

Spanner의 `HOT_ROW`, CockroachDB의 `popular key`는 DB가 "쪼개 봤는데 키 하나라서 못 푼다"고 알려 주는 신호다. 4절 자동 보정의 한계와 이어진다.

실무 주의: Redis로 핫 키를 찾으려면 LFU가 필요한 건 맞다. 문제는 `maxmemory-policy`의 본업이 **메모리가 찼을 때 지울 키를 정하는 것**이라는 점이다. LRU로 운영 중인 캐시를 탐지 때문에 LFU로 바꾸면 지워지는 키도 바뀐다. 예를 들어 LRU라면 1시간 안 쓴 키를 지웠을 텐데, LFU는 방금 들어와 사용 횟수가 낮은 키(막 뜨기 시작한 핫 키일 수도 있다)를 지운다. 그 키의 다음 요청은 캐시 미스로 DB에 간다.

- 처음부터 LFU로 운영 중이면 그냥 `--hotkeys`를 쓴다.
- LRU라면 운영 설정은 두고, 스테이징에서 재현하거나(내 해석) 앱에서 키별 요청 수를 센다(일반적인 방법, 공식 문서로 확인하지 않음).
- 근거: [Redis observability guidance](https://redis.io/docs/latest/operate/rs/monitoring/observability/)(메모리 여유 확인 → LFU 켜기 → hotkeys 순서), [Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)(정책이 지울 키를 정함).

### 3. 찾았다면 어떻게 푸나

먼저 공통 전제: 파티션 하나(DB 서버 하나)가 1초에 처리할 수 있는 양에는 한계가 있다(예: DynamoDB는 파티션당 초당 쓰기 1,000 단위). 핫 키 문제는 키 하나에 그 한계보다 많은 요청이 오는 것이다. 그래서 모든 해결책은 셋 중 하나다. 요청을 **여러 곳으로 나누거나**, 요청 **횟수 자체를 줄이거나**, 요청을 **시간상으로 편다**.

쓰기 핫 키와 읽기 핫 키는 푸는 방법이 다르다. 책은 쓰기만 다룬다.

**3-1. 쓰기 핫 키**

**① 키 쪼개기(write sharding): 나누기** (책 205쪽). 초당 2만 건의 좋아요가 `post:777:likes`에 온다고 하자.

- 안 쪼개면: 키가 하나라서 해시값도 하나, 파티션도 하나다. 한계가 1,000인 곳에 2만이 와서 터진다.
- 쪼개면: 쓸 때마다 0~19 중 하나를 무작위로 골라 키 뒤에 붙인다. `INCR post:777:likes:7`, 다음 요청은 `INCR post:777:likes:13`. 키가 20개가 되니 해시값도 20개로 갈려 여러 파티션에 퍼진다. 키 하나당 초당 약 1,000건이다.
- 읽을 때: `:0`~`:19` 20개를 모두 읽어 더해야 좋아요 수가 나온다. 읽기 비용이 20배다. 그래서 핫 키에만 쓰고 어떤 키를 쪼갰는지 따로 기록한다.
- N 잡는 법: DynamoDB 가이드 기준 "키당 초당 예상 쓰기 ÷ 1,000". 초당 2만이면 0~19.

<details>
<summary>❓ 읽기 비용은 어떻게 줄이고, 쪼갠 키 목록은 어디에 쓰나?</summary>

**읽기 비용 줄이기**

- 한 번에 모아 읽기: `MGET post:777:likes:0 … :19`, DynamoDB는 `BatchGetItem`. 왕복이 20번에서 1번으로 줄어 응답 시간은 키 1개 읽기와 비슷해진다. 저장소가 읽는 양은 그대로 20개다.
- 합계를 미리 계산해 두기(읽기가 많을 때 정석): 백그라운드 작업이 1초마다 20개를 더해 `post:777:likes:total`에 저장하고, 사용자는 total 하나만 읽는다. 대가는 최대 1초 지연이다. total에 읽기가 몰리면 3-2의 로컬 캐시·복제로 푼다.
- 계산된 접미사: 무작위 대신 `user_id % 20`처럼 계산하면 "user 42가 좋아요 눌렀나?"는 `:2` 하나만 읽으면 된다. 합계에는 효과가 없다. (원문 확인: [DynamoDB write sharding 가이드](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-sharding.html)의 "random suffixes" / "calculated suffixes" 절. 무작위면 모든 접미사를 조회해 합쳐야 하고 특정 항목은 어느 접미사에 썼는지 몰라 읽기 어렵다. 계산된 접미사면 OrderId로 접미사를 계산해 GetItem 한 번으로 읽는다. 날짜 전체를 읽을 땐 여전히 접미사 1~200을 모두 조회한다)

**쪼갠 키 목록 쓰는 법**: `sharded_keys = {"post:777:likes": 20}`

```python
def incr_like(post_id):
    key = f"post:{post_id}:likes"
    n = sharded_keys.get(key)
    if n:
        redis.incr(f"{key}:{random.randrange(n)}")
    else:
        redis.incr(key)

def get_likes(post_id):
    key = f"post:{post_id}:likes"
    if key in sharded_keys:
        return redis.get(f"{key}:total")
    return redis.get(key)
```

- 쓰기: 목록에 있으면 무작위 조각에, 없으면 원래 키에 쓴다.
- 읽기: 목록에 있으면 total(또는 모아 읽기), 없으면 키 하나. 목록 덕분에 핫 키만 비싸게 읽는다.
- 집계 작업: 목록에 있는 키만 돌면서 합산한다.
- 운영: 2절 탐지 결과로 목록에 추가하고 앱 서버는 짧은 주기로 다시 읽는다. 쪼개기 시작할 때 원래 키의 값을 `:0`으로 옮기거나 합계에 포함한다. N을 늘리는 건 쉽고, 줄일 때는 없어지는 조각 값을 남는 조각에 합쳐야 한다.

정리: 읽기 비용을 없애는 게 아니라, 쓰기를 나눈 대가를 집계 작업 하나가 대신 내게 하는 것이다. (일반적인 패턴을 정리한 것이고 특정 공식 문서 근거는 아니다)

</details>

**② 쓰기 모으기: 횟수 줄이기** (일반적인 패턴). "부하가 Redis로 옮겨간 것 아닌가?"는 절반만 맞다. 옮겨 가면서 부하의 크기가 작아진다.

- DB에 바로: 좋아요 1번마다 `UPDATE posts SET likes = likes + 1`. 디스크 쓰기, 트랜잭션 로그, 행 잠금이 매번 일어난다. 1건이 무겁다.
- Redis `INCR`: 메모리에서 숫자 하나 올린다. 1건이 매우 가벼워서 노드 하나가 DB보다 훨씬 많은 초당 요청을 받는다.
- DB 반영: 5초마다 `UPDATE ... likes = likes + 9873` 한 번. DB 쓰기가 5초에 10만 번에서 1번으로 준다.
- 즉 "무거운 쓰기 10만 번"을 "가벼운 연산 10만 번 + 무거운 쓰기 1번"으로 바꾼 것이다. Redis도 키 하나에 계속 몰리면 한계가 오는데, 그때는 ①처럼 Redis 키를 쪼개거나 앱 메모리에서 먼저 모은다.
- 대가: DB 값이 최대 5초 늦고, 반영 전에 Redis가 죽으면 그 사이 값을 잃을 수 있다.

**③ 큐로 흡수: 시간상으로 펴기**

- 토픽: 메시지를 쌓아 두는 이름 붙은 로그(예: `like-events`).
- 파티션: 토픽을 여러 조각으로 나눈 것. 조각마다 다른 브로커(서버)에 있을 수 있고, 조각 안에서는 순서가 보장된다. 처리량을 늘리는 단위다.
- 컨슈머: 파티션에서 메시지를 꺼내 실제 일(DB 쓰기)을 하는 우리 앱 프로세스. 같은 컨슈머 그룹 안에서 파티션 하나는 컨슈머 하나가 맡는다.
- 흐름: API 서버 → (메시지 키로 파티션 결정) → 파티션 0, 1, 2 … → 컨슈머 A, B, C → DB. 폭주가 와도 API는 넣기만 하고 바로 응답하고, 컨슈머는 DB가 버틸 속도로 꺼내 처리한다. 대가는 DB 반영 지연이다.
- 함정: 메시지 키를 `post:777`로 주면 Kafka 기본 파티셔너가 키를 murmur2로 해시해서 그 키의 메시지를 전부 같은 파티션 → 같은 컨슈머 하나로 보낸다. DB의 "하나에 몰림"이 큐에서 다시 생긴다. 해결도 같다. 키에 접미사를 붙이거나, 순서가 필요 없으면 키 없이 보낸다.

**3-2. 읽기 핫 키 (책에 없는 부분)**

1. **로컬 캐시 2단: 나누기**. Redis도 키 하나는 노드 하나에 있다. 핫 키만 앱 서버 메모리(Caffeine 등)에 한 번 더 두면 Redis 노드 하나에 몰리던 읽기를 앱 서버 여러 대가 나눠 받는다. 대가는 서버 간 값 불일치다.
2. **핫 키 복제: 나누기**. 같은 값을 캐시 서버 여러 대에 복사하고 골라 읽는다. Facebook memcache(NSDI 2013) 관련 강의 노트로만 확인했고 논문 원문은 아직 읽지 않았다. 대가는 값이 바뀔 때 복사본을 모두 무효화해야 한다는 것이다.
3. **요청 합치기(request coalescing): 횟수 줄이기**. 같은 키에 동시에 온 요청 100개 중 하나만 DB에 보내고 나머지 99개는 결과를 공유한다. Discord 사례(5절).
4. **캐시 스탬피드 방지: 횟수 줄이기**. 핫 키 캐시가 만료되는 순간 요청 100개가 한꺼번에 DB로 가는 문제다. lease(Facebook memcache)는 첫 요청만 DB에 보내고 나머지는 기다리게 한다. XFetch(Vattani 외, VLDB 2015)는 만료 전에 확률적으로 미리 갱신해서 만료 순간 자체를 없앤다.
5. **warming: 미리 나눠 두기**. 선착순 이벤트처럼 폭주 시각을 알 때 미리 캐시를 채우거나 파티션을 쪼개 둔다. DynamoDB warm throughput(on-demand는 피크 24시간 전 권장, 올린 값은 못 낮춤), Spanner pre-splitting. 책 212쪽 사전 분할과 같은 생각이다.

| 전략 | 대상 | 얻는 것 | 잃는 것 |
| --- | --- | --- | --- |
| 키 쪼개기 | 쓰기 | 파티션 한도를 N배로 늘림 | 읽기 N배, 쪼갠 키 관리 |
| 쓰기 모으기 | 쓰기 | DB 쓰기 횟수 급감 | 반영 지연, 유실 위험 |
| 큐 | 쓰기 | 순간 폭주 흡수 | 큐 파티션 키에서 같은 문제 |
| 로컬 캐시 | 읽기 | 서버 수만큼 분산 | 서버 간 값 불일치 |
| 핫 키 복제 | 읽기 | 캐시 노드 하나에 몰리지 않음 | 무효화가 복잡해짐 |
| 요청 합치기 | 읽기 | 같은 요청이 DB로 한 번만 감 | 중간 계층 구현 필요 |
| lease / XFetch | 읽기(만료 순간) | 스탬피드 방지 | 잠깐 대기, 미리 갱신 비용 |
| warming | 읽기·쓰기(시작 시점) | 예고된 폭주를 처음부터 감당 | 미리 알아야 함, 비용 |

### 4. 책에서 말한 "미래"는 왔나: 자동 보정

리마인드: 책 205쪽은 지금 대부분의 데이터 시스템이 심하게 쏠린 워크로드를 자동으로 보정하지 못해서 쏠림을 줄이는 일은 애플리케이션 책임이라고 하고, 미래에는 시스템이 자동으로 감지하고 보정할 수 있을지도 모른다고 덧붙인다. 즉 책이 말한 "없는 기술"은 **DB가 스스로 핫스팟을 감지해서 부하를 나눠 주는 기능**이다. 이 절은 그 기능이 지금 어디까지 생겼는지 본다.

| 시스템 | 기능 | 동작 | 공식 문서가 밝힌 한계 |
| --- | --- | --- | --- |
| DynamoDB | adaptive capacity, split for heat | 뜨거운 파티션을 최근 트래픽 기준으로 쪼갠다 | 파티션 한도 읽기 3,000 / 쓰기 1,000 단위. 아이템 하나면 못 넘는다. 키 고정 + 정렬 키 증가는 쪼개지 않는다 |
| CockroachDB | load-based splitting | 기본 초당 2,500 질의를 넘는 range를 쪼갠다 | 키 하나면 쪼갤 지점이 없다(`popular key`) |
| TiDB | Load Base Split | 10초 연속 임계값(읽기 QPS 3,000 등) 초과 시 Region 분할 | 읽기 핫스팟 중심 |
| Spanner | load-based splitting | 뜨거운 split을 쪼개고 옮긴다 | `HOT_ROW`, `MOVING_HOT_SPOT`이면 사용자가 바꿔야 한다 |

- 책과 달라진 점: 책 212쪽 동적 파티셔닝은 크기 기준이었고, 지금은 부하 기준으로도 쪼갠다.
- 책이 아직 맞는 점: 쪼개는 단위가 키 범위라서 키 하나에 몰린 부하는 못 푼다. DynamoDB 가이드가 지금도 write sharding을 권한다.

### 5. 실제 사례

**Discord: Cassandra의 핫 파티션** (2023 공식 블로그)

- 채널 단위 파티셔닝에서 큰 서버의 채널 하나에 요청이 몰려 클러스터 전체가 느려졌다.
- API와 DB 사이에 Rust data services 계층을 두고, 요청 합치기와 채널 ID 기준 consistent hash 라우팅을 적용했다.
- 핫 파티션 문제는 크게 줄었지만 완전히 없어지지는 않았다고 밝힌다. 이후 ScyllaDB로 옮겼다.

**책의 사례: 트위터와 저스틴 비버** (Mashable 2010, 참고문헌 [14]). 2차 기사라서 세부 수치는 인용하지 않는다.

### 장 내용과의 연결

| 딥다이브 파트 | 책 위치 | 연결 |
| --- | --- | --- |
| 정의 | 201쪽, 205쪽 | 쏠림·핫스팟 정의, 해시로도 같은 키는 못 막음 |
| 키 설계 핫스팟 | 202~203쪽 | 타임스탬프 키 문제 (1번 발표와 겹침) |
| 쓰기 해결 | 205쪽 | 랜덤 접미사 = DynamoDB write sharding |
| 자동 보정 | 205쪽, 212쪽 | 크기 기준 → 부하 기준 분할 (4번 발표와 겹침) |
| 사례 | 214쪽 연쇄 장애 | Discord의 클러스터 전체 지연 |

## 남은 질문

- Facebook memcache 논문에서 핫 키를 복제하는 방식을 원문으로 확인해야 한다.
- Discord 블로그의 수치를 원문에서 확인해야 한다.
- Redis `HOTKEYS` 명령이 어느 버전부터 생겼는지 확인해야 한다.
- 국내 사례(배민, 카카오 등)의 1차 자료를 찾지 못했다.

## 참고 자료

- DDIA 6장 201~214쪽
- [DynamoDB burst and adaptive capacity](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/burst-adaptive-capacity.html)
- [DynamoDB split for heat (AWS Database Blog Part 2)](https://aws.amazon.com/blogs/database/part-2-scaling-dynamodb-how-partitions-hot-keys-and-split-for-heat-impact-performance)
- [DynamoDB write sharding](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/data-modeling-blocks.html)
- [DynamoDB write sharding: random / calculated suffixes](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-sharding.html)
- [DynamoDB partition key 설계 가이드](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-design.html)
- [DynamoDB Contributor Insights](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/contributorinsights_HowItWorks.html)
- [DynamoDB Diagnosing throttling](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/throttling-diagnosing-workflow.html)
- [DynamoDB warm throughput](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/warm-throughput.html)
- [DynamoDB on-demand pre-warming](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/pre-warming-on-demand-capacity-mode.html)
- [CockroachDB Load-Based Splitting](https://www.cockroachlabs.com/docs/v25.3/load-based-splitting)
- [CockroachDB Detect Hotspots](https://docs.cockroachlabs.com/docs/stable/detect-hotspots)
- [CockroachDB Key Visualizer](https://docs.cockroachlabs.com/docs/v26.1/ui-key-visualizer)
- [TiDB Load Base Split](https://docs.pingcap.com/tidb/dev/configure-load-base-split/)
- [Spanner hot split statistics](https://docs.cloud.google.com/spanner/docs/introspection/hot-split-statistics)
- [Spanner find hotspots](https://docs.cloud.google.com/spanner/docs/find-hotspots-in-database)
- [Spanner pre-splitting](https://docs.cloud.google.com/spanner/docs/pre-warm-database)
- [Bigtable Key Visualizer](https://docs.cloud.google.com/bigtable/docs/keyvis-overview)
- [Bigtable Hot tablets](https://docs.cloud.google.com/bigtable/docs/hot-tablets)
- [Redis CLI](https://redis.io/docs/latest/develop/tools/cli/)
- [Redis OBJECT FREQ](https://redis.io/docs/latest/commands/object-freq/)
- [Redis Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)
- [Redis Software observability guidance](https://redis.io/docs/latest/operate/rs/monitoring/observability/)
- [ElastiCache Well-Architected Performance Efficiency](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/PerformanceEfficiencyPillar.html)
- [ElastiCache monitoring and tuning 백서](https://docs.aws.amazon.com/whitepapers/latest/scale-performance-elasticache/monitoring-and-tuning.html)
- [Confluent Kafka Producer](https://docs.confluent.io/platform/current/clients/producer.html)
- [Apache Kafka Producer Configs](https://kafka.apache.org/37/configuration/producer-configs/)
- [Scaling Memcache at Facebook (NSDI 2013)](https://www.usenix.org/node/172909)
- [MIT 6.824 memcache FAQ](https://pdos.csail.mit.edu/6.824/papers/memcache-faq.txt)
- [Optimal Probabilistic Cache Stampede Prevention (VLDB 2015)](https://dblp.org/rec/journals/pvldb/VattaniCL15)
- [How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages)
- [InfoQ: Discord Cassandra → ScyllaDB](https://www.infoq.com/news/2023/06/discord-cassandra-scylladb/)
