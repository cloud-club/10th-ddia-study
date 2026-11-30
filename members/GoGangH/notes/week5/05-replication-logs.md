---
type: note
author: GoGangH
created: 2026-11-23
status: draft
tags:
  - replication
  - replication-log
  - mysql
  - postgresql
  - binlog
  - wal
---

# DDIA 5장 — 복제 로그와 내부 동작 원리

## 이번에 답하려는 질문

- 리더에서 발생한 데이터 변경은 어떻게 복제본에 반영되는가?
- Statement-Based Replication과 Row-Based Replication의 차이는 무엇인가?
- MySQL Binlog와 PostgreSQL WAL은 어떤 정보를 기록하는가?
- SQL 문장 자체를 복제하면 비결정적 함수나 트리거 때문에 왜 문제가 생길 수 있는가?

## 한 줄 요약

복제 로그는 리더의 변경을 다른 노드에 전달하기 위한 기록이며, SQL 문장을 재실행하는 방식, 변경된 행을 적용하는 방식, 저장소 수준의 변경을 재생하는 방식으로 구분할 수 있다.

## 핵심 내용

### 1. 리더 기반 복제와 복제 로그

리더(Leader)는 클라이언트의 쓰기 요청을 처리하고, 팔로워(Follower)는 리더의 변경 기록을 받아 자신의 데이터에 반영한다. MySQL에서는 Source와 Replica, PostgreSQL에서는 Primary와 Standby라는 용어를 사용한다.

```mermaid
flowchart LR
    C[Client] -->|Write| L[Leader]
    L --> D[(Leader Data)]
    L --> R[Replication Log]
    R -->|Stream| F1[Follower A]
    R -->|Stream| F2[Follower B]
    F1 --> D1[(Replica Data A)]
    F2 --> D2[(Replica Data B)]
```

데이터베이스 전체를 매번 복사하는 대신 변경 기록을 전송한다. 신규 복제본은 일반적으로 일관된 초기 스냅샷과 그에 대응하는 로그 위치에서 시작해 이후 변경을 따라잡는다.

| 복제 방식 | 전달하는 정보 | 복제본의 동작 |
| --- | --- | --- |
| Statement-Based | 실행한 SQL 문장과 필요한 실행 문맥 | SQL 재실행 |
| Write-Ahead Log Shipping | 저장소 수준 변경 기록 | WAL 레코드 재생 |
| Logical Log Replication | 변경된 행 등의 논리적 데이터 변경 | 변경 결과 적용 |
| Trigger-Based Replication | 사용자 정의 트리거가 포착한 변경 | 별도 변경 처리 로직 실행 |

Row-Based Replication은 논리적 로그 복제의 대표적인 구현이다. DDIA의 Trigger-Based Replication은 변경을 포착하는 별도 방식으로, SQL 문장 복제 중 트리거가 실행되는 문제와 구분해야 한다.

### 2. Statement-Based vs Row-Based Replication

#### 2.1 Statement-Based Replication (SBR)

리더에서 실행한 데이터 변경 SQL을 기록하고 복제본에서도 같은 문장을 실행한다.

```sql
UPDATE accounts SET balance = balance + 100 WHERE id = 1;
```

리더와 복제본의 초기 잔액이 모두 1000이라면 같은 SQL을 재실행해 1100이라는 결과를 얻을 수 있다. 그러나 같은 SQL이 항상 같은 행과 값을 변경한다는 보장이 필요하다.

#### 2.2 Row-Based Replication (RBR)

SQL 자체가 아니라 리더에서 실제로 변경된 행의 정보를 기록한다.

```text
Table: accounts
Operation: UPDATE
Before: id=1, balance=1000
After:  id=1, balance=1100
```

위 내용은 설명용 논리적 표현이다. MySQL의 실제 행 이벤트에 포함되는 열은 `binlog_row_image` 등의 설정에 따라 달라진다.

```mermaid
flowchart TB
    Q[UPDATE balance] --> S[Source executes SQL]
    S --> A[Statement event]
    S --> B[Row change event]
    A --> C[Replica executes SQL]
    B --> D[Replica applies row change]
    C --> E[(Replica data)]
    D --> F[(Replica data)]
```

| 구분 | Statement-Based | Row-Based |
| --- | --- | --- |
| 기록 단위 | SQL 문장 | 변경된 행 |
| 복제본의 처리 | 조건 평가 및 SQL 재실행 | 행 식별 및 변경 적용 |
| 로그 크기 | 대량 변경 시 작을 수 있음 | 변경 행 수와 크기에 따라 증가 |
| 결정성 | 동일한 실행 결과가 보장되어야 함 | 리더에서 결정한 변경 결과를 전달 |
| 트리거 | 복제본에서도 실행 | MySQL에서는 원본에서 실행한 결과를 전달 |

RBR은 SQL 재실행에 따른 비결정성 문제를 줄이지만, 복제본에 필요한 행이 없거나 스키마가 호환되지 않는 등의 문제까지 자동으로 해결하지는 않는다.

### 3. MySQL Binlog

Binlog(Binary Log)는 MySQL 서버 수준에서 데이터와 스키마를 변경하는 이벤트를 기록하는 로그다. 주요 목적은 복제와 시점 복구(Point-in-Time Recovery)다.

#### 3.1 Binlog 포맷

| 포맷 | 동작 |
| --- | --- |
| STATEMENT | SQL 문장 기반 기록 |
| ROW | 행 변경 기반 기록 |
| MIXED | 문장 기반을 기본으로 하며 위험한 문장 등을 행 기반으로 기록 |

MySQL 8.4 기준 기본 포맷은 `ROW`다. `ROW`를 사용해도 `CREATE TABLE` 같은 DDL은 일반적으로 문장 이벤트로 기록된다.

#### 3.2 Binlog와 InnoDB Redo Log의 차이

| 구분 | Binlog | Redo Log |
| --- | --- | --- |
| 생성 위치 | MySQL 서버 | InnoDB 저장 엔진 |
| 기록 내용 | SQL 또는 행 변경 등 | 저장 엔진 내부의 변경 정보 |
| 주요 목적 | 복제, 시점 복구 | 장애 복구 및 변경 내구성 |

InnoDB 트랜잭션은 내부적으로 두 단계 커밋을 이용해 Binlog와 Redo Log의 커밋 상태를 일치시킨다. 정상적인 내구성 설정에서 준비된 트랜잭션의 Binlog 기록을 확정한 뒤 InnoDB 커밋을 완료하며, 장애 복구 시 두 기록을 대조할 수 있다.

#### 3.3 실제 변경이 Replica에 반영되는 과정

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Source
    participant B as Binlog
    participant I as Receiver Thread
    participant R as Relay Log
    participant A as Applier
    participant D as Replica Data
    C->>S: UPDATE accounts
    S->>S: Execute SQL and prepare commit
    S->>B: Record transaction events
    S->>S: Complete commit
    S-->>C: Commit OK
    B-->>I: Stream via Binlog Dump Thread
    I->>R: Store events
    R->>A: Read events
    A->>D: Apply transaction
```

위 도식은 비동기 복제의 개념도이며, 실제 Binlog 기록은 커밋 과정에 포함되고 전송과 적용은 클라이언트 응답과 독립적으로 진행될 수 있다.

1. Source는 SQL을 실행하고 트랜잭션의 변경 이벤트를 Binlog에 기록한다.
2. Replica의 Receiver Thread가 Source에 연결하면 Binlog Dump Thread가 필요한 이벤트를 전송한다.
3. Receiver Thread는 수신한 이벤트를 Replica의 Relay Log에 저장한다.
4. Applier가 Relay Log의 이벤트를 읽어 Replica에 적용한다. 병렬 복제에서는 여러 Worker가 사용될 수 있다.
5. Replica는 Binlog 파일 위치 또는 GTID(Global Transaction Identifier)를 이용해 복제 진행 상태를 추적한다.

이 과정에서 Source 커밋, Replica 수신, Replica 적용은 서로 다른 시점일 수 있다. 비동기 복제에서는 Source의 커밋 성공이 Replica 조회 가능 상태를 의미하지 않는다.

### 4. PostgreSQL WAL

WAL(Write-Ahead Log)은 변경된 데이터 페이지를 디스크에 기록하기 전에 관련 WAL 레코드를 먼저 영속화하도록 하는 로그 방식이다. 장애가 발생해도 영속화된 로그를 재생하여 데이터베이스를 복구할 수 있다.

WAL은 SQL 문장 목록이 아니다. 저장소 수준의 변경을 표현하는 레코드, 필요에 따른 전체 페이지 이미지, 트랜잭션 관련 정보 등이 포함된다.

#### 4.1 물리 복제와 WAL Streaming

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Primary
    participant W as WAL
    participant S as WAL Sender
    participant R as WAL Receiver
    participant A as Standby Replay
    C->>P: UPDATE accounts
    P->>W: Generate WAL records
    P->>W: Flush commit WAL
    P-->>C: Commit OK
    W-->>S: WAL records
    S-->>R: Stream WAL
    R->>R: Write and flush WAL
    R->>A: Replay WAL
```

1. Primary는 데이터 변경 시 WAL 레코드를 생성한다. 일반적인 동기 로컬 커밋 설정에서는 커밋에 필요한 WAL을 디스크에 기록한 후 성공을 응답한다.
2. WAL Sender가 Standby의 WAL Receiver에 WAL을 스트리밍한다.
3. Standby는 전달받은 WAL을 저장하고 복구 프로세스를 통해 재생한다.
4. 커밋 레코드가 재생되면 해당 트랜잭션의 변경이 신규 Standby 조회에서 보일 수 있다.

LSN(Log Sequence Number)은 WAL 스트림상의 위치를 나타낸다. 전송, 기록, 영속화 및 재생 위치를 비교하면 복제 지연이 어느 단계에서 발생하는지 파악할 수 있다.

물리 복제는 Primary의 저장소 구조에 의존하므로 일반적으로 동일한 PostgreSQL 메이저 버전 등 높은 호환성이 필요하며, 클러스터 전체를 복제한다. 데이터 페이지 전체를 매번 복사하는 방식은 아니다.

#### 4.2 논리 복제와 Logical Decoding

PostgreSQL도 WAL에서 논리적인 행 변경 정보를 추출하여 복제할 수 있다. 이를 Logical Decoding이라고 하며 내장 논리 복제에서는 Publication과 Subscription을 사용한다.

```mermaid
flowchart LR
    W[WAL] --> P[Physical WAL Replay]
    W --> L[Logical Decoding]
    P --> S[(Physical Standby)]
    L --> E[Logical Row Changes]
    E --> T[(Logical Subscriber)]
```

| 구분 | 물리 복제 | 논리 복제 |
| --- | --- | --- |
| 전달 정보 | WAL 레코드 | 해석된 데이터 변경 |
| 반영 방식 | 저장소 수준 변경 재생 | 테이블 행 변경 적용 |
| 복제 범위 | 데이터베이스 클러스터 전체 | 선택된 테이블 등 |
| 버전 호환성 | 저장 구조와 WAL 형식에 의존 | 호환되는 스키마·데이터 타입 등 조건에서 메이저 버전 간 복제 가능 |

논리 복제는 WAL을 사용하지 않는 방식이 아니라 WAL을 논리적인 변경 이벤트로 변환하는 방식이다. 내장 논리 복제에서는 DDL 자체가 자동 복제되지 않는 등 제약이 있다.

### 5. 심화 질문: 왜 SQL 문장 자체를 복제하면 문제가 생길까?

#### 5.1 비결정적 함수

다음 SQL을 Statement-Based 방식으로 양쪽 서버에서 재실행한다고 가정한다.

```sql
INSERT INTO orders (id, request_id) VALUES (1, UUID());
```

| 서버 | 실행 결과 (설명용) |
| --- | --- |
| Source | id=1, request_id=uuid-A |
| Replica | id=1, request_id=uuid-B |

`UUID()`는 실행할 때마다 다른 값을 생성할 수 있으므로 같은 SQL을 실행해도 실제 데이터는 달라질 수 있다. RBR이라면 Source에서 생성된 `uuid-A` 자체가 행 이벤트에 담겨 Replica에 반영된다.

MySQL은 일부 함수의 실행 문맥을 Binlog에 포함하여 재현성을 보장한다. 예를 들어 `NOW()`는 비결정적 함수지만 MySQL에서 문장 복제가 안전한 함수로 분류된다. 반면 `UUID()`는 문장 복제에 안전하지 않은 함수에 해당한다. 모든 비결정적 함수가 반드시 문제를 일으킨다고 일반화하면 안 된다.

#### 5.2 트리거와 간접적인 데이터 변경

```sql
CREATE TRIGGER orders_audit
AFTER INSERT ON orders
FOR EACH ROW
INSERT INTO order_audit (order_id, event_id)
VALUES (NEW.id, UUID());
```

주문을 삽입하면 트리거가 별도의 감사 기록을 생성한다. SBR에서는 같은 주문 INSERT가 Replica에서 다시 실행되면서 트리거도 실행된다. 트리거가 `UUID()`를 사용하거나 각 서버에서 다른 상태를 읽는다면 감사 테이블의 내용이 달라질 수 있다.

```mermaid
flowchart TB
    S[Source INSERT] --> T[Trigger generates event ID]
    T --> A[(Source audit: event A)]
    S -->|SBR: INSERT statement| R[Replica INSERT]
    R --> U[Trigger runs again]
    U --> B[(Replica audit: event B)]
    A -->|RBR: actual row change| C[(Replica audit: event A)]
```

MySQL의 RBR에서는 Source에서 트리거로 발생한 행 변경까지 Binlog에 기록하고 Replica에 적용한다. 해당 행 변경을 적용할 때 트리거를 다시 실행하지 않으므로 동일한 부수 변경이 중복 실행되는 것도 방지한다.

그 외에도 정렬 순서가 보장되지 않은 `UPDATE ... LIMIT`, 서버별 설정 또는 데이터 차이 등이 SQL 재실행 결과를 달라지게 할 수 있다.

### 6. 결론

- SBR은 실행한 명령을 복제하므로 그 명령의 결정성과 실행 문맥이 중요하다.
- RBR은 이미 결정된 행 변경을 복제하므로 SQL 재실행의 비결정성 문제를 줄인다.
- MySQL은 Binlog를 복제에 사용하고 InnoDB Redo Log를 저장 엔진의 장애 복구에 사용한다.
- PostgreSQL은 WAL을 물리 복제에 사용하며, 논리 복제에서는 WAL을 해석한 변경 이벤트를 전달한다.
- 로그 생성, 수신, 적용은 별개의 과정이므로 로그를 받았다는 것과 데이터가 조회 가능하다는 것은 다르다.

## 남은 질문

<details>
<summary>행 기반 복제에서 대량 UPDATE를 수행하면 Binlog 크기와 복제 지연에 어떤 영향이 있는가?</summary>

**답변:** RBR은 변경된 행마다 변경 정보를 기록하므로, 한 SQL이 수십만 행을 수정하면 Binlog의 크기와 복제본의 적용 작업량도 증가할 수 있다. 네트워크 전송, Relay Log 기록, 행 변경 적용 중 어느 단계든 병목이 되면 복제 지연이 발생한다.

SBR은 같은 UPDATE 문장 하나만 기록할 수 있어 로그는 작지만, 복제본에서도 대량 UPDATE 자체를 실행해야 한다. 따라서 로그 크기가 작다고 복제 지연도 반드시 작은 것은 아니다. RBR의 로그 크기는 `binlog_row_image` 설정과 변경 데이터의 크기에도 영향을 받는다.

</details>

<details>
<summary>복제본이 오랫동안 중단되어 필요한 Binlog 또는 WAL이 사라지면 어떻게 복구해야 하는가?</summary>

**답변:** 먼저 보관된 로그나 필요한 로그를 보유한 호환 가능한 다른 복제 노드에서 누락 구간을 확보할 수 있는지 확인한다. 로그를 확보할 수 없다면 일관된 새 스냅샷을 이용해 복제본을 다시 구성하고, 스냅샷에 대응하는 Binlog 위치·GTID 또는 WAL 위치부터 복제를 재개해야 한다.

MySQL은 Binlog 보존 기간을 관리하고, PostgreSQL은 WAL 아카이빙이나 Replication Slot 등을 활용해 필요한 로그가 너무 일찍 제거되는 것을 방지할 수 있다. 단, 장기간 지연된 Slot은 WAL이 누적되어 디스크를 소진할 위험이 있으므로 모니터링이 필요하다.

</details>

<details>
<summary>MySQL의 반동기 복제와 PostgreSQL의 synchronous_commit = remote_apply는 어떤 시점까지 기다리는가?</summary>

**답변:** 정상적으로 반동기 복제가 동작하는 MySQL은 설정된 수의 Replica가 트랜잭션 이벤트를 Relay Log에 기록하고 디스크에 영속화했다는 ACK를 기다린다. 아직 Replica의 데이터 반영이 끝났다는 의미는 아니며, 타임아웃 시 비동기로 전환될 수 있다.

PostgreSQL의 `remote_apply`는 설정된 동기 Standby가 커밋 WAL을 영속화하고 재생하여 새 조회에서 변경을 볼 수 있는 상태까지 기다린다. 따라서 수신뿐 아니라 적용까지 기다리는 방식이다.

| 방식 | 수신 및 영속화 확인 | 데이터 적용 확인 |
| --- | --- | --- |
| MySQL 반동기 복제 | O | X |
| PostgreSQL remote_apply | O | O |

참고: [MySQL — Semisynchronous Replication](https://dev.mysql.com/doc/refman/8.4/en/replication-semisync.html), [PostgreSQL — WAL Settings](https://www.postgresql.org/docs/18/runtime-config-wal.html)

</details>

## 참고 자료

- Martin Kleppmann, Designing Data-Intensive Applications, 1판 5장 Replication — Implementation of Replication Logs.
- [MySQL 8.4 — The Binary Log](https://dev.mysql.com/doc/refman/8.4/en/binary-log.html)
- [MySQL 8.4 — Replication Formats](https://dev.mysql.com/doc/refman/8.4/en/replication-formats.html)
- [MySQL 8.4 — Replication Threads](https://dev.mysql.com/doc/refman/8.4/en/replication-threads.html)
- [MySQL 8.4 — Safe and Unsafe Statements in Binary Logging](https://dev.mysql.com/doc/refman/8.4/en/replication-rbr-safe-unsafe.html)
- [MySQL 8.4 — Replication and Triggers](https://dev.mysql.com/doc/refman/8.4/en/replication-features-triggers.html)
- [PostgreSQL 18 — Write-Ahead Logging](https://www.postgresql.org/docs/18/wal-intro.html)
- [PostgreSQL 18 — Log-Shipping Standby Servers](https://www.postgresql.org/docs/18/warm-standby.html)
- [PostgreSQL 18 — Logical Decoding Concepts](https://www.postgresql.org/docs/18/logicaldecoding-explanation.html)
- [PostgreSQL 18 — Logical Replication Restrictions](https://www.postgresql.org/docs/18/logical-replication-restrictions.html)
