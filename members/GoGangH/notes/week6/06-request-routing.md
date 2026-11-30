---
type: note
author: GoGangH
created: 2026-11-30
status: draft
tags:
  - partitioning
  - request-routing
  - metadata
  - distributed-query
  - redis
  - mongodb
  - zookeeper
  - cassandra
---

# DDIA 6장 — 요청 라우팅과 분산 쿼리

## 이번에 답하려는 질문

- 파티셔닝된 데이터의 실제 저장 위치는 어떻게 찾는가?
- 요청을 올바른 노드로 전달하는 주체는 누구인가?
- 파티션의 위치가 변경되면 라우팅 정보는 어떻게 갱신되는가?
- 여러 파티션의 데이터가 필요한 질의는 어떻게 병렬 처리하는가?

## 한 줄 요약

분산 데이터베이스는 파티션 매핑으로 요청의 목적지를 결정하고, 위치 정보를 갱신하며, 여러 파티션에 걸친 질의는 분산 실행과 결과 병합으로 처리한다.

## 핵심 내용

### 1. 파티션 위치 탐색

파티셔닝은 저장 용량과 처리량을 여러 노드에 분산하기 위한 방법이다. 그러나 데이터가 분산되면 클라이언트는 어느 노드에 요청해야 하는지 알아야 한다. DDIA는 이를 서비스 디스커버리 문제와 연결한다.

```mermaid
flowchart LR
    K[Partition Key] --> P[Logical Partition]
    P -->|Partition Map| N[Physical Node]
```

파티션은 논리적인 데이터 분할 단위이며 노드는 이를 저장하는 물리적 또는 논리적 서버 인스턴스다. 하나의 노드가 여러 파티션을 담당할 수 있고, 복제를 사용하면 하나의 파티션이 여러 노드에 존재할 수도 있다.

| 방식 | 위치 탐색 | 특징 |
| --- | --- | --- |
| 범위 기반 | 키가 속하는 범위 탐색 | 범위 질의에 유리하지만 특정 범위에 부하가 집중될 수 있음 |
| 해시 기반 | 키의 해시값을 파티션에 매핑 | 고른 분산에 유리하지만 범위 질의가 여러 파티션에 걸칠 수 있음 |

고정 파티션 방식의 설명용 의사 코드:

```typescript
const partitionId = hash(key) % partitionCount;
const node = partitionMap[partitionId];
```

노드 수를 직접 나머지 연산에 사용하면 노드 수 변경 시 많은 키의 목적지가 바뀐다. 고정 파티션 방식에서는 파티션 ID를 유지하고 필요한 파티션의 배치만 변경할 수 있다. 데이터 이동 자체가 사라지는 것은 아니다.

### 2. 요청 라우팅의 세 가지 방식

```mermaid
flowchart TB
    subgraph A[노드 기반]
        C1[Client] --> N1[Node A]
        N1 -->|Forward| N2[Node B]
    end
    subgraph B[별도 라우터]
        C2[Client] --> R[Router]
        R --> N3[Node B]
    end
    subgraph C[스마트 클라이언트]
        C3[Client + Partition Map] --> N4[Node B]
    end
```

| 방식 | 특징 | 장점 | 단점 |
| --- | --- | --- | --- |
| 노드 기반 | 요청을 받은 노드가 담당 노드에 전달 | 클라이언트가 단순함 | 추가 전달 비용 |
| 별도 라우터 | 라우터가 목적지를 판단 | 라우팅 로직을 중앙화하기 쉬움 | 추가 홉 및 라우터 운영 비용 |
| 파티션 인식 클라이언트 | 클라이언트가 직접 목적지를 선택 | 정상 경로의 추가 전달 감소 | 클라이언트의 토폴로지 관리 부담 |

일반 로드밸런서는 주로 요청을 여러 서버에 분산하지만, 파티션 인식 라우팅은 데이터의 소유 위치까지 고려해야 한다. 두 역할을 함께 수행하는 시스템도 있다.

### 3. 메타데이터 관리

라우팅에 필요한 정보는 키 범위 또는 슬롯, 담당 노드, 복제본 및 리더 정보, 버전 등이다. 구체적인 필드는 시스템마다 다르다.

위치 정보를 매 요청마다 원격 조회하면 지연과 부하가 증가하므로 라우터나 클라이언트에 캐싱할 수 있다. 문제는 파티션 이동이나 장애 조치 이후 캐시가 오래될 수 있다는 것이다.

```mermaid
sequenceDiagram
    participant C as Router or Client
    participant A as Old Owner
    participant M as Metadata Service
    participant B as New Owner
    C->>A: Request using old map
    A-->>C: Reject or redirect
    C->>M: Refresh metadata
    M-->>C: New partition map
    C->>B: Retry if safe
    B-->>C: Result
```

위 도식은 일반적인 설명용 모델이다. 실제 시스템은 알림, 주기적 갱신, 리다이렉션 등을 다르게 조합한다. 잘못된 노드가 쓰기를 수락하지 않도록 소유권 검증도 필요하다. 응답이 유실된 쓰기의 무조건적인 재시도는 중복 실행을 초래할 수 있으므로 멱등성 등 별도 대책이 필요하다.

#### 3.1 MongoDB: 별도 라우팅 계층

- Config Server가 샤딩 메타데이터를 관리하고 mongos는 이를 캐싱한다.
- mongos가 질의 조건과 샤드 키를 바탕으로 대상 샤드를 결정한다.
- 애플리케이션은 mongos를 통해 접근하며, 여러 샤드의 결과는 병합된다.

```mermaid
flowchart LR
    C[Application] --> R[mongos]
    M[Config Server] -.->|Metadata| R
    R --> S1[Shard A]
    R --> S2[Shard B]
```

#### 3.2 Redis Cluster: 클라이언트 기반 라우팅

Redis Cluster의 슬롯 수는 16384개로 고정된다. 일반 키의 슬롯은 `CRC16(key) % 16384`로 결정되며, 해시 태그를 사용하면 지정된 부분을 해싱한다.

노드 간 클러스터 버스에서 상태를 교환하고, 클라이언트는 슬롯과 노드의 매핑을 캐싱할 수 있다. Redis 노드는 다른 노드로 요청을 프록시하지 않고 리다이렉션 응답을 제공한다.

| 응답 | 의미 | 클라이언트 행동 |
| --- | --- | --- |
| MOVED | 현재 슬롯 담당 노드가 다른 곳임 | 매핑을 갱신하거나 토폴로지를 새로 조회하고 재요청 |
| ASK | 마이그레이션 중 해당 요청만 다른 노드로 보내야 함 | 기존 슬롯 매핑 유지, 대상 노드에 ASKING 후 요청 |

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Node A
    participant B as Node B
    C->>A: GET key
    A-->>C: MOVED slot Node B
    Note over C: Refresh slot map
    C->>B: GET key
    B-->>C: Value
```

중앙 메타데이터 관리와 분산 상태 교환 중 어느 방식이 항상 우월한 것은 아니다. 중앙 관리 방식은 권위 있는 위치 정보를 제공하기 쉽고, 분산 방식은 별도의 메타데이터 서비스를 두지 않을 수 있지만 상태 전파 및 충돌 해결이 필요하다. 중앙 서비스도 복제해 구성할 수 있다.

#### 3.3 ZooKeeper: 메타데이터 변경 알림

ZooKeeper는 파티션과 담당 노드의 매핑 같은 메타데이터를 저장하고 변경 사실을 알리는 데 활용할 수 있다. 실제 데이터 요청을 라우팅하는 주체는 ZooKeeper가 아니라 이 정보를 이용하는 라우터 또는 클라이언트다.

1. 라우터가 ZooKeeper의 znode에서 파티션 매핑을 읽고 Watch를 등록한다.
2. 파티션 배치가 변경되면 관리 주체가 znode를 갱신한다.
3. Watch 알림을 받은 라우터는 최신 매핑을 다시 읽어 로컬 캐시를 갱신한다.

일반 Watch는 일회성이므로 다시 등록해야 하며, 알림은 변경된 데이터 자체가 아니라 다시 조회해야 한다는 신호다. ZooKeeper 3.6부터는 Persistent Watch도 지원한다. 연결이 끊겼다가 복구되면 최신 상태를 다시 확인할 필요가 있다.

#### 3.4 Cassandra: Gossip 기반 분산 상태 공유

Cassandra 5.0까지는 각 노드가 Gossip을 통해 다른 노드와 주기적으로 상태 정보를 교환한다. 노드의 생존 여부를 판단하는 데 필요한 정보, 클러스터 구성원, 토큰 소유권, 스키마 버전 등이 전파되며 노드별 정보는 일시적으로 다를 수 있다.

클라이언트 요청을 받은 노드는 Coordinator 역할을 수행한다. 파티션 키에서 토큰을 계산하고 토큰 배치와 복제 전략을 이용해 대상 복제본으로 읽기·쓰기 요청을 전달한다. 토큰 인식 드라이버는 적절한 복제본을 Coordinator로 선택해 추가 전달을 줄일 수 있다.

버전별로 구분하면 Cassandra 6.0 계열에서는 CEP-21의 TCM(Transactional Cluster Metadata)이 도입되어 CMS(Cluster Metadata Service)가 스키마, 클러스터 토폴로지, 데이터 배치 등 핵심 메타데이터 변경을 순서가 보장된 로그로 관리한다. Gossip은 생존 여부 감지 등 일시적인 상태 공유에 계속 쓰인다. CMS가 일반 데이터 요청의 중앙 라우터가 되는 것은 아니다.

### 4. 분산 쿼리와 병렬 질의

#### 4.1 Targeted Query와 Scatter-Gather

샤드 키가 `user_id`라고 가정한다. 다음은 이해를 위한 SQL 예시이며 MongoDB 실제 문법은 아니다.

```sql
SELECT * FROM orders WHERE user_id = 150;
SELECT * FROM orders WHERE status = 'COMPLETED';
```

첫 번째 질의는 해당 키의 파티션으로 직접 보낼 수 있다. 두 번째 질의는 다른 위치 정보가 없다면 모든 파티션을 조회해야 한다. MongoDB의 mongos도 질의 조건에 따라 일부 샤드만 대상으로 하거나 전체 샤드에 질의를 전송한다.

#### 4.2 부분 집계와 결과 병합

```sql
SELECT SUM(amount) FROM orders WHERE status = 'COMPLETED';
```

```mermaid
flowchart TB
    C[Query Coordinator] --> A[Shard A]
    C --> B[Shard B]
    C --> D[Shard C]
    A -->|Partial SUM 100| M[Final Aggregation]
    B -->|Partial SUM 200| M
    D -->|Partial SUM 300| M
    M --> R[Result 600]
```

각 샤드가 필터링과 부분 집계를 수행하고 중간 결과만 전송하면 네트워크 사용량을 줄일 수 있다. 예시는 동일한 논리적 데이터가 중복 집계되지 않는다고 가정한다.

AVG는 각 샤드의 평균을 단순 평균하면 안 된다. 샤드별 데이터 수가 다를 수 있으므로 SUM과 COUNT를 각각 모은 뒤 전체 SUM / 전체 COUNT를 계산한다. SQL AVG에서는 NULL이 아닌 값의 개수를 사용한다.

#### 4.3 MPP와 복잡한 질의

MPP(Massively Parallel Processing)는 질의를 여러 단계로 분해하고 여러 노드의 계산 자원을 이용하는 구조다. 단순 요청 분산과 결과 수집뿐 아니라 실행 단계 사이의 데이터 교환도 가능하다.

Trino에서는 Coordinator가 질의를 계획하고, Worker에서 실행하는 Task들을 여러 Stage로 조직한다. Worker는 중간 데이터를 Exchange를 통해 전달한다. 조인 키로 데이터가 함께 배치되지 않았다면 재분배(Shuffle)가 필요할 수 있다.

병렬 처리라고 해서 노드 수에 비례하여 항상 빨라지는 것은 아니다. 가장 느린 작업의 응답 시간, 데이터 편향, 네트워크 전송과 결과 병합 비용이 성능을 제한한다.

#### 4.4 OLTP의 요청 라우팅과 OLAP의 병렬 질의

| 구분 | OLTP | OLAP |
| --- | --- | --- |
| 주요 목적 | 개별 레코드 조회·수정, 트랜잭션 | 대량 데이터 분석, 집계 및 조인 |
| 처리 방식 | 파티션 키를 이용해 필요한 파티션으로 라우팅 | 질의를 여러 작업으로 나눠 다수 노드에서 병렬 실행 |
| 성능 목표 | 작은 요청의 낮은 지연 시간과 높은 처리량 | 대규모 질의의 실행 시간 단축 |
| 예시 | 특정 사용자의 주문 조회 | 전체 사용자의 월별 주문 금액 집계 |

OLTP는 가능한 한 접근 범위를 좁히는 것이 중요하고, OLAP는 필요한 데이터에 대해 병렬 실행 자원을 효과적으로 활용하는 것이 중요하다. 다만 OLTP도 여러 파티션에 접근할 수 있고, OLAP도 파티션 가지치기(Partition Pruning)를 이용해 불필요한 데이터 탐색을 줄인다.

### 5. 결론

- 위치 탐색: 키에서 논리적 파티션을 찾고 현재 담당 노드를 결정한다.
- 라우팅 계층: 위치를 판단하는 책임을 노드, 별도 라우터, 클라이언트 중 어디에 둘지 선택한다.
- 메타데이터: 위치 변경 시 오래된 정보를 검출하고 갱신한다.
- 병렬 질의: 필요한 파티션만 선택하고, 여러 파티션이 필요하면 작업을 분산한 뒤 결과를 병합한다.

## 남은 질문

<details>
<summary>메타데이터 서비스의 정족수가 유실되면 기존 요청과 새로운 파티션 배치는 각각 어떻게 영향을 받는가?</summary>

**답변:** 기존 파티션 배치가 유효하고 데이터 노드가 정상이라면, 라우터가 캐싱한 매핑으로 기존 읽기·쓰기를 계속 처리할 수도 있다. 하지만 정족수가 필요한 새로운 배치 변경은 합의할 수 없으므로 중단된다. 캐시가 오래되었거나 권위 있는 메타데이터 확인이 필요한 요청도 실패할 수 있다.

예를 들어 MongoDB는 Config Server Replica Set이 Primary를 선출하지 못하면 메타데이터가 읽기 전용이 된다. 기존 샤드에 대한 읽기·쓰기는 가능할 수 있지만 청크 이동이나 분할은 중단된다. 모든 Config Server에 접근할 수 없으면 클러스터 자체가 동작하지 않을 수도 있다.

참고: [MongoDB — Config Server Availability](https://www.mongodb.com/docs/manual/core/sharded-cluster-config-servers/#config-server-availability)

</details>

<details>
<summary>파티션 이동 중 쓰기 요청의 응답이 유실되면 중복 실행을 어떻게 방지할 수 있는가?</summary>

**답변:** 클라이언트가 응답을 받지 못했더라도 기존 노드에서 쓰기가 이미 성공했을 수 있다. 예를 들어 잔액을 100 증가시키는 요청을 새 소유 노드에 그대로 재시도하면 잔액이 두 번 증가할 수 있다.

요청마다 고유한 멱등성 키(Idempotency Key)를 부여하고, 서버에서 처리 기록과 실제 변경을 원자적으로 저장한다. 파티션 이동 시 이 처리 기록도 함께 이전하거나 일관된 저장소에서 조회할 수 있어야 한다. 동일한 키가 다시 들어오면 쓰기를 재실행하지 않고 기존 처리 결과를 반환한다.

또한 파티션 소유권 버전 등을 검증해 오래된 소유자가 새 쓰기를 수락하는 것을 막아야 한다. 소유권 검증과 중복 실행 방지는 서로 다른 문제다.

</details>

<details>
<summary>샤드 키로 함께 배치된 조인과 Shuffle이 필요한 조인의 비용은 얼마나 다른가?</summary>

**답변:** 조인 키가 같은 데이터가 동일 노드에 함께 배치되어 있고 실행기가 이를 이용할 수 있다면, 각 노드에서 로컬 조인을 수행하고 필요한 결과만 모을 수 있다. 반대로 데이터가 다른 키로 분산되어 있다면 조인에 필요한 행을 조인 키 기준으로 다시 분배해야 할 수 있다.

예를 들어 두 테이블의 필터링 후 중간 데이터가 각각 10 GB, 20 GB라면 양쪽을 모두 Shuffle하는 계획은 최대 약 30 GB의 중간 데이터 재분배를 유발할 수 있다. 실제 네트워크 전송량은 로컬에 남는 데이터, 압축, 필터링 등의 영향을 받는다. 로컬 조인은 입력 데이터를 조인 목적으로 재분배하는 비용을 피할 수 있다.

정확한 성능 차이는 데이터 크기, 편향, 네트워크 대역폭, 메모리, 조인 알고리즘에 따라 달라진다. 작은 테이블을 각 노드에 복제하는 Broadcast Join이 더 유리할 수도 있다.

</details>

## 참고 자료

- Martin Kleppmann, Designing Data-Intensive Applications, 1판 6장 Partitioning — Request Routing, Parallel Query Execution.
- [MongoDB — Routing with mongos](https://www.mongodb.com/docs/manual/core/sharded-cluster-query-router/)
- [Redis — Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)
- [ZooKeeper — Watches](https://zookeeper.apache.org/doc/current/zookeeperProgrammers.html#ch_zkWatches)
- [Apache Cassandra 5.0 — Dynamo architecture](https://cassandra.apache.org/doc/5.0/cassandra/architecture/dynamo.html)
- [Apache Cassandra — CEP-21: Transactional Cluster Metadata](https://cwiki.apache.org/confluence/spaces/CASSANDRA/pages/217391203/CEP-21%2BTransactional%2BCluster%2BMetadata)
- [Trino — Concepts](https://trino.io/docs/current/overview/concepts.html)
