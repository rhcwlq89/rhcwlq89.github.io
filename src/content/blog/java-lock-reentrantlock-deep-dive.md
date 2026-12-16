---
title: "Java 락 내부 동작과 선택 기준: synchronized · ReentrantLock(AQS) · StampedLock과 Virtual Threads"
description: "ReentrantLock 재진입 원리와 AQS 내부 동작, tryLock·Condition·Fair/Nonfair, ReadWriteLock·StampedLock 비교, Java 21 Virtual Threads 피닝과 JEP 491 변화까지 정리합니다."
pubDate: 2026-12-17T04:00:00+09:00
tags:
  - Java
  - Concurrency
  - ReentrantLock
  - AQS
  - Virtual Threads
  - Spring Boot
  - Backend
heroImage: "../../assets/JavaLockDeepDiveGuide.png"
---

## 서론

Java 동시성 코드를 다루다 보면 "`synchronized` 대신 `ReentrantLock`을 써라"는 조언을 자주 만난다.
특히 Java 21 Virtual Threads 환경에서는 `synchronized` 피닝 때문에 `ReentrantLock`이 단골 해결책으로 나오지만, 정작 **`Reentrant`가 정확히 무엇을 뜻하는지, 내부가 어떻게 동작하는지, `Java 24/25`에서는 왜 이야기가 달라지는지**까지 정리해 둔 글은 드물다.

락을 도구 이름만 외워서 쓰면 `try-finally` 누락으로 영구 데드락을 만들거나, 공정 락(`fair = true`)을 습관처럼 켜서 처리량을 떨어뜨리기 쉽다.

이 글은 `ReentrantLock`의 재진입 원리와 내부 엔진 **AQS(AbstractQueuedSynchronizer)**, `synchronized`가 못 하는 세 가지 실전 패턴, `ReadWriteLock`·`StampedLock` 확장, 그리고 Virtual Threads 피닝과 JEP 491 변화까지 한 번에 정리한다.
`ExecutorService`·`Semaphore` 같은 상위 `java.util.concurrent` 패턴은 [Java 동시성 실전 패턴](/blog/java-concurrent-practical-patterns)에서, 분산 환경 락 경계는 [스프링부트 실무 가이드 1편](/blog/springboot-practical-guide-1)에서 다룬다.

---

## TL;DR

- <strong>`Reentrant`는 이미 락을 쥔 스레드가 같은 락에 다시 들어올 수 있다는 뜻이다</strong> — 내부 hold count만 1씩 올리고, 획득한 횟수만큼 `unlock()`을 호출해야 비로소 락을 반납한다.
- <strong>`ReentrantLock`은 내부에서 AQS(CAS 상태 값 + FIFO 대기 큐 + `LockSupport.park/unpark`)로 동작한다</strong> — JVM 모니터(`monitorenter`)가 아니라 순수 Java 코드 기반이라 제어 지점이 훨씬 풍부하다.
- <strong>타임아웃(`tryLock`), 인터럽트 취소(`lockInterruptibly`), 다중 대기 조건(`Condition`)이 필요할 때 `synchronized` 대신 선택한다</strong> — 반드시 `lock()` 직후 `try { ... } finally { lock.unlock(); }` 패턴을 지킨다.
- <strong>기본값인 불공정 락(`Nonfair`)이 공정 락(`Fair`)보다 처리량이 훨씬 높다</strong> — 스레드 기아 현상을 반드시 막아야 하는 특수 경우가 아니라면 기본값(`new ReentrantLock()`)을 유지한다.
- <strong>Java 21 Virtual Threads에서는 I/O 구간 피닝을 피하려고 `ReentrantLock`이 필수였지만, Java 24/25(JEP 491)부터 `synchronized` 피닝도 해소했다</strong> — 다만 타임아웃·인터럽트·다중 조건이 필요하면 여전히 `ReentrantLock`이 정답이다.

---

## 1. Reentrant(재진입)와 `try-finally` 절대 원칙

### 1.1 재진입이 없으면 생기는 일

같은 스레드가 락을 잡은 상태에서 동일한 락을 요구하는 다른 메서드를 재귀·중첩 호출하는 상황은 실무에서 매우 흔하다.
만약 락이 재진입을 허용하지 않으면 스레드가 **자기 자신이 쥔 락을 풀리길 기다리는 셀프 데드락**에 빠진다.

`ReentrantLock`과 `synchronized`는 모두 재진입을 지원한다.
락을 처음 획득하면 소유 스레드를 기록하고 `holdCount`를 `1`로 올린다.
같은 스레드가 다시 `lock()`을 부르면 즉시 통과하고 `holdCount`가 `2`가 되며, `unlock()`을 두 번 호출해 `holdCount`가 `0`이 될 때 비로소 다른 스레드가 진입한다.

### 1.2 `lock()` 위치와 `try-finally`

`synchronized`는 블록을 빠져나가면 예외가 터져도 JVM이 락을 자동 해제한다.
반면 `ReentrantLock`은 개발자가 직접 `unlock()`을 호출해야 하므로, **`lock()`은 `try` 바깥 바로 위에 두고 `unlock()`은 반드시 `finally` 첫 줄에 둔다.**

```java
public void withdraw(long amount) {
    lock.lock();
    try {
        validateBalance(amount);
        balance -= amount;
    } finally {
        lock.unlock();
    }
}
```

- `lock.lock()`을 `try` 안쪽에 넣으면 락 획득 자체가 실패했을 때도 `finally`의 `lock.unlock()`이 실행해 `IllegalMonitorStateException`이 터진다.
- `tryLock()`을 쓸 때는 반환값이 `true`인 분기 안에서만 `try-finally`로 `unlock()`을 감싼다.

---

## 2. 내부 엔진 AQS (AbstractQueuedSynchronizer)

`ReentrantLock`, `Semaphore`, `CountDownLatch`, `ReentrantReadWriteLock`은 모두 내부 동기화 엔진으로 <strong>AQS(AbstractQueuedSynchronizer)</strong>를 공유한다.
AQS의 구조는 세 가지 요소로 요약한다.

1. **`volatile int state`**: 락의 현재 상태와 재진입 횟수(`0`이면 미점유, `1` 이상이면 점유 중)를 저장한다.
2. **CAS(Compare-And-Swap)**: `state`가 `0`일 때 원자적으로 `1`로 바꾸며 락을 선점한다.
3. **CLH 변형 FIFO 양방향 대기 큐 + `LockSupport`**: CAS에 실패한 스레드를 노드로 만들어 큐에 줄 세우고 `LockSupport.park()`로 재운 뒤, 점유 스레드가 `unlock()`할 때 다음 노드를 `LockSupport.unpark()`로 깨운다.

```mermaid
sequenceDiagram
    participant T1 as Thread 1
    participant AQS as AQS (state + FIFO Queue)
    participant T2 as Thread 2

    T1->>AQS: CAS(state: 0 -> 1) 성공
    Note over T1,AQS: Thread 1 임계 영역 실행 (holdCount = 1)
    T2->>AQS: CAS(state: 0 -> 1) 실패
    AQS->>T2: FIFO 큐 노드 등록 후 LockSupport.park() 대기
    T1->>AQS: unlock() -> state = 0, 대기 큐 선두 unpark()
    AQS-->>T2: Thread 2 기상 후 CAS(0 -> 1) 성공 · 실행
```

### Nonfair(기본값) vs Fair 공정성 트레이드오프

`new ReentrantLock()`의 기본값은 <strong>불공정 락(`Nonfair`)</strong>이다.
락이 막 풀린 순간 대기 큐에서 잠든 스레드를 OS가 깨우는(컨텍스트 스위칭) 찰나에, 이미 CPU 위에서 돌고 있던 신규 스레드가 새치기(Barging)해 CAS를 성공하면 바로 처리하고 끝낸다.

| 구분 | Nonfair (`new ReentrantLock()`, 기본값) | Fair (`new ReentrantLock(true)`) |
|------|----------------------------------------|----------------------------------|
| **동작 방식** | 락 해제 직후 실행 중인 스레드의 새치기 허용 | 대기 큐가 비어 있지 않으면 무조건 큐 뒤로 줄 서기 |
| **처리량 (Throughput)** | 높음 (컨텍스트 스위칭 최소화) | 낮음 (매번 대기 스레드 기상·전환 비용 발생) |
| **기아 현상 (Starvation)** | 이론상 장시간 대기 가능 | 선입선출 보장으로 기아 방지 |
| **실무 권장** | 99%의 일반 동시성 제어 기본값 | 결제 순번·특정 대기 시간 SLA 보장이 필수인 특수 구간 |

---

## 3. `synchronized`가 못 하는 3가지 실전 패턴

단순한 메모리 임계 영역 보호라면 `synchronized`가 코드도 짧고 실수할 여지가 적다.
아래 세 가지 중 하나라도 필요할 때 `ReentrantLock`으로 넘어간다.

### 3.1 타임아웃 락 (`tryLock`) — 무한 대기 차단

외부 장애나 긴 작업 때문에 스레드가 영원히 묶이지 않도록 대기 시간 상한을 건다.

```java
public boolean tryProcessOrder(long orderId) throws InterruptedException {
    if (!lock.tryLock(500, TimeUnit.MILLISECONDS)) {
        return false;
    }
    try {
        processOrder(orderId);
        return true;
    } finally {
        lock.unlock();
    }
}
```

- 500ms 안에 락을 못 얻으면 빠르게 실패 응답이나 폴백 경로로 빠져 스레드 풀 고갈을 막는다.

### 3.2 인터럽트 가능한 락 (`lockInterruptibly`)

`synchronized` 대기 중인 스레드는 `Thread.interrupt()`를 보내도 락을 얻기 전까지 깨어나지 않는다.
반면 `lock.lockInterruptibly()`는 애플리케이션 종료(Graceful Shutdown)나 요청 취소 시 `InterruptedException`으로 즉시 대기를 빠져나온다.

### 3.3 다중 대기 조건 (`Condition`)

`synchronized`의 `wait()`/`notifyAll()`은 대기 큐가 객체당 하나뿐이라 생산자와 소비자가 뒤섞여 전부 깨어나는 비효율이 생긴다.
`ReentrantLock`은 `lock.newCondition()`으로 `notEmpty`와 `notFull`처럼 조건별 대기 큐를 분리해 필요한 스레드만 정확히 깨운다(`ArrayBlockingQueue` 내부 구현 방식이다).

---

## 4. 확장 락 비교: `ReentrantReadWriteLock`과 `StampedLock`

데이터를 읽는 스레드가 쓰는 스레드보다 압도적으로 많다면(예: 읽기 95%, 쓰기 5% 로컬 메타데이터 캐시) 배타 락 하나로 모든 읽기를 줄 세울 필요가 없다.

| 락 종류 | 읽기 동시성 | 쓰기 배타성 | 재진입 | 특징 및 주의점 |
|--------|-----------|-----------|--------|--------------|
| **`synchronized`** | 불가 | 배타 | 지원 | 문법 단순, 타임아웃·인터럽트 미지원 |
| **`ReentrantLock`** | 불가 | 배타 | 지원 | `tryLock`, `Condition`, 공정성 제어 |
| **`ReentrantReadWriteLock`** | 다중 읽기 동시 허용 | 배타 | 지원 | 쓰기 요청이 많으면 쓰기 기아 또는 락 전환 비용 증가 |
| **`StampedLock`** | 낙관적 읽기(Lock-free) | 배타 | **미지원** | 읽기 압도적 구간에서 최고 성능, 재진입 불가·`Condition` 미지원 |

`StampedLock`의 `tryOptimisticRead()`는 실제 락을 걸지 않고 버전 스탬프만 읽은 뒤, 읽기가 끝난 시점에 `validate(stamp)`로 그사이 쓰기가 끼어들었는지 검사한다.
검증에 실패할 때만 비관적 읽기 락(`readLock()`)으로 폴백하므로 읽기 경합이 심한 인메모리 캐시에서 탁월하다.
단, `StampedLock`은 **재진입을 지원하지 않으므로** 같은 스레드가 쓰기 락을 두 번 잡으면 즉시 데드락이 난다.

```mermaid
flowchart TD
    Start["JVM 단일 프로세스 동시성 제어"] --> MultiPod{"멀티 Pod · 분산 환경인가?"}
    MultiPod -- 예 --> Dist["DB 락 · Atomic UPDATE ·<br/>Redis/Valkey 분산 락 (실무 가이드 1편)"]
    MultiPod -- 아니오 --> Simple{"단순 카운터 · 상태 플래그인가?"}
    Simple -- 예 --> Atomic["AtomicLong · LongAdder ·<br/>ConcurrentHashMap"]
    Simple -- 아니오 --> ReadHeavy{"읽기 90% 이상 고경합 캐시인가?"}
    ReadHeavy -- 예 --> RW["ReentrantReadWriteLock 또는<br/>StampedLock (낙관적 읽기)"]
    ReadHeavy -- 아니오 --> Feature{"tryLock · 인터럽트 · Condition 또는<br/>Java 21 VT I/O 구간인가?"}
    Feature -- 예 --> RL["ReentrantLock"]
    Feature -- 아니오 --> Sync["synchronized"]
```

---

## 5. Java 21 Virtual Threads 피닝과 Java 24/25 JEP 491

[스프링부트 실무 가이드 9편](/blog/springboot-practical-guide-9)에서 다뤘듯, Java 21 Virtual Threads 도입 시 `synchronized`가 도마 위에 오른 이유는 **네이티브 모니터와 AQS의 대기 방식 차이** 때문이다.

- **Java 21의 `synchronized`**: JVM 내부 C++ 오브젝트 모니터를 점유한다. 블록 안에서 DB 조회나 HTTP 호출 같은 블로킹 I/O를 만나면 가상 스레드가 OS 캐리어 스레드에서 내려오지 못하고 묶이는 **피닝(Pinning)** 현상이 발생한다.
- **`ReentrantLock`**: 순수 Java 코드인 AQS 위에서 `LockSupport.park()`를 호출한다. 가상 스레드가 `LockSupport.park()`를 만나면 힙에 스택 프레임을 보관하고 OS 캐리어 스레드에서 깔끔하게 <strong>언마운트(Unmount)</strong>해 다른 가상 스레드가 즉시 CPU를 이어받는다.
- **Java 24 / 25 LTS (JEP 491)**: *Synchronize Virtual Threads without Pinning*이 정식 반영하면서 `synchronized` 모니터도 캐리어 스레드에서 정상적으로 언마운트하도록 JVM을 개선했다.

따라서 2026년 기준 선택 기준은 명확하다.

- **Java 21 LTS 운영 팀**: I/O를 감싸는 `synchronized` 블록은 반드시 `ReentrantLock`으로 교체한다.
- **Java 25 LTS 환경**: 피닝 회피만을 위해 모든 `synchronized`를 바꿀 필요는 없지만, `tryLock` 타임아웃·인터럽트·`Condition`이 필요하거나 세밀한 제어권이 중요하면 여전히 `ReentrantLock`을 선택한다.

---

## 정리

`ReentrantLock`은 단순히 "`synchronized`의 대안"이 아니라 **AQS 위에서 대기·타임아웃·인터럽트·조건 분기를 직접 통제하는 도구**다.

- **재진입과 해제 원칙 (1절)**: 같은 스레드의 중복 진입은 hold count로 추적하며, `lock()` 직후 `try-finally`로 `unlock()`을 보장한다.
- **AQS와 공정성 (2절)**: CAS + FIFO 대기 큐 + `LockSupport`로 동작하며, 특별한 기아 방지 요구가 없으면 처리량이 높은 기본값(Nonfair)을 쓴다.
- **실전 선택 기준 (3~5절)**: 단순 보호는 `synchronized`, 타임아웃·인터럽트·다중 조건·Java 21 VT I/O 보호는 `ReentrantLock`, 읽기 압도적 로컬 캐시는 `ReadWriteLock`/`StampedLock`, 멀티 Pod 환경은 DB 락·분산 락으로 나눈다.

---

## 부록

### 핵심 용어집

| 용어 | 설명 |
|------|------|
| **Reentrant (재진입)** | 이미 락을 점유한 스레드가 같은 락을 다시 요청할 때 데드락 없이 hold count만 증가시켜 통과하는 성질 |
| **AQS (AbstractQueuedSynchronizer)** | `volatile int state`, CAS, FIFO 대기 큐로 `ReentrantLock`·`Semaphore`·`CountDownLatch`를 구현하는 Java 동기화 프레임워크 |
| **CAS (Compare-And-Swap)** | 기대값과 현재 메모리 값이 일치할 때만 새 값으로 원자적 교체하는 CPU 수준 락 프리 명령 |
| **Pinning (피닝)** | Virtual Thread가 블로킹 시 OS Carrier Thread에서 언마운트하지 못하고 점유한 채 대기하는 현상 |
| **JEP 491** | Java 24에서 정식 도입해 `synchronized` 블록 내부 블로킹 시 발생하던 Virtual Thread 피닝을 해소한 개선안 |

### 관련 글과 공식 참고 자료

- [Java 동시성 실전 패턴: java.util.concurrent 7선](/blog/java-concurrent-practical-patterns) — `ExecutorService`, `CompletableFuture`, `Semaphore`, `BlockingQueue` 패턴
- [스프링부트 실무 가이드 1편: 동시성 제어와 재고 관리](/blog/springboot-practical-guide-1) — 멀티 Pod 환경의 DB 락·분산 락 경계 설계
- [스프링부트 실무 가이드 9편: Virtual Threads와 런타임 튜닝](/blog/springboot-practical-guide-9) — Java 21/25 Virtual Threads, HikariCP 사이징, `ScopedValue`
- [OpenJDK JEP 491: Synchronize Virtual Threads without Pinning](https://openjdk.org/jeps/491)
- [Java `ReentrantLock` 공식 Javadoc](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/util/concurrent/locks/ReentrantLock.html)
- [Java `AbstractQueuedSynchronizer` 공식 Javadoc](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/util/concurrent/locks/AbstractQueuedSynchronizer.html)
