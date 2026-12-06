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

> Kafka는 **브로커들이 리더 변경을 놓쳐도 다시 따라잡기 쉽게 하고, 별도 ZooKeeper 클러스터를 운영하지 않기 위해** KRaft로 바꿨다. 주문 메시지를 저장하는 방식은 이 전환의 대상이 아니다.

## 1. Kafka는 주문 메시지를 어디에 저장할까?

주문 서비스가 주문이 들어올 때마다 메시지를 남기고, 배송 서비스가 나중에 읽는다고 하자. Kafka는 두 서비스 사이에서 이 메시지를 **저장해 두고, 다른 서비스가 자기 속도로 읽을 수 있게 하는 시스템**이다. 메시지를 쓰는 쪽이 **Producer**, 읽는 쪽이 **Consumer**, Kafka를 구성하는 서버 한 대가 **Broker**다.

- **Topic**은 메시지를 종류별로 모으는 이름이다. 이 예에서는 주문 메시지가 `orders` Topic으로 들어간다.
- **Partition**은 Topic 안에서 메시지를 순서대로 쌓는 로그 하나다. `orders`를 여러 Partition으로 나누면 여러 Broker에서 나눠 처리할 수 있다. 여기서는 그중 `orders-0` 하나만 본다.
- **Replica**는 같은 Partition을 다른 Broker에도 저장한 사본이다. A와 B가 `orders-0`을 각각 저장한다고 하자. A가 **Partition Leader**라면 Producer는 A에 쓰고, B는 A의 기록을 따라가며 복제한다.

### Partition Leader와 Active Controller는 뭐가 다를까?

A가 멈추면 `orders-0`에 더 이상 A로 쓸 수 없다. 다른 Broker들이 새 리더를 알려면 먼저 Kafka 안에서 **누가 A 대신 이 Partition을 맡을지** 정해야 한다. 이 결정을 내리는 역할이 **Active Controller**다.

**Partition Leader는 한 Partition의 메시지를 처리하고, Active Controller는 클러스터 전체의 Partition 배치와 리더 변경을 관리한다.** 예를 들어 Active Controller가 기록을 따라잡은 B를 `orders-0`의 새 리더로 정하면, `orders-0`의 리더가 B라는 정보가 바뀐다. 이 정보가 **메타데이터**다. ZooKeeper와 KRaft의 차이는 이 변경을 기록하고 브로커들에게 전달하는 과정에 있다.

## 2. ZooKeeper 모드: 외부 저장소 + Kafka 컨트롤러의 변경 통지

### Apache ZooKeeper는 뭐 하는 서비스일까?

**Apache ZooKeeper는 여러 서버가 작은 상태 정보를 공유하고, 누가 특정 역할을 맡을지 조율할 때 쓰는 오픈소스 서비스**다. Kafka와 별개로 실행하므로 같은 컴퓨터에 띄워도 Kafka 입장에서는 외부 서비스다. Kafka는 ZooKeeper에 **어느 브로커가 Active Controller인지**, **`orders-0`의 파티션 리더가 누구인지** 같은 정보를 저장한다. 주문 메시지 본문은 ZooKeeper에 저장하지 않는다.

### Active Controller는 어떻게 정할까?

ZooKeeper에는 Kafka가 Active Controller의 ID를 적는 `/controller`라는 자리가 하나 있다. 기존 Controller가 멈춰 ZooKeeper 세션이 만료되면 그 등록이 자동으로 지워진다. 살아 있는 브로커들이 자기 ID로 같은 자리를 만들려고 하고, **먼저 생성에 성공한 브로커 한 대**가 새 Active Controller가 된다. 브로커끼리 투표하지 않는다. 이 선출은 `orders-0`의 파티션 리더를 바꾸는 것과 별개다.

### 브로커 A가 멈추면 리더 변경은 어떻게 확정할까?

1. **Kafka Active Controller가 B를 새 파티션 리더로 정한다.** A가 멈추면 Controller는 `orders-0`을 복제하던 B가 리더를 맡을 수 있는지 확인한다. B를 선택한 뒤 ZooKeeper에 `orders-0의 리더는 B`라고 써 달라고 요청한다.
2. **ZooKeeper 서버들이 그 쓰기를 확정한다.** ZooKeeper 리더가 같은 쓰기를 다른 ZooKeeper 서버에 보낸다. 예를 들어 ZooKeeper 서버가 세 대라면, 리더를 포함해 두 대가 쓰기 기록을 저장했다는 걸 확인하면 커밋하고 Kafka Controller에 성공을 돌려준다. 이 복제 규칙이 **Zab**이다. 과반수가 동의하는 건 `orders-0의 리더는 B`라는 **쓰기 기록**이지, B가 적합한 후보인지 다시 심사하는 게 아니다.
3. **Kafka Active Controller가 브로커들에 따로 알린다.** B에는 `LeaderAndIsr`로 리더 역할을 시작하라고 알리고, 살아 있는 브로커들에는 `UpdateMetadata`로 새 리더 정보를 전달한다. **ZooKeeper에 기록을 확정하는 일과 브로커에 알리는 일은 별개**다.

```mermaid
sequenceDiagram
    participant Z as ZooKeeper
    participant C as Kafka Controller
    participant B as Broker B
    participant O as 다른 브로커
    Note over C,B: orders-0의 기존 리더 A 장애
    Z-->>C: 브로커 등록 상태 변경 통지
    Note over C,B: 컨트롤러가 B를 리더로 결정
    C->>Z: orders-0의 리더 B를 기록 요청
    Z-->>C: ZooKeeper 과반수에 기록 확인 · 쓰기 성공
    C->>B: 리더 변경 통지
    C->>O: 새 메타데이터 통지
```

### 왜 이 방식을 바꿨을까?

브로커 A가 멈춰 `orders-0`의 리더가 B로 바뀌는 순간, 다른 브로커 C가 컨트롤러와 잠깐 통신하지 못했다고 하자.

- **ZooKeeper 모드:** 컨트롤러가 ZooKeeper에 “**새 리더는 B**”라고 기록하는 것과 C에 그 사실을 알리는 것은 별개다. C가 알림을 놓치고 재시도도 실패하면, ZooKeeper에는 B라고 적혀 있어도 C는 한동안 A를 리더로 알고 있을 수 있다. ZooKeeper에 기록했다고 해서 브로커의 정보까지 자동으로 바뀌는 건 아니다.
- **KRaft 모드:** Kafka는 리더 변경을 **번호가 붙은 로그**에 기록한다. C가 `41번`까지 읽고 연결이 끊겼다면, 돌아와서 `42번`부터 가져오면 된다. C가 연결이 끊긴 동안 최신 상태가 되는 건 아니지만, **놓친 변경을 어디서부터 다시 읽을지** 알 수 있다.

[KIP-500](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/123898922/KIP-500+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum)이 제안한 핵심은 ZooKeeper의 합의 기능을 더 빠른 것으로 바꾸자는 게 아니라, **Kafka 내부의 같은 로그를 기준으로 브로커들이 변경을 순서대로 따라가게 하자**는 것이다. 브로커는 평소에 전체 상태를 다시 받는 대신 새로 바뀐 내용만 가져갈 수 있어, 파티션이 많아질 때 메타데이터를 전달하는 부담도 줄일 수 있다.

운영도 단순해진다. 예전에는 Kafka뿐 아니라 ZooKeeper도 별도로 설치하고 설정하고 감시해야 했다. KRaft에서는 별도 ZooKeeper 클러스터가 필요 없지만, **메타데이터 로그를 관리하는 Kafka Controller는 여전히 운영해야 한다.**

## 3. KRaft 모드: Kafka 컨트롤러들이 메타데이터 로그를 복제

**KRaft는 Kafka + Raft다.** 브로커는 주문 메시지를 읽고 쓰고, 컨트롤러는 `orders-0`을 어느 브로커가 맡을지 관리한다. KRaft에서 **Raft는 컨트롤러들이 이 배치 변경을 같은 순서로 기록하고 확정하는 규칙**이다.

### Quorum: 몇 대가 있어야 진행할 수 있을까?

**Quorum**은 결정에 필요한 최소 참여 수다. KRaft에서는 **투표권이 있는 컨트롤러의 과반수**가 기준이다. 여기서 `K1`, `K2`, `K3`는 Controller 세 대를 구분하기 위한 예시 이름이다. 이 세 대가 투표권을 가진다면 **3대 중 2대**가 필요하다. 문서에서 **Controller Quorum**이라고 할 때는 이처럼 메타데이터 로그를 복제하고 리더를 뽑는 **컨트롤러 그룹**을 가리킨다. 브로커는 브로커 역할로는 투표하지 않는다.

과반수를 쓰면 어느 두 과반수 집합도 적어도 한 대는 겹친다. 예를 들어 `K1·K2`가 기억하는 확정 기록이 있을 때 `K2·K3`가 다음 리더 선출에 참여하면 `K2`가 겹친다. **겹치는 서버가 있다는 것만으로 안전한 게 아니라**, Raft가 후보의 로그가 투표자의 로그만큼 최신인지 확인하는 투표 규칙을 함께 적용해 확정된 기록을 보존한다.

### 단계별로 따라가기: 브로커 A가 죽고 B가 리더가 될 때

1. **먼저 컨트롤러 리더를 뽑는다.** 예를 들어 `K1`이 자기 표를 포함해 과반 표를 얻으면 **Active Controller**가 된다. 이 리더는 파티션 메시지를 받는 리더가 아니라, 클러스터 메타데이터 로그를 관리하는 리더다.
2. **파티션 리더 변경을 로그에 적는다.** `orders-0`을 맡던 브로커 A가 죽으면 `K1`이 동기화된 복제본을 가진 브로커 B를 새 파티션 리더로 정한다. 그리고 자기 로그에 `42번: orders-0 리더를 B로 변경`을 추가한다. **K1 혼자 적은 시점에는 아직 확정이 아니다.**
3. **과반수에 복제되면 변경을 확정한다.** `K2`는 `K1`에 `Fetch`를 보내 새 기록을 받아 자기 로그에 저장한다. `K2`가 다음 `Fetch`에서 `43번`부터 요청하면 `K1`은 `K2`가 `42번`까지 저장했다는 걸 안다. 이제 두 대(`K1`과 `K2`)에 같은 기록이 있으므로 이 변경을 **커밋**할 수 있다. B를 파티션 리더로 할지 투표하는 게 아니라, `42번`의 기록이 과반수에 저장됐는지 확인하는 것이다. `K3`와 브로커들의 응답까지 기다릴 필요는 없다.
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
| Active Controller 선출 | ZooKeeper에 `/controller`를 먼저 등록한 브로커 | Controller Quorum 내에서 Raft로 선출 |
| 리더 변경을 확정하는 곳 | ZooKeeper 서버들이 쓰기 기록을 Zab으로 확정 | Kafka Controller들이 메타데이터 로그를 Raft로 확정 |
| 브로커가 변경을 받는 방식 | 컨트롤러의 변경 통지 등 | 메타데이터 로그에서 변경을 가져와 적용 |
| 운영 책임 | Kafka와 별도 ZooKeeper 클러스터 | ZooKeeper 의존성은 사라지지만 Controller Quorum은 운영해야 함 |

### 같은 변경 세 가지, 어디에 어떻게 저장할까?

`orders`의 보관 기간을 바꾸고, `orders-0`의 리더를 A에서 B로 바꾸고, `payments` 토픽을 만들었다고 하자. ZooKeeper 모드에서는 각 정보의 **현재 값을 별도 경로에 저장**한다. KRaft에서는 서로 다른 종류의 변경도 **하나의 Metadata Log에 순서대로 추가**한다.

| ZooKeeper: 경로별 현재 상태 | KRaft: 하나의 Metadata Log |
| --- | --- |
| `orders` 설정 경로에 보관 기간을 `7일`로 갱신 | `41번` · `orders` 보관 기간을 `7일`로 변경 |
| `orders-0` 상태 경로에 현재 리더를 `B`로 갱신 | `42번` · `orders-0` 리더를 `B`로 변경 |
| 토픽 경로에 `payments`와 파티션 배치를 등록 | `43번` · `payments` 토픽 등록 |

`41~43번`은 설명용 로그 위치다. 예를 들어 브로커 C가 `41번`까지만 읽었다면, KRaft에서는 `42번`부터 가져와 리더 변경과 토픽 등록을 차례대로 반영한다. ZooKeeper 모드에서는 브로커가 이런 공통 로그를 이어 읽는 대신, **Kafka Active Controller가 리더 변경을 ZooKeeper에 기록한 뒤 브로커들에 따로 알린다.**

**주문 메시지 본문은 두 모드 모두 `orders-0`의 Partition Log에 저장한다.** 위 표의 번호는 Metadata Log의 위치라서 주문 메시지의 offset과는 별개다.

### Kafka 버전별 전환 과정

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

## 정리

ZooKeeper 모드에서는 Kafka 컨트롤러가 리더 변경을 ZooKeeper에 기록하고 브로커에 따로 알린다. KRaft에서는 컨트롤러 과반수에 변경 기록이 복제되면 확정되고, 브로커는 로그에서 확정된 변경을 가져온다. 두 모드 모두 메시지 본문은 브로커의 파티션에 저장된다.

**생각해 볼 질문:** 컨트롤러가 3대인데 2대가 통신 불능이라면, 브로커가 가진 기존 메시지와 *새로운 파티션 리더 변경의 커밋*은 어떻게 구분해야 할까? 전자는 Broker의 데이터이고, 후자는 과반수가 필요한 Controller Quorum의 메타데이터 변경이다.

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

- [Apache ZooKeeper — 프로젝트 소개](https://zookeeper.apache.org/)
- [Apache ZooKeeper — Ephemeral Nodes](https://zookeeper.apache.org/doc/r3.8.4/zookeeperProgrammers.html#Ephemeral+Nodes)
- [Apache ZooKeeper — Atomic Broadcast와 Quorum](https://zookeeper.apache.org/doc/r3.8.4/zookeeperInternals.html)
- [Apache Kafka 3.9.0 — ZooKeeper에 Active Controller 등록하는 소스](https://github.com/apache/kafka/blob/3.9.0/core/src/main/scala/kafka/zk/KafkaZkClient.scala#L123-L174)
- [Apache Kafka 3.9 — Introduction](https://kafka.apache.org/39/getting-started/introduction/)
- [Apache Kafka: KIP-500 — Replace ZooKeeper with a Self-Managed Metadata Quorum](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/123898922/KIP-500+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum)
- [Apache Kafka: KIP-595 — A Raft Protocol for the Metadata Quorum](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/148647470/KIP-595+A+Raft+Protocol+for+the+Metadata+Quorum)
- [Apache Kafka: KIP-833 — Mark KRaft as Production Ready](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/211882739/KIP-833+Mark+KRaft+as+Production+Ready)
- [Apache Kafka 3.9.0 릴리스 발표](https://kafka.apache.org/blog/2024/11/06/apache-kafka-3.9.0-release-announcement)
- [Apache Kafka 4.0.0 릴리스 발표](https://kafka.apache.org/blog/2025/03/18/apache-kafka-4.0.0-release-announcement)
- [Apache Kafka 4.0 문서: KRaft vs ZooKeeper](https://kafka.apache.org/40/getting-started/zk2kraft)
- [Apache Kafka: KIP-866 — ZooKeeper to KRaft Migration](https://cwiki.apache.org/confluence/spaces/KAFKA/pages/225153708/KIP-866+ZooKeeper+to+KRaft+Migration)
