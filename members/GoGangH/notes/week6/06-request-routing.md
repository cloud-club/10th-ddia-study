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

이 문서의 데이터 노드·Worker 수, 슬롯 배치, 데이터 건수, 실행 시간 및 실행 단계는 원리를 설명하기 위한 가정이다. 실제 벤치마크나 특정 제품의 정확한 실행 계획을 나타내지 않으며, 복제본·장애 처리 등은 필요에 따라 생략한다.

### 1. 파티션 위치 탐색

파티셔닝은 저장 용량과 처리량을 여러 노드에 분산하기 위한 방법이다. 그러나 데이터가 분산되면 클라이언트는 어느 노드에 요청해야 하는지 알아야 한다. DDIA는 이를 서비스 디스커버리 문제와 연결한다.

```mermaid
flowchart LR
    K[Partition Key: 150] --> P[Logical Partition P1]
    P -->|Partition Map| M[Placement lookup]
    M -.-> A[Node A: P0]
    M -->|Target| B[Node B: P1]
    M -.-> C[Node C: P2]
```

파티션은 논리적인 데이터 분할 단위이며 노드는 이를 저장하는 물리적 또는 논리적 서버 인스턴스다. 하나의 노드가 여러 파티션을 담당할 수 있고, 복제를 사용하면 하나의 파티션이 여러 노드에 존재할 수도 있다.

| 방식      | 위치 탐색                   | 특징                                                          |
| --------- | --------------------------- | ------------------------------------------------------------- |
| 범위 기반 | 키가 속하는 범위 탐색       | 범위 질의에 유리하지만 특정 범위에 부하가 집중될 수 있음      |
| 해시 기반 | 키의 해시값을 파티션에 매핑 | 고른 분산에 유리하지만 범위 질의가 여러 파티션에 걸칠 수 있음 |

고정 파티션 방식의 설명용 의사 코드:

```typescript
const partitionId = hash(key) % partitionCount;
const node = partitionMap[partitionId];
```

노드 수를 직접 나머지 연산에 사용하면 노드 수 변경 시 많은 키의 목적지가 바뀐다. 고정 파티션 방식에서는 파티션 ID를 유지하고 필요한 파티션의 배치만 변경할 수 있다. 데이터 이동 자체가 사라지는 것은 아니다.

#### 1.1 파티셔닝, 리밸런싱, 요청 라우팅의 관계

| 구분        | 해결하려는 문제                            | 결정하는 정보                  |
| ----------- | ------------------------------------------ | ------------------------------ |
| 파티셔닝    | 데이터를 어떤 논리적 단위로 나눌 것인가?   | Key → Partition                |
| 리밸런싱    | 분할된 데이터를 어느 노드에 배치할 것인가? | Partition → Node               |
| 요청 라우팅 | 지금 이 요청을 어느 노드에 보낼 것인가?    | 현재 파티셔닝 규칙과 배치 정보 |

고정 파티션 방식에서 Node B의 부하를 줄이기 위해 P1을 Node B에서 Node C로 이동한다고 가정한다. 키 150은 이동 전후 모두 P1에 속하지만, P1을 담당하는 물리 노드는 바뀐다. P1의 데이터는 물리적으로 이동하더라도 새로운 논리 파티션으로 재분류되지는 않는다. 반면 파티션 분할이나 파티셔닝 규칙 자체를 바꾸는 작업은 논리적 파티션의 경계 또는 키 매핑도 변경할 수 있다.

```mermaid
flowchart TB
    subgraph Before[리밸런싱 전]
        K1[Key 150] --> P1[Partition P1] --> B1[Node B: P1]
        A1[Node A: P0] ~~~ B1
        B1 ~~~ C1[Node C: P2]
    end
    subgraph After[리밸런싱 후]
        K2[Key 150] --> P2[Partition P1] --> C2[Node C: P1, P2]
        A2[Node A: P0] ~~~ B2[Node B: 다른 데이터 또는 여유 공간]
        B2 ~~~ C2
    end
    B1 -->|P1 데이터 이동 및 소유권 변경| C2
```

결국 리밸런싱이 완료되면 요청 라우팅 주체도 새로운 Partition Map을 사용해야 한다.

### 2. 요청 라우팅의 세 가지 방식

```mermaid
flowchart TB
    subgraph A[노드 기반]
        C1[Backend App] --> D1[DB Driver]
        D1 --> N1[Node A: Storage + Coordinator]
        N1 -.->|Forward if needed| N2[Node B: Storage]
        N1 -->|Target request| N3[Node C: Storage]
    end
    subgraph B[별도 라우터]
        C2[Backend App] --> D2[DB Driver]
        D2 --> R[Router + Metadata Cache]
        M[Metadata Service] -.-> R
        R -.-> N4[Node A: Storage]
        R -.-> N5[Node B: Storage]
        R -->|Target request| N6[Node C: Storage]
    end
    subgraph C[스마트 클라이언트]
        C3[Backend App] --> D3[Cluster-aware Driver + Partition Map]
        D3 -.-> N7[Node A: Storage]
        D3 -.-> N8[Node B: Storage]
        D3 -->|Direct request| N9[Node C: Storage]
    end
```

| 방식                   | 특징                                | 장점                          | 단점                            |
| ---------------------- | ----------------------------------- | ----------------------------- | ------------------------------- |
| 노드 기반              | 요청을 받은 노드가 담당 노드에 전달 | 클라이언트가 단순함           | 추가 전달 비용                  |
| 별도 라우터            | 라우터가 목적지를 판단              | 라우팅 로직을 중앙화하기 쉬움 | 추가 홉 및 라우터 운영 비용     |
| 파티션 인식 클라이언트 | 클라이언트가 직접 목적지를 선택     | 정상 경로의 추가 전달 감소    | 클라이언트의 토폴로지 관리 부담 |

일반 로드밸런서는 주로 요청을 여러 서버에 분산하지만, 파티션 인식 라우팅은 데이터의 소유 위치까지 고려해야 한다. 두 역할을 함께 수행하는 시스템도 있다.

그림은 세 개의 데이터 저장 노드를 기준으로 비교한다. 점선은 다른 대상도 선택할 수 있거나 별도의 제어 통신을 의미하며, 복제본은 단순화를 위해 생략한다.

#### 2.1 각 노드는 어떤 Partition Map을 가지고 있는가?

노드 기반 라우팅에서는 Node A가 유일한 매핑 관리자가 아니라 요청을 처음 받은 노드일 뿐이다. 시스템에 따라 각 노드가 전체 배치 정보의 복사본을 유지하거나 필요한 정보를 조회·캐싱한다.

| 구분                        | Node A           | Node B           | Node C           |
| --------------------------- | ---------------- | ---------------- | ---------------- |
| 클러스터 Partition Map 예시 | P0→A, P1→B, P2→C | P0→A, P1→B, P2→C | P0→A, P1→B, P2→C |
| 실제 로컬 저장 데이터       | P0               | P1               | P2               |
| 로컬 인덱스                 | P0 내부 위치     | P1 내부 위치     | P2 내부 위치     |

Node A는 P1을 저장하지 않아도 Node B가 담당한다는 사실을 알 수 있다. **매핑의 복사본을 갖는 것과 파티션 소유권 변경을 결정하는 권한은 별개다.** 변경 권한은 메타데이터 서비스의 합의나 분산 노드 간 제어 프로토콜 등 시스템의 설계에 따라 결정된다.

#### 2.2 라우터는 실제로 어디에 배포하는가?

라우터는 물리 장비가 아니라 데이터 위치를 판단하는 소프트웨어 역할이다. MongoDB의 `mongos`가 대표적이다.

```mermaid
flowchart TB
    U[Browser] --> LB[HTTP Load Balancer]
    LB --> APP1[NestJS App + MongoDB Driver]
    LB --> APP2[NestJS App + MongoDB Driver]
    subgraph Dedicated[별도 라우터 인스턴스]
        R1[mongos A]
        R2[mongos B]
    end
    APP1 --> R1
    APP2 --> R2
    META[Config Server Replica Set] -.-> R1
    META -.-> R2
    R1 --> SA[Shard A: mongod]
    R1 --> SB[Shard B: mongod]
    R1 --> SC[Shard C: mongod]
    R2 --> SA
    R2 --> SB
    R2 --> SC
```

별도 EC2 인스턴스나 Kubernetes Deployment에 라우터를 배포하면 애플리케이션과 독립적으로 확장할 수 있다. 반대로 백엔드와 같은 머신 또는 Pod에 별도 프로세스·컨테이너로 배포할 수도 있다.

```mermaid
flowchart TB
    U[Browser] --> LB[HTTP Load Balancer]
    subgraph H1[Backend Instance A]
        A1[NestJS App] --> D1[MongoDB Driver] --> R1[mongos Process]
    end
    subgraph H2[Backend Instance B]
        A2[NestJS App] --> D2[MongoDB Driver] --> R2[mongos Process]
    end
    LB --> A1
    LB --> A2
    META[Config Server Replica Set] -.-> R1
    META -.-> R2
    R1 --> SA[Shard A: mongod]
    R1 --> SB[Shard B: mongod]
    R1 --> SC[Shard C: mongod]
    R2 --> SA
    R2 --> SB
    R2 --> SC
```

MongoDB에서 각 Shard는 실제로 Replica Set이므로 그림에서 표현하는 세 개의 저장 단위는 세 논리 샤드이며, 내부 복제본은 생략했다. Config Server Replica Set은 별도의 메타데이터 계층으로 표시한다. 일반적인 배포에서는 백엔드와 `mongos`가 같은 머신을 사용하더라도 서로 다른 프로세스다.

| 구분                      | HTTP Load Balancer (예: ALB) | MongoDB mongos          |
| ------------------------- | ---------------------------- | ----------------------- |
| 목적                      | 백엔드 요청 부하 분산        | 올바른 데이터 샤드 선택 |
| 프로토콜                  | HTTP/HTTPS                   | MongoDB Wire Protocol   |
| 샤드 키 및 배치 정보 사용 | X                            | O                       |
| 분산 질의의 결과 병합     | X                            | O                       |

#### 2.3 스마트 클라이언트는 브라우저인가, 백엔드인가?

웹 서비스에서는 보통 DB에 연결하는 백엔드 내부의 드라이버나 라이브러리를 의미한다. NestJS는 브라우저 입장에서는 서버지만 Redis 입장에서는 클라이언트다.

| 통신    | Client              | Server      |
| ------- | ------------------- | ----------- |
| HTTP    | 웹 브라우저         | NestJS API  |
| Redis   | 백엔드 내부 ioredis | Redis 노드  |
| DB 내부 | Coordinator         | 대상 복제본 |

브라우저는 일반적인 DB TCP 프로토콜에 직접 접근할 수 없으며, DB 인증 정보와 내부 네트워크 노출, 사용자별 권한 및 연결 관리 문제도 있다. 따라서 보통 브라우저는 HTTP API만 호출한다. 별도의 HTTP 기반 DB API나 전용 SDK가 일부 라우팅 정보를 관리하는 구조는 예외적으로 가능하다.

### 3. 메타데이터 관리

라우팅에 필요한 정보는 키 범위 또는 슬롯, 담당 노드, 복제본 및 리더 정보, 버전 등이다. 구체적인 필드는 시스템마다 다르다.

위치 정보를 매 요청마다 원격 조회하면 지연과 부하가 증가하므로 라우터나 클라이언트에 캐싱할 수 있다. 문제는 파티션 이동이나 장애 조치 이후 캐시가 오래될 수 있다는 것이다.

메타데이터 원본 관리 주체는 배치 변경을 결정하거나 확정된 버전을 관리한다. 캐싱 주체는 그 정보를 복제해 빠르게 요청을 처리한다. 예를 들어 MongoDB에서는 Config Server가 원본 메타데이터를 저장하고 `mongos`가 캐싱한다. 분산형 시스템에서는 별도 서비스 없이 노드들이 배치 정보를 공유할 수도 있다.

**예시: P1의 담당 노드가 A에서 C로 변경되는 과정**

1. 정상 상태: 원본과 캐시가 모두 `P1 → A`를 가리킨다.
2. 오래된 상태: 데이터 이동과 소유권 변경 후 원본은 `P1 → C`지만 캐시는 여전히 A를 가리킨다. 이전 소유자는 요청을 거부하거나 리다이렉션할 수 있다.
3. 갱신 상태: 라우터가 최신 매핑을 확인하고 캐시를 `P1 → C`로 갱신한 뒤 안전하게 재시도한다.

```mermaid
flowchart TB
    subgraph S1[1. 정상 메타데이터]
        M1[원본 P1=A] -.-> R1[라우터 캐시 P1=A]
        R1 -->|요청| A1[Node A: P1]
        B1[Node B: P2] ~~~ C1[Node C: P3]
    end
    subgraph S2[2. 이동 후 오래된 메타데이터]
        M2[원본 P1=C] -.->|아직 미반영| R2[라우터 캐시 P1=A]
        R2 -->|잘못된 요청| A2[Node A: 이전 소유자]
        A2 -->|거부 또는 리다이렉션| R2
        B2[Node B: P2] ~~~ C2[Node C: P1, P3]
    end
    subgraph S3[3. 갱신 후 정상 라우팅]
        M3[원본 P1=C] -.->|재조회 및 캐시 갱신| R3[라우터 캐시 P1=C]
        A3[Node A: 이전 소유자] ~~~ B3[Node B: P2]
        R3 -->|정상 요청| C3[Node C: P1, P3]
    end
    A1 -.->|P1 이동 및 소유권 변경| C2
    R2 -.->|갱신| R3
```

다음 시퀀스는 위 문제를 해결하는 일반적인 재시도 흐름이며, 예시 목적지는 Node B로 설정했다.

```mermaid
sequenceDiagram
    participant C as Backend DB Driver or Router
    participant A as Node A - Old Owner
    participant M as Metadata Service
    participant B as Node B - New Owner
    participant D as Node C - Other Storage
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
    U[Browser] --> C[Backend Application]
    C --> D[MongoDB Driver]
    D --> R[mongos + Metadata Cache]
    M[Config Server Replica Set] -.->|Metadata| R
    R --> S1[Shard A: mongod]
    R --> S2[Shard B: mongod]
    R --> S3[Shard C: mongod]
```

**Mongoose를 사용하면 자동으로 라우팅되는가?**

Mongoose는 Node.js의 ODM(Object Document Mapper)으로 스키마, 모델, 유효성 검사, 질의 생성 등을 담당한다. 내부 MongoDB Node.js Driver가 연결과 서버 선택을 담당하고, 샤딩 환경에서 실제 데이터 위치를 판단하는 것은 `mongos`다.

```typescript
import mongoose from "mongoose";

// mongoUri는 mongos 주소 또는 관리형 클러스터 접속 URI
await mongoose.connect(process.env.MONGODB_URI!);

const orderSchema = new mongoose.Schema({
  user_id: Number,
  amount: Number,
});
const Order = mongoose.model("Order", orderSchema);

const orders = await Order.find({ user_id: 150 }).lean();
```

`orders` 컬렉션이 이미 `user_id`를 기준으로 샤딩되어 있다고 가정한다. Mongoose는 질의를 만들고 드라이버를 통해 `mongos`에 전송한다. `mongos`는 샤드 키와 캐시된 배치 정보로 대상 샤드를 선택한다. 샤드 키를 이용할 수 없는 질의는 여러 샤드로 전송될 수 있다.

| 구성 요소              | 책임                          |
| ---------------------- | ----------------------------- |
| Mongoose               | 모델·스키마·ODM 질의          |
| MongoDB Node.js Driver | 연결 풀, 프로토콜, 서버 선택  |
| mongos                 | 샤드 선택 및 결과 병합        |
| Config Server          | 샤딩 메타데이터 관리          |
| mongod                 | 실제 데이터 저장 및 질의 실행 |

예를 들어 애플리케이션 환경 변수의 URI가 `mongodb://mongos-a:27017,mongos-b:27017/shop`이면 드라이버는 라우터에 연결한다. Mongoose를 설치하거나 `mongoose.connect()`를 호출한다고 단일 DB가 자동으로 샤딩되는 것은 아니다. 샤딩 구성과 샤드 키는 DB 측에서 별도로 설정해야 한다.

#### 3.2 Redis Cluster: 클라이언트 기반 라우팅

Redis Cluster의 슬롯 수는 16384개로 고정된다. 일반 키의 슬롯은 `CRC16(key) % 16384`로 결정되며, 해시 태그를 사용하면 지정된 부분을 해싱한다.

노드 간 클러스터 버스에서 상태를 교환하고, 클라이언트는 슬롯과 노드의 매핑을 캐싱할 수 있다. Redis 노드는 다른 노드로 요청을 프록시하지 않고 리다이렉션 응답을 제공한다.

**초기 연결과 Partition Map 저장 과정**

```typescript
import Redis from "ioredis";

const redis = new Redis.Cluster([
  { host: "redis-a", port: 6379 },
  { host: "redis-b", port: 6379 },
  { host: "redis-c", port: 6379 },
]);

await redis.set("user:123", "hello");
const value = await redis.get("user:123");
```

1. 백엔드 시작 시 드라이버가 등록된 초기 접속 노드 중 하나에 연결한다. 초기 주소 목록 자체가 전체 슬롯 배치 정보는 아니다.
2. 드라이버가 해당 노드에 `CLUSTER SHARDS` 또는 기존 `CLUSTER SLOTS`를 요청해 슬롯 범위와 노드 주소를 조회한다. 사용 명령은 라이브러리 버전에 따라 다르다.
3. 드라이버가 조회한 매핑을 백엔드 프로세스 메모리에 보관한다. 요청 시 키의 CRC16 해시 슬롯을 계산하고 매핑을 참조해 대상 노드로 Redis TCP 명령을 전송한다.
4. 슬롯 이동 또는 장애 조치 시 `MOVED` 등을 통해 배치 변경을 감지하고, 슬롯 하나 또는 전체 맵을 갱신한다.

| 슬롯 범위 (예시) | 담당 노드    |
| ---------------- | ------------ |
| 0 ~ 5460         | redis-a:6379 |
| 5461 ~ 10922     | redis-b:6379 |
| 10923 ~ 16383    | redis-c:6379 |

```mermaid
flowchart TB
    U[Browser] --> A[NestJS Backend App]
    A --> D[ioredis Cluster Driver + In-memory Slot Map]
    D -.->|Bootstrap and refresh| R1[Redis A: Slots 0-5460]
    D -.-> R2[Redis B: Slots 5461-10922]
    D -->|Example target slot 12893| R3[Redis C: Slots 10923-16383]
    R1 <-.->|Cluster Bus| R2
    R2 <-.->|Cluster Bus| R3
    R3 <-.->|Cluster Bus| R1
```

개발자가 직접 슬롯 맵을 구현할 필요는 없다. 드라이버가 이를 관리하고, 노드들도 자체 슬롯 소유권 정보를 관리해 잘못된 목적지로 온 요청을 검증한다.

**클라이언트 메모리가 너무 커지지는 않을까?**

Partition Map은 실제 Redis 키의 목록이 아니라 슬롯의 위치 정보다. 키가 1억 개에서 10억 개로 증가하더라도 Redis Cluster 슬롯 수는 16,384개로 고정된다. 슬롯당 4바이트의 노드 ID만 저장한다고 가정한 설명용 배열은 `16,384 × 4 = 65,536 bytes = 64 KiB` 정도다. 실제 라이브러리에서는 노드 주소, 객체, 복제본, 연결 등 추가 메모리가 사용된다.

| 비용          | 설명                                   |
| ------------- | -------------------------------------- |
| 메모리        | 클라이언트별 배치 정보의 중복 보관     |
| 정합성·갱신   | 리밸런싱 후 오래된 매핑 탐지 및 재조회 |
| 연결 관리     | 여러 노드와의 TCP 연결 및 연결 풀 관리 |
| 구현·유지보수 | 리다이렉션, 장애 조치, 재시도 지원     |

메모리도 고려해야 하지만 그 외 비용도 중요하다. 스마트 클라이언트는 라우터를 없애는 대신 라우팅 책임을 드라이버로 옮기는 방식이다.

| 응답  | 의미                                              | 클라이언트 행동                                   |
| ----- | ------------------------------------------------- | ------------------------------------------------- |
| MOVED | 현재 슬롯 담당 노드가 다른 곳임                   | 매핑을 갱신하거나 토폴로지를 새로 조회하고 재요청 |
| ASK   | 마이그레이션 중 해당 요청만 다른 노드로 보내야 함 | 기존 슬롯 매핑 유지, 대상 노드에 ASKING 후 요청   |

```mermaid
sequenceDiagram
    participant C as Backend ioredis Driver
    participant A as Node A
    participant B as Node B
    participant D as Node C
    C->>A: GET key
    A-->>C: MOVED slot Node B
    Note over C: Refresh slot map
    C->>B: GET key
    B-->>C: Value
```

MOVED는 요청한 키가 없다는 의미가 아니라 해당 슬롯의 소유자가 다른 노드라는 리다이렉션이다. 올바른 소유 노드에 없는 키를 GET하면 일반적인 nil 응답을 받을 수 있다.

**ASK: 슬롯은 A가 소유하지만 일부 키만 C로 이동한 상태**

동일한 슬롯 S에 속한 Key 1~4를 A에서 C로 이동한다고 가정한다. Redis에서는 동일한 Hash Tag를 이용해 같은 슬롯에 속하는 테스트 키를 구성할 수 있다. 이 시점에 Key 1, 2만 C로 이동했고 Key 3, 4는 아직 A에 남아 있다. 슬롯의 공식 소유자는 여전히 A다.

```mermaid
flowchart TB
    D[Backend Driver: slot S maps to A] -->|기본 요청| A[Node A: MIGRATING / Key 3, Key 4]
    A -->|Key 1, 2는 이미 이동| C[Node C: IMPORTING / Key 1, Key 2]
    B[Node B: 다른 슬롯] ~~~ C
    A -.->|소스에 없는 키는 ASK| D
    D -.->|ASKING 후 이번 요청만| C
```

- `GET Key 3`은 A에 키가 있으므로 A에서 직접 처리된다.
- `GET Key 1`은 A에 키가 없으므로 C를 가리키는 `ASK` 응답을 반환한다.
- 이때 드라이버는 슬롯 맵을 A로 유지한 채 C의 같은 연결에서 `ASKING`을 보내고 이어서 GET을 실행한다. ASKING은 다음 요청에 대한 일회성 허용이다.
- A에 존재하지 않는 키가 반드시 C로 이동한 키인 것은 아니다. 원래 존재하지 않았던 키도 ASK될 수 있으며, C에도 없다면 조회 결과는 nil일 수 있다.

```mermaid
sequenceDiagram
    participant D as Backend ioredis Driver
    participant A as Node A - Migrating
    participant B as Node B - Other Slots
    participant C as Node C - Importing
    Note over D,A: Slot S maps to Node A
    D->>A: GET Key 3
    A-->>D: Value 3
    D->>A: GET Key 1
    A-->>D: ASK slot S Node C
    Note over D: Keep existing slot map A
    D->>C: ASKING
    C-->>D: OK
    D->>C: GET Key 1 (same connection)
    C-->>D: Value 1
    D->>A: GET Key 4
    A-->>D: Value 4
```

모든 키의 물리적 이동과 슬롯 소유권 변경은 별개다. 키 이동을 완료하고 슬롯 소유권까지 C로 확정한 뒤에는 A가 이전 슬롯의 요청에 `MOVED`를 반환할 수 있다. ASK를 MOVED처럼 처리하면 이동 중에 슬롯 전체를 C로 매핑하게 되어 아직 A에 있는 Key 3, 4 등의 요청을 잘못 보내게 된다.

중앙 메타데이터 관리와 분산 상태 교환 중 어느 방식이 항상 우월한 것은 아니다. 중앙 관리 방식은 권위 있는 위치 정보를 제공하기 쉽고, 분산 방식은 별도의 메타데이터 서비스를 두지 않을 수 있지만 상태 전파 및 충돌 해결이 필요하다. 중앙 서비스도 복제해 구성할 수 있다.

#### 3.3 ZooKeeper: 메타데이터 변경 알림

ZooKeeper는 파티션과 담당 노드의 매핑 같은 메타데이터를 저장하고 변경 사실을 알리는 데 활용할 수 있다. 실제 데이터 요청을 라우팅하는 주체는 ZooKeeper가 아니라 이 정보를 이용하는 라우터 또는 클라이언트다.

1. 라우터가 ZooKeeper의 znode에서 파티션 매핑을 읽고 Watch를 등록한다.
2. 파티션 배치가 변경되면 관리 주체가 znode를 갱신한다.
3. Watch 알림을 받은 라우터는 최신 매핑을 다시 읽어 로컬 캐시를 갱신한다.

일반 Watch는 일회성이므로 다시 등록해야 하며, 알림은 변경된 데이터 자체가 아니라 다시 조회해야 한다는 신호다. ZooKeeper 3.6부터는 Persistent Watch도 지원한다. 연결이 끊겼다가 복구되면 최신 상태를 다시 확인할 필요가 있다.

예를 들어 `/partitions/P1` znode에 소유 노드를 저장한다. 일반 Watch를 사용하는 경우 조회와 Watch 등록을 한 번의 `getData` 호출로 수행한다. 아래는 배치 관리자가 데이터 이동을 안전하게 완료한 뒤 매핑을 변경하는 설명용 흐름이다.

```mermaid
sequenceDiagram
    participant R as Router
    participant Z as ZooKeeper
    participant M as Placement Manager
    participant A as Node A
    participant B as Node B
    participant C as Node C
    R->>Z: getData /partitions/P1 with Watch
    Z-->>R: Owner A, version 1
    Note over R: Cache P1 to A
    R->>A: GET key
    A-->>R: Value
    M->>A: Coordinate partition migration
    A->>C: Transfer P1 data
    M->>Z: setData /partitions/P1 to C
    Z-->>M: Update success
    Z-->>R: NodeDataChanged event
    R->>Z: getData again with Watch
    Z-->>R: Owner C, version 2
    Note over R: Refresh cache P1 to C
    R->>C: GET key
    C-->>R: Value
```

ZooKeeper는 배치 변경 통지와 메타데이터 저장을 지원하지만, 실제 데이터 이동 및 소유권 전환의 안전성은 이를 사용하는 저장 시스템의 프로토콜이 담당한다. Watch만으로 모든 중간 변경을 개별적으로 수신하거나 데이터 이동을 원자적으로 완료하는 것이 보장되지는 않는다.

#### 3.4 Cassandra: Gossip 기반 분산 상태 공유

Cassandra 5.0까지는 각 노드가 Gossip을 통해 다른 노드와 주기적으로 상태 정보를 교환한다. 노드의 생존 여부를 판단하는 데 필요한 정보, 클러스터 구성원, 토큰 소유권, 스키마 버전 등이 전파되며 노드별 정보는 일시적으로 다를 수 있다.

클라이언트 요청을 받은 노드는 Coordinator 역할을 수행한다. 파티션 키에서 토큰을 계산하고 토큰 배치와 복제 전략을 이용해 대상 복제본으로 읽기·쓰기 요청을 전달한다. 토큰 인식 드라이버는 적절한 복제본을 Coordinator로 선택해 추가 전달을 줄일 수 있다.

```mermaid
flowchart TB
    A[Backend App] --> D[Cassandra Driver]
    D -->|Request 1| N1[Node A: Storage + Coordinator]
    D -.->|Request 2| N2[Node B: Storage + Coordinator]
    D -.->|Request 3| N3[Node C: Storage + Coordinator]
    N1 -->|Route to replica| N3
    N1 <-.->|Cluster state| N2
    N2 <-.->|Cluster state| N3
```

A, B, C 중 어느 노드든 자신이 받은 요청의 Coordinator가 될 수 있다. Coordinator는 고정된 중앙 서버나 파티션의 유일한 소유자가 아니다. 그림은 설명용으로 일부 대상만 표시했지만, 실제 읽기·쓰기는 복제 전략과 Consistency Level에 따라 여러 복제본에 전달될 수 있다.

**Gossip 정보 전파 예시 — Cassandra 5.0까지의 설명용 모델**

노드 A의 새로운 상태 정보가 버전 `v2`가 되었다고 가정한다. A와 B가 정보를 교환하면 B가 v2를 알게 되고, 이후 B와 C가 교환하면 C도 v2를 알게 된다. 실제 Gossip은 여러 노드가 독립적으로 주기적 교환을 수행하므로 전파 순서는 고정되어 있지 않다.

```mermaid
sequenceDiagram
    participant A as Node A
    participant B as Node B
    participant C as Node C
    Note over A,C: A knows v2, B and C know v1
    A->>B: Gossip state exchange
    B-->>A: Exchange response
    Note over B: Learn v2
    B->>C: Next gossip exchange
    C-->>B: Exchange response
    Note over C: Learn v2
    Note over A,C: All know v2 in this example
```

Gossip은 상태 전파 방식이지 합의 프로토콜이 아니다. 일시적으로 정보가 다를 수 있으며 Gossip 자체가 원자적인 소유권 변경이나 모든 노드의 동시 정합성을 보장하지 않는다.

버전별로 구분하면 Cassandra 6.0 계열에서는 CEP-21의 TCM(Transactional Cluster Metadata)이 도입되어 CMS(Cluster Metadata Service)가 스키마, 클러스터 토폴로지, 데이터 배치 등 핵심 메타데이터 변경을 순서가 보장된 로그로 관리한다. Gossip은 생존 여부 감지 등 일시적인 상태 공유에 계속 쓰인다. CMS가 일반 데이터 요청의 중앙 라우터가 되는 것은 아니다.

### 4. 분산 쿼리와 병렬 질의

#### 4.1 Targeted Query와 Scatter-Gather

샤드 키가 `user_id`라고 가정한다. 다음은 이해를 위한 SQL 예시이며 MongoDB 실제 문법은 아니다.

```sql
SELECT * FROM orders WHERE user_id = 150;
SELECT * FROM orders WHERE status = 'COMPLETED';
```

첫 번째 질의는 해당 키의 파티션으로 직접 보낼 수 있다. 두 번째 질의는 다른 위치 정보가 없다면 모든 파티션을 조회해야 한다. MongoDB의 mongos도 질의 조건에 따라 일부 샤드만 대상으로 하거나 전체 샤드에 질의를 전송한다.

예를 들어 주문 데이터를 다음과 같이 `user_id`의 범위에 따라 분산했다고 가정한다.

| 데이터 노드 | user_id 범위 | 저장 예시        |
| ----------- | ------------ | ---------------- |
| Node A      | 1 ~ 100      | user_id 30, 78   |
| Node B      | 101 ~ 200    | user_id 150, 175 |
| Node C      | 201 ~ 300    | user_id 230, 280 |

**Targeted Query — WHERE user_id = 150**

라우터는 `150`이 B의 범위에 속한다는 사실을 알 수 있으므로 B에만 요청한다. Targeted Query는 반드시 단일 노드만 조회하는 방식은 아니다. 범위 조건이나 복합 샤드 키의 일부 조건으로 필요한 여러 파티션을 특정할 수도 있다.

```mermaid
flowchart TB
    APP[Backend App + DB Driver] --> R[Router: user_id = 150]
    R -->|GET orders| B[Node B: 101-200]
    A[Node A: 1-100] ~~~ B
    B ~~~ C[Node C: 201-300]
    B -->|Matching rows| R
```

**Scatter-Gather — WHERE status = 'COMPLETED'**

상태만으로는 사용자 ID의 배치 위치를 알 수 없다. 추가 위치 정보가 없다고 가정하면 라우터는 모든 노드로 질의를 보내고(Scatter), 각 노드의 결과를 모아(Gather) 반환한다.

```mermaid
flowchart TB
    APP[Backend App + DB Driver] --> R[Router: status = COMPLETED]
    R --> A[Node A: Filter orders]
    R --> B[Node B: Filter orders]
    R --> C[Node C: Filter orders]
    A -->|Matching rows| M[Merge results]
    B -->|Matching rows| M
    C -->|Matching rows| M
    M --> APP
```

단순 SELECT는 조건에 맞는 행들을 모으고, 필요하면 전역 정렬·LIMIT 등을 처리한다. SUM이나 AVG 같은 집계 질의는 전체 결과를 계산해야 하므로 부분 집계와 최종 집계를 이용해 데이터 이동을 줄일 수 있다. Scatter-Gather 자체가 곧 집계 연산을 의미하는 것은 아니다.

#### 4.2 부분 집계와 결과 병합

```sql
SELECT SUM(amount) FROM orders WHERE status = 'COMPLETED';
```

```mermaid
flowchart TB
    APP[Backend Application] --> DRV[DB Driver] --> C[Query Coordinator]
    C --> A[Shard A]
    C --> B[Shard B]
    C --> D[Shard C]
    A -->|Partial SUM 100| M[Final Aggregation]
    B -->|Partial SUM 200| M
    D -->|Partial SUM 300| M
    M --> R[Result 600]
```

각 샤드가 필터링과 부분 집계를 수행하고 중간 결과만 전송하면 네트워크 사용량을 줄일 수 있다. 예시는 동일한 논리적 데이터가 중복 집계되지 않는다고 가정한다.

**원본 데이터 수집 vs Partial Aggregation**

각 노드에 주문 데이터가 100만 건씩 있고, 설명을 위해 300만 건 모두 집계 대상이라고 가정한다. 원본을 중앙으로 모으면 300만 건에 대한 전송 및 중앙 집계가 필요하다. 반면 SUM을 각 노드에서 먼저 수행하면 노드당 하나의 중간 합계만 전송하면 된다.

```mermaid
flowchart TB
    subgraph Raw[원본 데이터 중앙 집계]
        A1[Node A: 100만 건] -->|100만 행| R1[Coordinator: SUM 300만 행]
        B1[Node B: 100만 건] -->|100만 행| R1
        C1[Node C: 100만 건] -->|100만 행| R1
        R1 --> O1[Final SUM]
    end
    subgraph Partial[부분 집계]
        A2[Node A: 100만 건 / SUM] -->|중간 결과 1개| R2[Final Aggregation: SUM 3개]
        B2[Node B: 100만 건 / SUM] -->|중간 결과 1개| R2
        C2[Node C: 100만 건 / SUM] -->|중간 결과 1개| R2
        R2 --> O2[Final SUM]
    end
```

- 네트워크 전송량 감소: 원본 300만 행 대신 3개의 중간 결과만 이동한다.
- 연산 분산: 각 노드가 자신의 100만 행을 병렬 집계한다.
- Coordinator 부하 감소: 원본 행 전체를 처리할 필요가 없다. 실제 최종 집계 실행 위치는 시스템과 계획에 따라 다르다.

이 비교는 중간 결과의 개수에 대한 예시이며 실제 전송 바이트나 처리 시간의 측정값은 아니다. GROUP BY를 사용하면 그룹 수에 따라 중간 결과가 많아질 수 있다.

AVG는 각 샤드의 평균을 단순 평균하면 안 된다. 샤드별 데이터 수가 다를 수 있으므로 SUM과 COUNT를 각각 모은 뒤 전체 SUM / 전체 COUNT를 계산한다. SQL AVG에서는 NULL이 아닌 값의 개수를 사용한다.

| 노드   | COUNT(amount) | SUM(amount) | AVG(amount) |
| ------ | ------------: | ----------: | ----------: |
| Node A |            10 |         100 |          10 |
| Node B |            20 |         400 |          20 |
| Node C |            70 |        2100 |          30 |
| 전체   |           100 |        2600 |          26 |

평균의 평균은 `(10 + 20 + 30) / 3 = 20`이지만 올바른 전체 평균은 `(100 + 400 + 2100) / (10 + 20 + 70) = 2600 / 100 = 26`이다. 각 노드가 SUM과 COUNT를 중간 결과로 전달해야 한다. NULL 제외 후 전체 COUNT가 0이면 SQL AVG의 결과는 NULL이다.

#### 4.3 MPP와 복잡한 질의

MPP(Massively Parallel Processing)는 질의를 여러 단계로 분해하고 여러 노드의 계산 자원을 이용하는 구조다. 단순 요청 분산과 결과 수집뿐 아니라 실행 단계 사이의 데이터 교환도 가능하다.

Scatter-Gather는 여러 대상에게 작업을 보내고 결과를 모으는 처리 패턴이다. MPP는 이러한 패턴뿐 아니라 여러 실행 단계와 단계 사이의 데이터 재분배·교환을 지원하는 병렬 처리 아키텍처다.

Trino에서는 Coordinator가 질의를 계획하고, Worker에서 실행하는 Task들을 여러 Stage로 조직한다. Worker는 중간 데이터를 Exchange를 통해 전달한다. 조인 키로 데이터가 함께 배치되지 않았다면 재분배(Shuffle)가 필요할 수 있다.

| 구성 요소   | 역할                                                             |
| ----------- | ---------------------------------------------------------------- |
| Coordinator | SQL 파싱·최적화·실행 계획 생성, Task 스케줄링 및 결과 반환       |
| Stage       | 분산 실행 계획을 구성하는 논리적 실행 단계                       |
| Task        | Stage의 계획을 실제 실행하는 단위. 여러 Worker에 배정될 수 있음  |
| Worker      | Task를 실행하고 Connector에서 데이터를 읽거나 중간 데이터를 처리 |
| Exchange    | Stage 사이에서 중간 데이터를 전달하거나 재분배                   |

아래는 3개의 Worker가 Scan/Filter를 실행한 뒤, 중간 결과를 Exchange로 전달해 Join이나 Aggregation을 수행하는 다단계 계획의 예시다. 동일한 Worker A, B, C가 여러 Stage에서 각각 다른 Task를 실행한다.

```mermaid
flowchart TB
    U[SQL Client] --> P[Coordinator: Plan and Schedule]
    subgraph Stage1[Stage 1: Scan and Filter]
        A1[Worker A: Scan Task]
        B1[Worker B: Scan Task]
        C1[Worker C: Scan Task]
    end
    P -.-> A1
    P -.-> B1
    P -.-> C1
    A1 --> E[Exchange: repartition if needed]
    B1 --> E
    C1 --> E
    subgraph Stage2[Stage 2: Join or Partial Aggregation]
        A2[Worker A: Join or Aggregate Task]
        B2[Worker B: Join or Aggregate Task]
        C2[Worker C: Join or Aggregate Task]
    end
    E --> A2
    E --> B2
    E --> C2
    A2 --> G[Exchange: Gather]
    B2 --> G
    C2 --> G
    subgraph Stage3[Stage 3: Final Output]
        F[Worker A: Final Aggregation Task]
    end
    G --> F
    F -->|Final results| P
    P --> U
```

Stage는 논리적인 계획 단위이며 그 자체를 Worker가 실행하는 것이 아니다. Stage에 속한 Task가 실제 Worker에서 실행된다. Coordinator가 항상 최종 집계를 직접 수행하는 것도 아니다. 최종 집계나 출력 Task 역시 실행 계획과 배치 설정에 따라 Worker에서 실행될 수 있으며, Coordinator는 결과를 받아 클라이언트에 반환한다. Exchange는 별도 중앙 서버가 아니라 Task 사이의 데이터 교환을 나타낸다.

#### 4.4 Shuffle과 분산 JOIN

두 테이블이 서로 다른 파티셔닝 기준으로 배치되어 있다고 가정한다. `orders`는 `user_id`, `products`는 상품 식별자(`id`, 즉 product_id)를 기준으로 분산된다.

```sql
SELECT o.id, o.user_id, p.name
FROM orders o
JOIN products p ON o.product_id = p.id;
```

이 질의의 JOIN Key는 `orders.product_id`와 `products.id`다. 예를 들어 product_id 1인 주문은 사용자 ID에 따라 A와 B에 존재하지만 상품 1의 정보는 C에서 읽힐 수 있다. 현재 배치 상태에서 각 Worker가 자신의 데이터만 JOIN하면 다른 Worker에 있는 대응 행을 만나지 못해 결과가 누락된다.

| Worker | orders의 product_id | products의 id |
| ------ | ------------------- | ------------- |
| A      | 1, 2                | 3             |
| B      | 1, 3                | 2             |
| C      | 2, 3                | 1             |

Shuffle Join(Partitioned Join)에서는 양쪽 테이블의 행을 동일한 JOIN Key 해시 함수로 재분배한다. 예시에서는 `hash(key) % 3`의 결과를 단순화해 키 1은 Worker A, 키 2는 Worker B, 키 3은 Worker C로 전달한다. 동일한 키는 같은 목적지에 도착하며 각 Worker는 자신이 받은 두 테이블의 행을 로컬 JOIN한다.

```mermaid
flowchart TB
    subgraph Before[재분배 전: 기존 데이터 배치]
        A1[Worker A: orders 1,2 / products 3]
        B1[Worker B: orders 1,3 / products 2]
        C1[Worker C: orders 2,3 / products 1]
    end
    A1 -->|Both inputs| E[Hash Exchange: JOIN Key]
    B1 -->|Both inputs| E
    C1 -->|Both inputs| E
    subgraph After[재분배 후: 같은 JOIN Key를 한 Worker에 배치]
        A2[Worker A: orders 1,1 / products 1]
        B2[Worker B: orders 2,2 / products 2]
        C2[Worker C: orders 3,3 / products 3]
    end
    E -->|Key 1| A2
    E -->|Key 2| B2
    E -->|Key 3| C2
    A2 -->|Local JOIN| M[Merge or next stage]
    B2 -->|Local JOIN| M
    C2 -->|Local JOIN| M
    M --> R[Final Result]
```

Shuffle은 쿼리를 실행하기 위한 **중간 데이터의 일시적 재분배**다. Rebalancing은 저장된 파티션의 담당 노드 등 **데이터의 지속적인 배치를 변경**하는 작업이다. Shuffle을 수행했다고 기존 테이블의 파티션 맵이 변경되는 것은 아니다.

| JOIN 방식       | 내부 동작                                                  | 선택 기준                                                     |
| --------------- | ---------------------------------------------------------- | ------------------------------------------------------------- |
| Co-located Join | 같은 JOIN Key의 양쪽 데이터가 이미 함께 배치되어 로컬 JOIN | 양쪽의 호환되는 파티셔닝을 실행기가 활용할 수 있을 때         |
| Shuffle Join    | JOIN Key 기준으로 한쪽 또는 양쪽 중간 데이터를 재분배      | 충분히 큰 입력들이 분산되어 있고 함께 배치되어 있지 않을 때   |
| Broadcast Join  | 작은 쪽의 필터링된 데이터를 각 Worker에 복제               | 작은 입력이 각 Worker의 메모리에 들어가고 복제 비용이 낮을 때 |

모든 분산 JOIN에 Shuffle이 필요한 것은 아니다. 기존 배치를 활용하거나 작은 테이블을 Broadcast하면 양쪽 입력의 전체 재분배를 피할 수 있다. Trino 등은 통계와 실행 계획을 바탕으로 방법을 선택한다.

Shuffle은 네트워크 전송과 직렬화, 버퍼링 및 해시 테이블을 위한 메모리 비용을 증가시킨다. 특정 JOIN Key가 매우 흔하면 해당 키를 담당한 Worker에 데이터가 집중되어 Data Skew가 발생한다. Broadcast도 작은 테이블을 Worker마다 보관해야 하므로 메모리 사용량이 증가할 수 있다.

#### 4.5 병렬 처리는 무조건 빠른가?

병렬 처리라고 해서 노드 수에 비례하여 항상 빨라지는 것은 아니다. 가장 느린 작업의 응답 시간, 데이터 편향, 네트워크 전송과 결과 병합 비용이 성능을 제한한다.

예를 들어 동일한 질의를 세 노드에서 동시에 시작한다고 가정한다. A는 100ms, B는 200ms, C는 800ms에 작업을 끝낸다. 모든 결과가 필요한 질의에서는 통신 및 병합 비용을 제외하더라도 전체 작업 완료 시간은 최소 800ms이다.

```mermaid
gantt
    title 병렬 처리 시간 비교 (설명용)
    dateFormat x
    axisFormat %Lms
    section Worker A
    Task A - 100ms :a, 0, 100ms
    section Worker B
    Task B - 200ms :b, 0, 200ms
    section Worker C
    Task C - 800ms :c, 0, 800ms
```

| 성능 제한 요소 | 원인                                                     |
| -------------- | -------------------------------------------------------- |
| Straggler      | 유독 느린 노드나 Task가 전체 완료 시간을 결정            |
| Data Skew      | 특정 파티션 또는 JOIN Key에 데이터나 연산량 집중         |
| Fan-out 비용   | 더 많은 대상에게 요청하고 응답 상태를 추적하는 비용 증가 |
| 네트워크 통신  | 요청 전송, 직렬화, 중간 데이터 전송 비용                 |
| Shuffle        | 키를 기준으로 한 데이터 재분배, 메모리 및 네트워크 부담  |
| 결과 병합      | 전역 집계, 정렬, 조인 결과 수집에 필요한 추가 작업       |
| 직렬 실행 구간 | 스케줄링·계획 생성 등 병렬화할 수 없는 구간              |

노드를 3개에서 6개로 늘려도 위의 비용은 사라지지 않으므로 성능이 반드시 두 배 빨라지는 것은 아니다. 단순 SUM 집계도 데이터가 불균등하게 배치되어 있거나 통신·병합 비용이 증가하면 선형 확장을 보장하지 않는다.

작업이 작아 병렬 실행 준비 비용이 더 크거나, Worker가 늘면서 네트워크가 포화되거나, 과도한 Task 수로 스케줄링·메모리·CPU 문맥 전환 비용이 증가하면 오히려 느려질 수 있다. 병렬화 수준은 데이터 크기와 분포, 자원 및 질의 계획을 함께 고려해 결정한다.

#### 4.6 OLTP의 요청 라우팅과 OLAP의 병렬 질의

| 구분      | OLTP                                        | OLAP                                              |
| --------- | ------------------------------------------- | ------------------------------------------------- |
| 주요 목적 | 개별 레코드 조회·수정, 트랜잭션             | 대량 데이터 분석, 집계 및 조인                    |
| 처리 방식 | 파티션 키를 이용해 필요한 파티션으로 라우팅 | 질의를 여러 작업으로 나눠 다수 노드에서 병렬 실행 |
| 성능 목표 | 작은 요청의 낮은 지연 시간과 높은 처리량    | 대규모 질의의 실행 시간 단축                      |
| 예시      | 특정 사용자의 주문 조회                     | 전체 사용자의 월별 주문 금액 집계                 |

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
- [MongoDB — Sharded Cluster Components](https://www.mongodb.com/docs/manual/core/sharded-cluster-components/)
- [Mongoose — Connections](https://mongoosejs.com/docs/connections.html)
- [ioredis — Cluster](https://github.com/redis/ioredis#cluster)
- [Redis — Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)
- [ZooKeeper — Watches](https://zookeeper.apache.org/doc/r3.6.0/zookeeperProgrammers.html#ch_zkWatches)
- [Apache Cassandra 5.0 — Dynamo architecture](https://cassandra.apache.org/doc/stable/cassandra/architecture/dynamo.html)
- [Apache Cassandra — CEP-21: Transactional Cluster Metadata](https://cwiki.apache.org/confluence/spaces/CASSANDRA/pages/217391203/CEP-21%2BTransactional%2BCluster%2BMetadata)
- [Trino — Concepts](https://trino.io/docs/current/overview/concepts.html)
- [Trino — Cost-based optimizations](https://trino.io/docs/current/optimizer/cost-based-optimizations.html)
- [Trino — Optimizer properties (co-located joins)](https://trino.io/docs/current/admin/properties-optimizer.html#optimizer-colocated-joins-enabled)
