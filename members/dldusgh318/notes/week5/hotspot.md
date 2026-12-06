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

쓰기 핫 키와 읽기 핫 키는 푸는 방법이 다르다. 책은 쓰기만 다룬다.

**3-1. 쓰기 핫 키**

1. **키 쪼개기(write sharding)** (책 205쪽): `post:777:likes:0` ~ `:N`에 나눠 쓰고 읽을 때 합친다. DynamoDB 가이드는 파티션 하나의 쓰기 한도가 초당 1,000 단위이므로 N을 "키당 초당 예상 쓰기 ÷ 1,000"으로 잡으라고 한다. 대가는 읽기 N배와 쪼갠 키 관리다.
2. **쓰기 모으기**: 메모리나 Redis `INCR`로 모았다가 몇 초마다 일괄 반영한다(일반적인 패턴). 대가는 반영 지연과 유실 위험이다.
3. **큐로 흡수**: Kafka가 폭주를 받아 두고 소비자가 일정 속도로 처리한다. 다만 Kafka 기본 파티셔너도 키를 murmur2로 해시해 같은 키를 같은 파티션으로 보내므로, 핫 키를 파티션 키로 쓰면 같은 문제가 생긴다.

**3-2. 읽기 핫 키 (책에 없는 부분)**

1. **캐시 + 로컬 캐시 2단**: Redis도 키 하나는 노드 하나에 있다. 핫 키만 앱 서버 메모리(Caffeine 등)에 한 번 더 둔다. 대가는 서버 간 값 불일치다.
2. **핫 키 복제**: 여러 캐시 서버에 복사해 나눠 읽는다. Facebook memcache(NSDI 2013) 관련 강의 노트로만 확인했고 논문 원문은 아직 읽지 않았다.
3. **요청 합치기(request coalescing)**: 같은 키에 동시에 온 요청 중 하나만 DB에 보내고 결과를 공유한다. Discord 사례(5절).
4. **캐시 스탬피드 방지**: lease(Facebook memcache)는 첫 클라이언트만 DB에 가게 한다. XFetch(Vattani 외, VLDB 2015)는 만료 전에 확률적으로 미리 갱신한다.
5. **warming**: 선착순 이벤트처럼 시간을 아는 폭주에 대비해 미리 준비한다. DynamoDB warm throughput(on-demand는 피크 24시간 전 권장, 올린 값은 못 낮춤), Spanner pre-splitting. 책 212쪽 사전 분할과 같은 생각이다.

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
