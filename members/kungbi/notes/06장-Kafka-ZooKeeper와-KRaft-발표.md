---
type: note
author: kungbi
created: 2026-11-30
status: completed
tags:
  - kafka
  - zookeeper
  - kraft
  - raft
summary: 같은 파티션 리더 변경을 따라가며 ZooKeeper의 상태 저장과 변경 통지, KRaft의 메타데이터 로그와 과반수 확정을 비교한다.
---

# Kafka는 왜 ZooKeeper를 KRaft로 바꿨을까?

발표: 웅비 · 범위: DDIA 1판 6장 Request Routing에서 이어지는 별도 발표

[Mermaid 도식 모음 PNG 열기](assets/ch06-kafka-kraft/mermaid-overview.png) · Mermaid를 지원하지 않는 뷰어용

> Kafka가 바꾼 것은 메시지의 저장 위치가 아니라, **파티션 배치와 리더 변경을 누가 확정하고 어떤 방식으로 공유하느냐**다.

## 1. 책의 문장은 당시 Kafka에 대한 설명이다

DDIA는 Kafka가 파티션 할당을 추적하는 데 **ZooKeeper**를 사용한다고 설명한다. 이 대목의 질문은 “파티션 배치가 달라지면 요청을 처리할 노드가 바뀌는데, 누가 최신 정보를 알고 있는가?”다. 책의 설명은 ZooKeeper 모드에 해당하며, Kafka **4.0부터는 ZooKeeper 모드가 제거돼 KRaft만 지원**한다.

발표에서는 `orders-0` 파티션 하나를 따라간다. 브로커 A가 그 파티션의 **Partition Leader**, B가 동기화된 Replica라고 하자. A가 죽으면, B를 리더로 바꾸었다는 정보가 일관되게 확정되고 브로커들에 반영돼야 한다. **어느 브로커가 `orders-0`의 리더인가**가 이번에 따라갈 메타데이터다. **누가 Kafka 클러스터 전체를 관리하는 Active Controller인가**는 이와 다른 리더 선출 문제다.

## 2. ZooKeeper 모드: 외부 저장소 + Kafka 컨트롤러의 변경 통지

1. **컨트롤러를 정한다.** Kafka 브로커 중 하나가 ZooKeeper를 이용해 **Active Controller**로 선출된다. ZooKeeper는 외부 메타데이터 저장소이자 컨트롤러 선출에 쓰이는 조정 서비스다.
2. **파티션 리더를 바꾼다.** 브로커 A의 장애를 감지하면, Kafka 컨트롤러가 적격 Replica인 B를 `orders-0`의 새 리더로 정하고 바뀐 상태를 ZooKeeper에 기록한다. **ZooKeeper가 Kafka 파티션 리더를 대신 결정하는 것은 아니다.**
3. **변경을 알린다.** 기존 설계에서는 컨트롤러가 `LeaderAndIsr`나 `UpdateMetadata` 같은 요청을 브로커로 보낸다. 외부 저장소의 상태, 컨트롤러가 메모리에 가진 상태, 브로커가 전달받은 상태를 맞춰야 한다.

```mermaid
sequenceDiagram
    participant Z as ZooKeeper
    participant C as Kafka Controller
    participant B as Broker B
    participant O as 다른 브로커
    Note over C,B: orders-0의 기존 리더 A 장애
    Z-->>C: 브로커 등록 상태 변경 통지
    Note over C,B: 컨트롤러가 B를 리더로 결정
    C->>Z: orders-0의 리더 B를 기록
    C->>B: 리더 변경 통지
    C->>O: 새 메타데이터 통지
```

KIP-500이 지적한 문제는 ZooKeeper가 합의를 못 한다는 게 아니다. Kafka 쪽에서 보면 변화가 단일 메타데이터 이벤트 로그로 전달되지 않고, 외부 저장소·Watch·브로커 통지를 맞춰야 했다는 점이다. 일부 통지를 놓치면 브로커 상태가 달라질 수 있고, 별도 ZooKeeper 클러스터를 운영하는 비용도 있다.

## 3. KRaft 모드: Kafka 컨트롤러들이 메타데이터 로그를 복제

**KRaft는 Kafka + Raft다.** 브로커는 주문 메시지를 읽고 쓰고, 컨트롤러는 `orders-0`을 어느 브로커가 맡을지 관리한다. KRaft에서 **Raft는 컨트롤러들이 이 배치 변경을 같은 순서로 기록하고 확정하는 규칙**이다.

### Quorum: 몇 대가 있어야 진행할 수 있을까?

**Quorum(정족수)**은 결정에 필요한 최소 참여 수다. KRaft에서는 **투표권이 있는 컨트롤러의 과반수**가 기준이다. `K1`, `K2`, `K3`가 투표권을 가진다면 **3대 중 2대**가 필요하다. 문서에서 **Controller Quorum**이라고 할 때는 이처럼 메타데이터 로그를 복제하고 리더를 뽑는 **컨트롤러 그룹**을 가리킨다. 브로커는 브로커 역할로는 투표하지 않는다.

과반수를 쓰면 어느 두 과반수 집합도 적어도 한 대는 겹친다. 예를 들어 `K1·K2`가 기억하는 확정 기록이 있을 때 `K2·K3`가 다음 리더 선출에 참여하면 `K2`가 겹친다. **겹치는 서버가 있다는 것만으로 안전한 게 아니라**, Raft가 후보의 로그가 투표자의 로그만큼 최신인지 확인하는 투표 규칙을 함께 적용해 확정된 기록을 보존한다.

### 단계별로 따라가기: 브로커 A가 죽고 B가 리더가 될 때

1. **먼저 컨트롤러 리더를 뽑는다.** 예를 들어 `K1`이 자기 표를 포함해 과반 표를 얻으면 **Active Controller**가 된다. 이 리더는 파티션 메시지를 받는 리더가 아니라, 클러스터 메타데이터 로그를 관리하는 리더다.
2. **파티션 리더 변경을 로그에 적는다.** `orders-0`을 맡던 브로커 A가 죽으면 `K1`이 동기화된 복제본을 가진 브로커 B를 새 파티션 리더로 정한다. 그리고 자기 로그에 `42번: orders-0 리더를 B로 변경`을 추가한다. **K1 혼자 적은 시점에는 아직 확정이 아니다.**
3. **과반수에 복제되면 변경을 확정한다.** `K2`가 `K1`에 새 기록을 요청(Fetch)해 자기 로그에 저장한다. `K1`이 후속 Fetch에서 `K2`도 `42번`을 저장한 것을 확인하면 과반수(`K1·K2`)에 복제됐으므로 이 변경을 **커밋**할 수 있다. `K3`와 브로커들의 응답까지 기다릴 필요는 없다.
4. **브로커가 확정된 변경을 읽고 적용한다.** 변경 순간에 연결이 끊긴 브로커 C가 `41번`까지 읽었다면, 재연결해 **`42번`부터** 가져와 적용하면 된다. 별도 통지가 도착했는지 확인하는 게 아니라, 브로커가 자기 위치에서 같은 로그를 따라간다.
5. **Active Controller가 죽으면 다시 선출한다.** `K1`이 멈춰도 `K2`와 `K3`가 서로 통신하고 선출 조건을 충족하면 새 Active Controller가 **이미 확정된 `42번`을 유지한 채** 이어받는다. 반대로 컨트롤러가 한 대만 남으면 새 메타데이터 변경을 확정할 수 없다.

```mermaid
sequenceDiagram
    participant K1 as K1 컨트롤러 리더
    participant K2 as K2 컨트롤러
    participant K3 as K3 컨트롤러
    participant C as 브로커 C
    Note over K1,K3: K1이 이미 과반 표로 선출됨
    Note over K1,C: 브로커 A 장애 · 브로커 C는 잠시 연결 끊김
    K1->>K1: 42번 추가 · orders-0 리더를 B로 변경
    K2->>K1: 42번부터 Fetch
    K1-->>K2: 42번 반환 · K2에 저장
    K2->>K1: 후속 Fetch · 43번부터 요청
    Note over K1,K3: K1과 K2에 복제 확인 · 42번 커밋
    C->>K1: 재연결 · 42번부터 Fetch
    K1-->>C: 42번 전달 · C가 확정된 변경 적용
```

두 시퀀스는 같은 `orders-0` 장애 이후의 메타데이터 흐름을 보여주는 개념도다. KRaft 그림의 핵심은 **컨트롤러 과반이 변경을 확정하는 일**과 **브로커가 확정된 변경을 읽는 일**이 별개라는 점이다. 브로커가 동시에 최신이 되는 것도 아니다. 실제 Fetch와 커밋 위치 확인에 필요한 메시지는 단순화했다.

**두 모드 모두 메시지 본문은 Kafka 브로커의 파티션에 저장된다.** 컨트롤러의 Raft 로그에 들어가는 건 메시지가 아니라 Topic, Partition, Replica, Leader 같은 클러스터 메타데이터의 변경이다. 따라서 KRaft 도입을 “일반 토픽 메시지도 Raft로 복제한다”는 뜻으로 해석하면 안 된다.

```mermaid
graph TD
    EVENT{"무엇을 기록하나?"}
    EVENT --> META["Control Plane: 리더 변경"]
    EVENT --> MSG["Data Plane: 주문 메시지 본문"]
    META -->|"ZooKeeper 모드"| ZK["ZooKeeper의 클러스터 상태"]
    META -->|"KRaft 모드"| KRAFT["KRaft 메타데이터 로그"]
    MSG -->|"두 모드 동일"| PART["Kafka 브로커의 orders-0 파티션 로그"]
    classDef control fill:#e0ebff,stroke:#375d9d,color:#172f57;
    classDef data fill:#d2f3e7,stroke:#137354,color:#092e25;
    class META,ZK,KRAFT control;
    class MSG,PART data;
```

## 4. 무엇이 단순해지고 무엇이 남았나?

[![ZooKeeper와 KRaft 비교. 같은 orders-0 리더 변경을 ZooKeeper 모드에서는 컨트롤러가 외부에 저장한 뒤 브로커에 따로 통지한다. KRaft 모드에서는 컨트롤러 과반수가 변경을 확정하고 브로커가 로그에서 가져온다.](assets/ch06-kafka-kraft/zookeeper-vs-kraft.png)](assets/ch06-kafka-kraft/zookeeper-vs-kraft.png)

그림에서 **브로커 C에 닿는 화살표**를 보자. 왼쪽은 컨트롤러가 C에 먼저 알려준다. 오른쪽은 C가 먼저 “`42번`부터 보내줘”라고 요청하고, 확정된 변경을 받아 적용한다. 두 방식 모두 `orders-0`의 새 리더는 B다. 주문 메시지 본문은 어느 모드에서든 브로커의 파티션에 저장된다.

| 비교 기준 | ZooKeeper 모드 | KRaft 모드 |
| --- | --- | --- |
| 메타데이터의 기준 | 외부 ZooKeeper의 상태 | Kafka 내부의 복제된 메타데이터 로그 |
| Active Controller 선출 | ZooKeeper를 이용해 브로커 중 선출 | Controller Quorum 내에서 Raft로 선출 |
| 브로커가 변경을 받는 방식 | 컨트롤러의 변경 통지 등 | 메타데이터 로그에서 변경을 가져와 적용 |
| 운영 책임 | Kafka와 별도 ZooKeeper 클러스터 | ZooKeeper 의존성은 사라지지만 Controller Quorum은 운영해야 함 |

전환은 한 번에 일어나지 않았다. Kafka **3.3**에서 KRaft가 신규 클러스터에 대해 운영 가능하다고 선언됐고, **3.9**는 ZooKeeper 모드가 남은 마지막 릴리스 계열이자 마이그레이션의 다리 역할을 했다. **4.0**부터는 KRaft만 지원하므로, ZooKeeper 기반 클러스터는 4.0으로 올리기 전에 지원되는 3.x 버전에서 메타데이터를 먼저 마이그레이션해야 한다.

**기존 ZooKeeper 클러스터의 전환 개념도:** 마이그레이션 중에는 롤백이 가능하도록 두 저장소에 메타데이터를 기록한다.
최종 확정 후에는 ZooKeeper 모드로 롤백할 수 없다.

```mermaid
graph TD
    OLD["ZooKeeper 모드의 Kafka"] --> BRIDGE["전환용 3.x 버전 사용: 예 3.9"]
    BRIDGE --> COPY["기존 ZooKeeper 메타데이터를 KRaft 로그로 이전"]
    COPY --> DUAL["전환 중: KRaft와 ZooKeeper에 이중 기록"]
    DUAL --> FINAL["최종 확정: KRaft만 사용"]
    FINAL --> UPGRADE["Kafka 4.0으로 업그레이드 가능"]
    classDef transition fill:#fff0cc,stroke:#9b6500,color:#4f3300;
    classDef done fill:#d2f3e7,stroke:#137354,color:#092e25;
    class DUAL transition;
    class FINAL,UPGRADE done;
```

## 발표 정리

앞 발표인 파티션 재균형화에서는 **누가 어느 파티션을 맡을지** 결정하는 문제를 봤다. 여기서는 **결정된 배치와 리더 변경을 어디에 기록하고 어떻게 알려줄지**를 봤다. Cassandra의 토큰 할당과 Kafka의 KRaft는 같은 문제의 대안이 아니다. 두 발표는 “배치가 바뀐 다음, 다른 구성원은 그 사실을 어떻게 알까?”라는 질문으로 이어진다.

**청중 질문:** 컨트롤러가 3대인데 2대가 통신 불능이라면, 브로커가 가진 기존 메시지와 *새로운 파티션 리더 변경의 커밋*은 어떻게 구분해야 할까? 전자는 Broker의 데이터이고, 후자는 과반수가 필요한 Controller Quorum의 메타데이터 변경이다.

## 더 볼 자료

| 목적 | 자료 | 볼 곳 |
| --- | --- | --- |
| 입문 영상과 설명 | [Confluent Developer — Kafka Control Plane](https://developer.confluent.io/courses/architecture/control-plane/) | `ZooKeeper Mode`, `KRaft Cluster Metadata`, `KRaft Metadata Replication` 순서. 특정 Quorum 설정은 문서가 다루는 버전을 확인. |
| 전환의 설계 배경 | [Apache Kafka — KIP-500](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/123898922/KIP-500+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum) | `Metadata as an Event Log`와 `Overview`의 두 아키텍처 그림. '외부 합의를 못 써서'가 아니라 왜 변경 로그로 바꿨는지 보는 자료. |
| Raft 직관 | [The Secret Lives of Data — Raft 시각화](https://thesecretlivesofdata.com/raft/) · [Apache Kafka — KIP-595](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/148647470/KIP-595+A+Raft+Protocol+for+the+Metadata+Quorum) | 애니메이션에서 리더 선출과 과반 커밋을 먼저 보고, KIP-595에서 Kafka의 pull 기반 방식과 `Voter`·`Observer`를 대조. 애니메이션은 일반 Raft이지 KRaft 구현은 아니야. |
| 마이그레이션 원문 | [Apache Kafka — KIP-866](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/225153708/KIP-866+ZooKeeper+to+KRaft+Migration) · [Kafka 3.9 발표](https://kafka.apache.org/blog/2024/11/06/apache-kafka-3.9.0-release-announcement/) · [Kafka 4.0 업그레이드 가이드](https://kafka.apache.org/40/getting-started/upgrade/) | `Dual Metadata Writes`, 전환 완료 전후의 롤백 경계, 4.0 업그레이드 선행 조건을 확인. |
| 전환 사례 영상 | [Current 2025 — Metadata: From ZooKeeper to KRaft](https://current.confluent.io/post-conference-videos-25/metadata-from-zookeeper-to-kraft-e-nola25) | 운영자가 전환을 어떻게 수행하는지 보는 발표. 데모의 Confluent Platform·Ansible 절차는 Apache Kafka 일반 절차와 구분. |
| 실행 중인 Quorum 관찰 | [Apache Kafka 3.9 — KRaft 운영 문서](https://kafka.apache.org/39/operations/kraft/) | `Debugging`의 `kafka-metadata-quorum.sh … describe --status` 예시에서 리더·High Watermark·Voter를 확인. |

## 출처

- [Cassandra 3.0.0 소스: ReplicationAwareTokenAllocator.java](https://raw.githubusercontent.com/apache/cassandra/cassandra-3.0.0/src/java/org/apache/cassandra/dht/tokenallocator/ReplicationAwareTokenAllocator.java)
- [Apache Kafka: KIP-500 — Replace ZooKeeper with a Self-Managed Metadata Quorum](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/123898922/KIP-500+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum)
- [Apache Kafka: KIP-595 — A Raft Protocol for the Metadata Quorum](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/148647470/KIP-595+A+Raft+Protocol+for+the+Metadata+Quorum)
- [Apache Kafka: KIP-833 — Mark KRaft as Production Ready](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/211882739/KIP-833+Mark+KRaft+as+Production+Ready)
- [Apache Kafka 3.9.0 릴리스 발표](https://kafka.apache.org/blog/2024/11/06/apache-kafka-3.9.0-release-announcement)
- [Apache Kafka 4.0.0 릴리스 발표](https://kafka.apache.org/blog/2025/03/18/apache-kafka-4.0.0-release-announcement)
- [Apache Kafka 4.0 문서: KRaft vs ZooKeeper](https://kafka.apache.org/40/getting-started/zk2kraft)
- [DDIA 1판 6장: Request Routing (영문 본문 재게시)](https://ebrary.net/64754/computer_science/request_routing)
- [Apache Kafka: KIP-866 — ZooKeeper to KRaft Migration](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/225153708/KIP-866+ZooKeeper+to+KRaft+Migration)
