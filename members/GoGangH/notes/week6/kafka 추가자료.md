---
type: note
author: GoGangH
created: 2026-12-07
status: completed
tags: [kafka, eda, partitioning, replication, kraft, raft]
---

# Kafka를 사용하여 EDA 적용하기

## 이번에 답하려는 질문

- 여기어때는 예약 서비스와 통지 서비스의 의존도를 어떻게 낮췄는가?
- Kafka는 이벤트를 어떻게 저장하고, 통지 서비스는 장애 이후 어디서부터 다시 읽는가?
- Kafka의 데이터 파티션 복제와 KRaft의 메타데이터 복제는 각각 어떤 역할을 하는가?

## 한 줄 요약

여기어때는 예약 서비스가 Kafka에 예약 상태 변경 이벤트를 발행하고 통지 서비스가 이를 비동기로 처리하도록 바꿔, 예약 요청을 통지 서비스의 응답과 분리했다.

## 핵심 내용

### 1. 여기어때의 예약 통지에 EDA 적용하기

이벤트 기반 아키텍처(Event-Driven Architecture, EDA)에서는 한 서비스가 상태 변경을 이벤트로 발행하고, 구독 서비스가 이벤트를 받아 후속 작업을 처리한다. 여기어때의 사례에서는 결제 완료·예약 확정·취소 같은 예약 상태와 수신자가 고객인지 업주인지에 따라 다른 통지 템플릿을 사용한다. [여기어때 기술블로그](https://techblog.gccompany.co.kr/apache-kafka%EB%A5%BC-%EC%82%AC%EC%9A%A9%ED%95%98%EC%97%AC-eda-%EC%A0%81%EC%9A%A9%ED%95%98%EA%B8%B0-bf263c79efd0)

```mermaid
flowchart LR
    subgraph Before["EDA 적용 전"]
        BookingBefore["예약 서비스"] -->|"동기 REST 호출"| NotifyBefore["통지 서비스"]
        NotifyBefore -->|"통지 실패 시 오류 반환"| BookingBefore
    end
    subgraph After["EDA 적용 후"]
        BookingAfter["예약 서비스"] -->|"예약 상태 변경 이벤트 발행"| Kafka["Kafka 토픽"]
        Kafka -->|"이벤트 읽기"| NotifyAfter["통지 서비스"]
        NotifyAfter -->|"알림톡·문자 발송"| Recipients["고객·업주"]
    end
```

- **적용 전**에는 예약 서비스가 통지 서비스를 동기 호출했다. 통지 서버에 장애가 나면 발송에 실패하고, 그 오류가 예약 서비스 호출 경로에도 돌아왔다.
- **적용 후**에는 예약 서비스가 예약 이벤트 발행을 담당하고 통지 서비스는 이벤트 소비와 발송을 담당한다. 통지 서비스가 잠시 멈춰도 보관 중인 이벤트를 복구 후 다시 처리할 수 있다.

이 구조에서는 통지 실패를 어떻게 복구할지 따로 설계해야 한다. 일시적인 실패는 재시도하고, 반복해서 실패하는 이벤트는 별도의 실패 토픽에 보관해 확인할 수 있다. 같은 이벤트를 재처리할 수 있으므로 이미 처리한 이벤트 ID 등을 기준으로 중복 발송을 막는 설계도 필요하다. 여러 서비스에 걸쳐 이미 처리된 변경을 되돌려야 한다면 실패 이벤트를 받아 보상 작업을 수행하는 로직을 서비스에 둔다.

### 2. Kafka는 이벤트를 어떻게 보관하고 전달하는가?

| 용어 | 역할 |
| --- | --- |
| 프로듀서(Producer) | 예약 서비스처럼 이벤트를 토픽에 기록하는 애플리케이션 |
| 토픽(Topic) | 예약 상태 변경처럼 관련 이벤트를 묶는 이름 |
| 파티션(Partition) | 토픽을 나눈 로그 단위. 여러 파티션을 병렬 처리할 수 있고, 기록 순서는 파티션 안에서 보장된다. |
| 브로커(Broker) | 파티션 로그를 저장하고 클라이언트 요청을 처리하는 Kafka 서버 |
| 컨슈머(Consumer) | 통지 서비스처럼 토픽에서 이벤트를 가져와 처리하는 애플리케이션 |
| 오프셋(Offset) | 파티션 내 레코드 위치. 컨슈머 그룹은 다음에 읽을 위치를 커밋할 수 있다. |

Kafka는 컨슈머가 읽은 뒤에도 토픽의 보관 정책에 따라 이벤트를 유지한다. 통지 서비스는 재시작 후 커밋된 오프셋부터 소비를 이어갈 수 있다. 다른 컨슈머 그룹은 같은 토픽을 독립적으로 읽을 수 있어서, 예를 들어 분석 서비스가 통지 서비스의 처리 위치와 별개로 예약 이벤트를 읽을 수 있다. [Apache Kafka 소개](https://kafka.apache.org/40/getting-started/introduction/)

### 3. Kafka와 RabbitMQ 비교

| 항목 | Kafka | RabbitMQ의 일반적인 큐 |
| --- | --- | --- |
| 소비 이후 | 보관 정책에 따라 로그를 유지하고, 보관 범위 안에서 다시 읽을 수 있다. | 컨슈머가 ACK를 보내면 큐에서 메시지를 제거한다. |
| 전달 방식 | 컨슈머가 메시지를 가져오는 Pull 방식이다. | 브로커가 메시지를 전달하는 Push 방식이 일반적이다. Prefetch로 미확인 전달 수를 제한할 수 있다. |
| 라우팅 | 프로듀서가 토픽을 지정하고, 키 등을 기준으로 파티션을 정할 수 있다. | Exchange가 바인딩 규칙에 따라 메시지를 큐로 전달한다. |
| 활용 예 | 예약 이벤트를 여러 서비스에서 독립적으로 소비하거나 과거 로그를 재처리한다. | 라우팅 규칙에 따라 작업을 큐로 보내고 워커가 처리 결과를 확인한다. |

[Apache Kafka 소개](https://kafka.apache.org/40/getting-started/introduction/) · [RabbitMQ 큐와 전달 방식](https://www.rabbitmq.com/docs/queues)

### 4. DDIA 6장과 연결하기

Kafka에서 파티션은 논리적인 로그 단위이고 브로커는 파티션을 보관하는 노드다. 복제된 파티션에서는 리더가 쓰기 요청을 처리하고 팔로워가 리더의 로그를 복제한다. 클라이언트는 브로커에서 토픽과 파티션의 메타데이터를 받아 현재 파티션 리더를 찾는다. 리더가 바뀌면 메타데이터를 갱신해 새 리더에게 요청할 수 있다. [Apache Kafka 설계 문서](https://kafka.apache.org/40/design/design/)

과거 Kafka는 클러스터 메타데이터 관리에 ZooKeeper를 사용했다. KRaft 모드에서는 Kafka 컨트롤러들이 메타데이터 로그를 복제하고, 이 로그에 파티션 리더와 복제본 배치 같은 정보를 기록한다. 예약 이벤트는 브로커의 데이터 파티션에 별도로 복제된다. Kafka 4.0부터는 KRaft 모드만 지원한다. [Apache Kafka 4.0 업그레이드 문서](https://kafka.apache.org/40/getting-started/upgrade/)

Raft에서는 후보가 투표권을 가진 노드 과반수의 표를 얻어 리더가 된다. 리더는 로그를 복제하고, 현재 임기(term)에 추가한 항목이 과반수에 저장되면 해당 항목을 커밋할 수 있다. 임기 번호를 통해 노드는 이전 임기의 리더가 보낸 요청을 거부할 수 있다. 컨트롤러가 3대라면 과반수는 2대, 5대라면 3대다. [Raft 논문](https://raft.github.io/raft.pdf)

## 남은 질문

- 예약 상태가 DB에 저장된 직후 Kafka 발행이 실패하면, 누락된 이벤트를 어떻게 감지하고 복구할 수 있을까?
- 통지 서비스가 문자 발송에 성공했지만 오프셋을 커밋하기 전에 종료되면, 재처리 시 중복 발송을 어떻게 막을 수 있을까?

## 참고 자료

- DDIA 5장 복제, 6장 파티셔닝과 요청 라우팅
- [여기어때 기술블로그 · Apache Kafka를 사용하여 EDA 적용하기](https://techblog.gccompany.co.kr/apache-kafka%EB%A5%BC-%EC%82%AC%EC%9A%A9%ED%95%98%EC%97%AC-eda-%EC%A0%81%EC%9A%A9%ED%95%98%EA%B8%B0-bf263c79efd0)
- [Apache Kafka · Introduction](https://kafka.apache.org/40/getting-started/introduction/)
- [Apache Kafka · Design](https://kafka.apache.org/40/design/design/)
- [Apache Kafka · Kafka 4.0 업그레이드](https://kafka.apache.org/40/getting-started/upgrade/)
- [RabbitMQ · Queues](https://www.rabbitmq.com/docs/queues)
- [Diego Ongaro, John Ousterhout · In Search of an Understandable Consensus Algorithm](https://raft.github.io/raft.pdf)
