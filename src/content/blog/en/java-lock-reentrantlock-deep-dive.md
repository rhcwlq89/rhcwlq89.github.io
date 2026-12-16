---
title: "Java Locks Under the Hood: synchronized, ReentrantLock (AQS), StampedLock, and Virtual Threads"
description: "Deep dive into ReentrantLock reentrancy, AQS internals (CAS, FIFO wait queue, LockSupport), tryLock/Condition/fairness trade-offs, ReadWriteLock vs. StampedLock, and Java 21 pinning vs. Java 24 JEP 491."
pubDate: "2026-12-17T04:00:00+09:00"
lang: en
tags: ["Java", "Concurrency", "ReentrantLock", "AQS", "Virtual Threads", "Spring Boot", "Backend"]
heroImage: "../../../assets/JavaLockDeepDiveGuide.png"
---

## Introduction

Java concurrency advice often boils down to a one-liner: *"Use `ReentrantLock` instead of `synchronized`."*
With Java 21 Virtual Threads, `ReentrantLock` became even more prominent as the standard workaround for monitor pinning—yet few guides explain **what reentrancy actually means, how AQS works internally, or how Java 24/25 JEP 491 changes the trade-off**.

Using locks without understanding their mechanics leads to subtle bugs: forgetting `try-finally` creates permanent deadlocks, and blindly enabling `fair = true` silently cuts throughput.

This guide breaks down `ReentrantLock` reentrancy, the **AQS (AbstractQueuedSynchronizer)** engine, three capabilities `synchronized` lacks, `ReadWriteLock` vs. `StampedLock`, and Virtual Thread pinning through JEP 491.
For higher-level `java.util.concurrent` primitives, see [Java Concurrency Practical Patterns](/en/blog/java-concurrent-practical-patterns); for multi-pod distributed locking, see [Spring Boot Practical Guide Part 1](/en/blog/springboot-practical-guide-1).

---

## TL;DR

- <strong>Reentrancy lets a thread re-acquire a lock it already holds</strong> — an internal hold count increments per acquisition and releases the lock only once `unlock()` matches every `lock()`.
- <strong>`ReentrantLock` runs on AQS (CAS `state` + FIFO wait queue + `LockSupport.park/unpark`)</strong> — pure Java state management unlocks finer control than JVM monitors.
- <strong>Pick `ReentrantLock` over `synchronized` when you need `tryLock(timeout)`, `lockInterruptibly()`, or multiple `Condition` queues</strong> — always place `lock()` right before `try` and `unlock()` inside `finally`.
- <strong>Keep the default nonfair mode for throughput</strong> — fair mode (`new ReentrantLock(true)`) prevents starvation at the cost of extra context switching.
- <strong>Java 21 required `ReentrantLock` around blocking I/O on Virtual Threads; Java 24/25 (JEP 491) fixes `synchronized` pinning</strong> — even on Java 25, `ReentrantLock` remains the right tool whenever timeouts, interrupts, or multiple conditions matter.

---

## 1. Reentrancy and the `try-finally` Rule

### 1.1 Why Reentrancy Matters

A thread holding a lock frequently calls another method guarded by the same lock. Without reentrancy, that thread would deadlock waiting on itself.

Both `ReentrantLock` and `synchronized` track the owning thread and an integer `holdCount`. Re-entering increments `holdCount`; other threads can acquire the lock only after matching `unlock()` calls bring `holdCount` back to `0`.

### 1.2 Exact `lock()` Placement

Unlike `synchronized`, `ReentrantLock` never auto-releases on exception. Always acquire the lock immediately before `try` and release it in `finally`:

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

- Putting `lock.lock()` inside `try` risks invoking `unlock()` even if acquisition failed, throwing `IllegalMonitorStateException`.
- With `tryLock()`, enter the `try-finally` block only inside the `true` branch.

---

## 2. Inside AQS (AbstractQueuedSynchronizer)

`ReentrantLock`, `Semaphore`, `CountDownLatch`, and `ReentrantReadWriteLock` all share **AQS** as their synchronization core:

1. **`volatile int state`**: tracks lock ownership and reentrant hold count (`0` = unlocked, `>= 1` = locked).
2. **CAS (Compare-And-Swap)**: atomically transitions `state` from `0` to `1` to claim the lock without kernel involvement on the uncontended path.
3. **CLH-variant FIFO wait queue + `LockSupport`**: threads that lose CAS enqueue as nodes and suspend via `LockSupport.park()`; `unlock()` wakes the next eligible node with `LockSupport.unpark()`.

```mermaid
sequenceDiagram
    participant T1 as Thread 1
    participant AQS as AQS (state + FIFO Queue)
    participant T2 as Thread 2

    T1->>AQS: CAS(state: 0 -> 1) succeeds
    Note over T1,AQS: Thread 1 executes critical section (holdCount = 1)
    T2->>AQS: CAS(state: 0 -> 1) fails
    AQS->>T2: Enqueue in FIFO queue & LockSupport.park()
    T1->>AQS: unlock() -> state = 0, unpark() head waiter
    AQS-->>T2: Thread 2 wakes, wins CAS(0 -> 1), runs
```

### Nonfair (Default) vs. Fair Mode

`new ReentrantLock()` defaults to **nonfair** mode. When a lock is released, a thread already running on a CPU core can barge ahead and win CAS before the OS finishes waking a parked queued thread—dramatically reducing context-switch overhead.

| Dimension | Nonfair (`new ReentrantLock()`, default) | Fair (`new ReentrantLock(true)`) |
|-----------|------------------------------------------|----------------------------------|
| **Acquisition** | Allows barging by currently running threads | Strictly queues behind waiting threads |
| **Throughput** | Higher (fewer context switches) | Lower (forced thread wake-ups on every handoff) |
| **Starvation** | Theoretically possible under extreme load | Prevented via FIFO ordering |
| **Recommendation** | Default for 99% of workloads | Strict turn-order or tail-wait SLA requirements |

---

## 3. Three Patterns `synchronized` Cannot Express

### 3.1 Bounded Wait with `tryLock(timeout)`

Fail fast instead of piling up blocked threads behind a slow critical section:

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

- Returning `false` after 500 ms lets callers trigger fallback logic or shed load cleanly.

### 3.2 Interruptible Acquisition (`lockInterruptibly`)

Threads blocked entering a `synchronized` block ignore `Thread.interrupt()`. `lock.lockInterruptibly()` aborts acquisition promptly with `InterruptedException`, keeping graceful shutdowns and request cancellations responsive.

### 3.3 Multiple Wait Queues (`Condition`)

A `synchronized` monitor exposes only a single wait set (`wait()`/`notifyAll()`), waking unrelated threads together. `ReentrantLock` creates distinct `Condition` queues (such as `notEmpty` and `notFull` inside `ArrayBlockingQueue`) so producers wake only consumers and vice versa.

---

## 4. `ReentrantReadWriteLock` vs. `StampedLock`

When reads vastly outnumber writes (e.g., 95% reads on a local metadata cache), exclusive locking serializes readers needlessly:

| Lock | Concurrent Reads | Exclusive Writes | Reentrant | Notes |
|------|------------------|------------------|-----------|-------|
| **`synchronized`** | No | Yes | Yes | Simplest syntax; no timeout or interruptible wait |
| **`ReentrantLock`** | No | Yes | Yes | `tryLock`, `Condition`, fairness toggle |
| **`ReentrantReadWriteLock`** | Yes | Yes | Yes | Good for read-heavy caches; writer starvation risk under constant reads |
| **`StampedLock`** | Optimistic (lock-free) | Yes | **No** | Fastest under heavy read contention; non-reentrant, no `Condition` |

`StampedLock.tryOptimisticRead()` reads a version stamp without acquiring a lock, then checks `validate(stamp)` afterward—falling back to `readLock()` only if a concurrent write occurred. Because `StampedLock` is **not reentrant**, never acquire its write lock twice on the same thread.

```mermaid
flowchart TD
    Start["Single-JVM Concurrency Control"] --> MultiPod{"Multi-pod / distributed?"}
    MultiPod -- Yes --> Dist["DB locks, Atomic UPDATE,<br/>Redis/Valkey distributed lock (Part 1)"]
    MultiPod -- No --> Simple{"Simple counter or flag?"}
    Simple -- Yes --> Atomic["AtomicLong, LongAdder,<br/>ConcurrentHashMap"]
    Simple -- No --> ReadHeavy{"90%+ reads with high contention?"}
    ReadHeavy -- Yes --> RW["ReentrantReadWriteLock or<br/>StampedLock (optimistic read)"]
    ReadHeavy -- No --> Feature{"Need tryLock, interrupt, Condition,<br/>or Java 21 VT I/O guard?"}
    Feature -- Yes --> RL["ReentrantLock"]
    Feature -- No --> Sync["synchronized"]
```

---

## 5. Java 21 Virtual Threads Pinning vs. Java 24/25 JEP 491

As covered in [Spring Boot Practical Guide Part 9](/en/blog/springboot-practical-guide-9), `synchronized` and `ReentrantLock` behaved differently on Java 21 Virtual Threads because of their underlying wait mechanisms:

- **Java 21 `synchronized`**: relies on native C++ JVM object monitors; blocking on I/O inside a `synchronized` block **pins** the Virtual Thread to its OS carrier thread.
- **`ReentrantLock`**: delegates parking to pure-Java AQS and `LockSupport.park()`, allowing the Virtual Thread to **unmount** cleanly onto the heap so another Virtual Thread takes the carrier immediately.
- **Java 24 / 25 LTS (JEP 491)**: *Synchronize Virtual Threads without Pinning* updates JVM monitors so `synchronized` unmounts cleanly too.

Practical 2026 rule:
- **Java 21 LTS**: replace `synchronized` blocks wrapping I/O with `ReentrantLock`.
- **Java 25 LTS**: keep simple in-memory guards on `synchronized` if you prefer, and choose `ReentrantLock` whenever you need timeouts, interruptibility, or `Condition` queues.

---

## Recap

`ReentrantLock` is not merely a verbose replacement for `synchronized`—it exposes AQS-powered control over waiting, timeouts, interrupts, and condition queues:

- **Reentrancy & safety (§1)**: tracks re-entry via hold count; always pair `lock()` with `try-finally` `unlock()`.
- **AQS & fairness (§2)**: combines CAS, a FIFO wait queue, and `LockSupport`; keep nonfair mode by default for throughput.
- **Choosing the right lock (§3–§5)**: use `synchronized` for simple guards, `ReentrantLock` for timeouts/interrupts/conditions or Java 21 Virtual Thread I/O, `ReadWriteLock`/`StampedLock` for read-dominated caches, and DB/distributed locks across multiple pods.

---

## Appendix

### Glossary

| Term | Definition |
|------|------------|
| **Reentrancy** | Property allowing a thread holding a lock to re-acquire it without deadlocking by incrementing a hold count |
| **AQS (AbstractQueuedSynchronizer)** | Java concurrency framework built on `volatile int state`, CAS, and a FIFO queue backing `ReentrantLock`, `Semaphore`, and `CountDownLatch` |
| **CAS (Compare-And-Swap)** | Atomic CPU instruction updating a memory value only if it matches an expected value |
| **Pinning** | Condition where a blocked Virtual Thread cannot unmount from its OS carrier thread |
| **JEP 491** | Java 24 enhancement eliminating Virtual Thread carrier pinning inside `synchronized` blocks |

### Related Guides and Official References

- [Java Concurrency Practical Patterns](/en/blog/java-concurrent-practical-patterns) — `ExecutorService`, `CompletableFuture`, `Semaphore`, and `BlockingQueue`
- [Spring Boot Practical Guide Part 1: Concurrency & Inventory](/en/blog/springboot-practical-guide-1) — DB locks and distributed lock boundaries across pods
- [Spring Boot Practical Guide Part 9: Virtual Threads & Runtime Tuning](/en/blog/springboot-practical-guide-9) — Java 21/25 Virtual Threads, HikariCP sizing, and `ScopedValue`
- [OpenJDK JEP 491: Synchronize Virtual Threads without Pinning](https://openjdk.org/jeps/491)
- [Java `ReentrantLock` Javadoc](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/util/concurrent/locks/ReentrantLock.html)
- [Java `AbstractQueuedSynchronizer` Javadoc](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/util/concurrent/locks/AbstractQueuedSynchronizer.html)
