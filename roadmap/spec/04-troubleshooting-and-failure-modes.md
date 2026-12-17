# 04 — Troubleshooting & Failure Modes Playbook

In a Java microservices architecture backed by Apache Kafka, **the happy path is easy**—everything works on a quiet laptop when all 5 services are healthy and every message arrives once in order. The architecture only proves its worth when things break.

This document catalogs **12 concrete failure modes** (`FAIL-01` through `FAIL-12`) that routinely occur in this domain. For each failure mode, it explains:
1. **How it happens** (the mechanics of the failure).
2. **How to recognize and diagnose it** (troubleshooting signals in logs, databases, APIs, JVM state, and Kafka).
3. **What your system must do instead** (acceptance criteria).
4. **What to research** (deliberately withholding the turnkey solution so you can design the mitigation yourself).

---

## Quick Index of Failure Modes

| ID | Failure Mode | Primary Invariants Threatened | Category |
| :--- | :--- | :--- | :--- |
| **`FAIL-01`** | The Phantom Truckload (Premature Irreversible Replenishment) | `INV-01`, `INV-06`, `INV-08` | Causal / Decoupling Bug |
| **`FAIL-02`** | Duplicate Processing & Double Side Effects | `INV-02`, `INV-03`, `INV-04`, `INV-07` | Delivery Semantics / Idempotency |
| **`FAIL-03`** | Out-of-Order State Corruption | `INV-03`, `INV-05` | Ordering / Partitioning |
| **`FAIL-04`** | Split-Brain Dual Write (DB vs. Broker Crash) | `INV-02`, `INV-03`, `INV-04`, `NFR-02` | Atomicity / Durability |
| **`FAIL-05`** | Synchronous Cascade Failure (Thread Pool Exhaustion) | `NFR-01`, `NFR-05`, `FR-20` | Sync Over-Coupling |
| **`FAIL-06`** | Zombie Stock Reservations (Leaked Perishable Stock) | `INV-03`, `FR-10` | Partial Failure / Timeout |
| **`FAIL-07`** | Poison Pill & Head-of-Line Partition Blocking | `NFR-02`, `NFR-05` | Error Handling / Serialization |
| **`FAIL-08`** | Consumer Rebalance Storm & Infinite Reprocessing | `INV-07`, `NFR-05` | Kafka Consumer Lifecycle |
| **`FAIL-09`** | Naive Retry Storm / Thundering Herd | `NFR-05` | Resilience / Backpressure |
| **`FAIL-10`** | Lost Correlation & Distributed Blindness | `NFR-06` | Observability |
| **`FAIL-11`** | Client Timeout Retry Amplification (Double Order) | `INV-02`, `INV-07`, `FR-06` | API Edge Idempotency |
| **`FAIL-12`** | Concurrent Inventory Race (Oversell / Duplicate PO) | `INV-03`, `INV-08` | Concurrency Control |

---

## Detailed Failure Scenarios & Diagnostic Playbooks

### `FAIL-01` — The Phantom Truckload (Premature Irreversible Replenishment)
- **Threatens:** `INV-01`, `INV-06`, `INV-08`
- **How It Happens:** A customer submits a typo order (e.g., 180 or 10,000 crates of `SKU-AVO-01`). `inventory-service` evaluates the order before payment is confirmed and emits a low-stock signal to `warehouse-service`, which dispatches an irreversible supplier PO. Milliseconds later, `payment-service` declines the card and `notification-service` emails the customer. The order is dead, yet truckloads of perishable avocados are now on their way to expire.
- **Observable Symptoms:**
  - `GET /api/v1/orders/{orderId}` shows `REJECTED_PAYMENT` (or `REJECTED_VALIDATION`).
  - `GET /api/v1/notifications?orderId={orderId}` shows `ORDER_DECLINED`.
  - **Yet** `GET /api/v1/warehouse/replenishments?sku=SKU-AVO-01` contains a `DISPATCHED` PO whose `triggeringOrderId` matches the rejected order (or whose timestamp immediately follows it).
- **Diagnostic Checklist:**
  1. Pull all logs matching the order's `correlationId` across all 5 services and sort by UTC timestamp.
  2. Compare the timestamp of the replenishment trigger against the timestamp of `PaymentApproved` (if any exists).
  3. Inspect `GET /api/v1/inventory/skus/{sku}/movements?orderId={orderId}` to see whether a `RESERVED` movement erroneously fired a replenishment evaluation instead of waiting for `COMMITTED`.
- **Pass Criteria:** Zero `DISPATCHED` (or created) replenishment POs for any unpaid, declined, cancelled, or validation-rejected order.
- **Research Direction:** How do you enforce causal dependencies across microservices without turning the whole platform into a synchronous chain? How should tentative state vs. committed state be modeled across domain boundaries?

---

### `FAIL-02` — Duplicate Processing & Double Side Effects
- **Threatens:** `INV-02`, `INV-03`, `INV-04`, `INV-07`
- **How It Happens:** A consumer processes a message (charges a card, deducts stock, dispatches a PO, or sends an email) and commits its local database transaction—then crashes or loses its consumer group membership **before** committing its Kafka offset. Another instance receives the exact same message again and executes the side effect a second time. Alternatively, a producer retries after a network timeout when the broker had already appended the original message.
- **Observable Symptoms:**
  - Customer balance in `GET /api/v1/payments/accounts/{accountId}` dropped by `2x` the order total.
  - `GET /api/v1/inventory/skus/{sku}/movements?orderId={orderId}` shows two `COMMITTED` rows for the same `orderId`.
  - `GET /api/v1/notifications?orderId={orderId}` shows 2+ identical confirmation/decline notifications.
  - `GET /api/v1/warehouse/replenishments` shows duplicate POs for the same shortage event.
- **Diagnostic Checklist:**
  1. Check consumer group logs for recent rebalances, JVM restarts, or `CommitFailed` errors around the incident window.
  2. Inspect the Kafka topic partition for duplicate records sharing the same `messageId` or `orderId` (producer-side duplication) versus a single Kafka record processed twice at the same offset (consumer-side redelivery).
  3. Compare DB write timestamps against consumer offset commit timestamps.
- **Pass Criteria:** Replaying the same message 10 times produces the exact same DB state, balances, stock counts, PO count, and notification count as processing it once.
- **Research Direction:** Where do duplicates originate on the producer side vs. the consumer side? How do you guarantee deduplication is atomic with the business database write?

---

### `FAIL-03` — Out-of-Order State Corruption
- **Threatens:** `INV-03`, `INV-05`
- **How It Happens:** Two messages for the same `orderId` (e.g., `OrderCreated` and `OrderCancelled`, or `PaymentDeclined` and a late retry of `OrderProcessing`) land on different partitions—or are processed concurrently by an unmanaged thread pool inside a consumer—so the older event is applied *after* the newer terminal event. As a result, a `CANCELLED` or `REJECTED_PAYMENT` order flips back into `PROCESSING` or `CONFIRMED`.
- **Observable Symptoms:**
  - `GET /api/v1/orders/{orderId}` shows a nonsensical `history` array (e.g., `CANCELLED` followed by `PENDING`, or `REJECTED_PAYMENT` overwritten by `CONFIRMED`).
  - Downstream services disagree on whether the order succeeded or failed.
- **Diagnostic Checklist:**
  1. Inspect the Kafka record keys and partition numbers for all events sharing the affected `orderId` (or `sku`). Did events for the same entity land on different partitions?
  2. Check whether the consumer hands messages off to an asynchronous Java executor/thread pool before ordering is enforced.
  3. Check whether the state update SQL/code unconditionally overwrites `status` without validating allowed state transitions or version numbers.
- **Pass Criteria:** Events for the same `orderId` are strictly ordered, AND even if an out-of-order message arrives (e.g., from a retry topic or race), domain state machine guards reject illegal backward transitions.
- **Research Direction:** How does Kafka key hashing determine partition assignment? How do producer retries and concurrency settings affect in-partition ordering? Why is defense-in-depth at the state-machine layer still necessary?

---

### `FAIL-04` — Split-Brain Dual Write (DB Commit Succeeds, Broker Publish Fails—or Vice Versa)
- **Threatens:** `INV-02`, `INV-03`, `INV-04`, `NFR-02`
- **How It Happens:** Inside a single service method, the application commits a row to its database (e.g., `payment-service` records `APPROVED` and deducts funds) and then attempts to publish a Kafka message—but the JVM crashes (`crashAfterDbCommit`), or the Kafka broker is temporarily unreachable. Alternatively, the service publishes to Kafka *first*, and then the DB transaction rolls back due to a constraint violation.
- **Observable Symptoms:**
  - **Case 1 (DB succeeded, Kafka failed):** `GET /api/v1/payments/orders/{orderId}` shows `APPROVED` and balance was deducted, **but** `GET /api/v1/orders/{orderId}` remains stuck in `PENDING` forever and no Kafka event exists for that `orderId`.
  - **Case 2 (Kafka succeeded, DB rolled back):** Downstream services process an event for an order or payment that does not exist in the producer service's database (`404 Not Found`).
- **Diagnostic Checklist:**
  1. Query the source service's DB for the `orderId` and compare against the Kafka topic contents using `correlationId` / `orderId`.
  2. Look for unhandled exceptions between DB commit logs and Kafka producer send/ack logs.
  3. Trigger the `crashAfterDbCommit` fault hook (`POST /internal/faults`) and verify whether the event is eventually published after restart.
- **Pass Criteria:** After triggering `crashAfterDbCommit` and restarting the service, either **both** the DB state and the downstream event eventually exist, or **neither** exists—never a permanent split-brain.
- **Research Direction:** Why can't a standard database transaction and a Kafka `send()` be made atomic with a simple `try/catch`? What architectural patterns reliably bridge local database commits and event publication?

---

### `FAIL-05` — Synchronous Cascade Failure (Thread Pool Exhaustion)
- **Threatens:** `NFR-01`, `NFR-05`, `FR-20`
- **How It Happens:** The opposite anti-pattern to naive async: `order-service` calls downstream services synchronously (especially non-critical ones like `notification-service` or `warehouse-service`) without timeouts, bulkheads, or async decoupling. When `notification-service` slows down to 15 seconds per request, every HTTP worker thread in `order-service` blocks waiting for a response until the thread pool is exhausted and `POST /api/v1/orders` starts timing out for *all* customers.
- **Observable Symptoms:**
  - `POST /api/v1/orders` p95 latency spikes from `<500ms` to `>10s` or returns `503`/`504`.
  - JVM thread dumps on `order-service` show almost all web server threads stuck in `RUNNABLE`/`TIMED_WAITING` on socket reads to a downstream service.
  - `GET /metrics` shows active HTTP threads at 100% and rising queue depth.
- **Diagnostic Checklist:**
  1. Inject `delayMs: 15000` on `notification-service` (and separately on `warehouse-service`) via `POST /internal/faults`.
  2. Send 50 concurrent valid requests to `POST /api/v1/orders`.
  3. Inspect `order-service` response latencies, error rates, and JVM thread pools.
- **Pass Criteria:** Slowness or downtime in `notification-service` or `warehouse-service` has **zero** impact on `POST /api/v1/orders` latency and availability. Any synchronous calls you *do* choose to keep must enforce strict timeouts and fail-fast protection.
- **Research Direction:** How do you draw the line between synchronous request/response and asynchronous decoupling? For hops that remain synchronous, what resilience primitives prevent cascading thread starvation in Java?

---

### `FAIL-06` — Zombie Stock Reservations (Leaked Perishable Stock)
- **Threatens:** `INV-03`, `FR-10`
- **How It Happens:** If your architecture reserves inventory before payment completes, and `payment-service` crashes, times out, or drops a reply (or `order-service` crashes mid-orchestration), the stock remains sitting in `reservedQuantity` indefinitely. For perishable goods, those 150 crates sit locked in software while rotting in the cooler—and legitimate paying customers get rejected with `INSUFFICIENT_STOCK`.
- **Observable Symptoms:**
  - `GET /api/v1/inventory/skus/{sku}` shows `reservedQuantity > 0` long after all active orders have finished or stalled.
  - Legitimate orders fail with `REJECTED_INVENTORY` even though no confirmed orders own that stock.
  - `GET /api/v1/orders/{orderId}` remains stuck in an intermediate state (`PENDING` / `RESERVED`).
- **Diagnostic Checklist:**
  1. Compare `reservedQuantity` on `inventory-service` against the sum of active non-terminal orders in `order-service`.
  2. Query `GET /api/v1/inventory/skus/{sku}/movements` for `RESERVED` entries that have neither a matching `COMMITTED` nor `RELEASED` entry after the reservation window.
- **Pass Criteria:** Every reservation has a bounded lifetime; if payment does not complete within the configured window (or fails), the stock is automatically released back to `availableQuantity`, and late-arriving payment approvals for expired reservations are handled safely (never silently deducting unreserved stock or keeping money without fulfilling).
- **Research Direction:** How do you design expiring reservations and handle the race condition where a reservation expires at the exact millisecond payment finally succeeds?

---

### `FAIL-07` — Poison Pill & Head-of-Line Partition Blocking
- **Threatens:** `NFR-02`, `NFR-05`
- **How It Happens:** A single malformed message (corrupt JSON, missing mandatory field, unexpected schema change, or a deterministic bug on one specific payload) lands in a Kafka partition. A naive consumer catches the exception, refuses to advance the offset, and retries that exact offset forever. Every valid order sitting behind it on the same partition is frozen indefinitely.
- **Observable Symptoms:**
  - Consumer group lag on **one specific partition** climbs continuously while other partitions stay at lag `0`.
  - Service logs repeat the exact same deserialization or validation stack trace every few milliseconds for the same `(topic, partition, offset)`.
  - Healthy orders mapped to that partition never complete.
- **Diagnostic Checklist:**
  1. Inspect Kafka consumer group lag **per partition** (not just total lag). If only 1 partition is climbing, suspect a poison pill.
  2. Check service error logs for repeating identical offset numbers.
  3. Verify whether the error is *permanent* (malformed data / contract violation) vs. *transient* (DB down).
- **Pass Criteria:** A permanently unprocessable message is isolated and routed out of the hot path within bounded attempts (with full diagnostic headers: original topic, partition, offset, exception, `correlationId`), allowing healthy messages behind it to proceed, while operators can inspect and replay once fixed.
- **Research Direction:** How should deserialization failures vs. business exceptions vs. transient infrastructure exceptions be classified? What are the ordering trade-offs when isolating a poison pill?

---

### `FAIL-08` — Consumer Rebalance Storm & Processing Timeouts
- **Threatens:** `INV-07`, `NFR-05`
- **How It Happens:** A Kafka consumer pulls a large batch of messages and performs slow I/O (e.g., synchronous DB locks, slow external calls, or injected 10-second faults) on each record. Processing the batch takes longer than the consumer group's maximum poll interval. The Kafka broker assumes the consumer died, evicts it from the group, triggers a cluster-wide rebalance, and reassigns the partition to another instance—which pulls the **same uncommitted batch**, hits the same slowness, gets evicted again, and enters an infinite rebalance/reprocessing loop!
- **Observable Symptoms:**
  - Consumer logs show repeated partition revocations, group rejoin cycles, and commit failures claiming the consumer is no longer part of the group.
  - Throughput drops to near zero while CPU/DB work stays high (reprocessing the same offsets endlessly).
  - Downstream systems see waves of duplicate processing attempts.
- **Diagnostic Checklist:**
  1. Inject `delayMs` on a consumer via `POST /internal/faults` and send a burst of 20 messages.
  2. Watch consumer group state transitions (`PreparingRebalance`, `CompletingRebalance`) and look for `CommitFailed` / poll-timeout warnings in logs.
  3. Measure `(batch_size * per_record_processing_time)` vs. consumer poll timeout configuration.
- **Pass Criteria:** Slow processing of a burst of messages does not trigger consumer eviction loops or duplicate side effects; consumer group remains stable under injected latency.
- **Research Direction:** How do Kafka consumer heartbeats, poll intervals, batch sizes, and cooperative rebalancing work under the hood?

---

### `FAIL-09` — Naive Retry Storm / Thundering Herd
- **Threatens:** `NFR-05`
- **How It Happens:** `payment-service` or a database experiences a 10-second brownout. Hundreds of in-flight HTTP callers or Kafka consumers immediately retry in a tight loop with zero delay and zero jitter. When the recovering service comes back online, it is instantly crushed by 10x normal traffic and crashes again.
- **Observable Symptoms:**
  - Request/consumer failure metrics spike orders of magnitude higher than incoming client traffic during a minor outage.
  - Database connection pools saturate (`ConnectionTimeoutException`) even after the underlying fault is cleared.
- **Diagnostic Checklist:**
  1. Inject `failNextN` or a 10-second outage on a service while sending steady traffic.
  2. Measure retry frequency and connection-pool saturation during the outage and during recovery.
- **Pass Criteria:** Retries are bounded, spaced out cleanly (preventing synchronized bursts), and protect downstream services from overload during recovery.
- **Research Direction:** Compare exponential backoff with jitter, circuit breaking, and non-blocking delayed retries in Kafka—and analyze how each interacts with message ordering.

---

### `FAIL-10` — Lost Correlation & Distributed Blindness
- **Threatens:** `NFR-06`
- **How It Happens:** An order fails or stalls halfway through the pipeline. Because Kafka consumers run on different threads and different JVMs than the original HTTP request, `X-Correlation-Id` was not propagated into Kafka headers or logging context (e.g., MDC in Java). Operators see 5 disconnected log files with no way to link an order to its payment, stock movement, or replenishment attempt.
- **Observable Symptoms:**
  - Logs inside `inventory-service`, `warehouse-service`, or `notification-service` show `correlationId=null` or generate brand-new unrelated UUIDs per hop.
  - Debugging `FAIL-01` through `FAIL-09` takes guesswork instead of a single query.
- **Diagnostic Checklist:**
  1. Submit a request with an explicit `X-Correlation-Id: trace-test-001`.
  2. Search logs and HTTP responses/records across all 5 services for `trace-test-001`.
  3. Verify every single service involved in that order emitted the exact same `correlationId` (and did not leak a previous request's `correlationId` on a reused worker thread!).
- **Pass Criteria:** 100% end-to-end propagation of `correlationId` across every sync call, async message, database audit record, and log line—with clean thread-context cleanup between messages.
- **Research Direction:** How do you propagate trace/correlation context across HTTP headers, Kafka headers, and Java thread pools without context leakage between pooled threads?

---

### `FAIL-11` — Client Timeout Retry Amplification (Double Order)
- **Threatens:** `INV-02`, `INV-07`, `FR-06`
- **How It Happens:** A customer submits `POST /api/v1/orders` for 100 crates of berries. `order-service` accepts it and begins processing, but a brief network blip drops the HTTP response before it reaches the browser/mobile client. The client automatically retries the exact same `POST` request. Without edge idempotency, two distinct orders (`ORD-1` and `ORD-2`) are created, doubling the customer's charge and depleting twice the stock.
- **Observable Symptoms:**
  - Two distinct `orderId`s exist for the same customer, same items, within milliseconds of each other.
  - Customer complains of being billed twice.
- **Diagnostic Checklist:**
  1. Send two concurrent identical `POST /api/v1/orders` requests with the exact same `Idempotency-Key`.
  2. Send a third request with the same `Idempotency-Key` but a *different* quantity.
  3. Inspect `order-service` DB for row count and response consistency.
- **Pass Criteria:** Concurrent identical requests with the same `Idempotency-Key` create **exactly 1** order and return consistent responses (no race-condition duplicate creation!). Reusing the key with a different body returns `409 Conflict`.
- **Research Direction:** How do you handle two *simultaneous* (in-flight at the exact same millisecond) requests carrying the same `Idempotency-Key` without a check-then-act race condition?

---

### `FAIL-12` — Concurrent Inventory Race (Overselling & Duplicate Replenishment POs)
- **Threatens:** `INV-03`, `INV-08`
- **How It Happens:** Two threads (or two instances of `inventory-service`) read `availableQuantity = 10` at the same instant for `SKU-JUICE-01`. Both see `10 >= 6`, both compute `10 - 6 = 4`, and both write `4` back to the database—losing one deduction (or letting `availableQuantity` go negative). Similarly, two concurrent paid orders drop stock below `reorderThreshold` at the same time and both trigger full replenishment POs, ordering 2x the safe perishable stock.
- **Observable Symptoms:**
  - `available + reserved + committed` no longer matches `total_received - total_shipped`.
  - `availableQuantity` becomes negative, or more orders are `CONFIRMED` than physical stock existed.
  - `warehouse-service` dispatches 2 POs within milliseconds for the exact same SKU shortage.
- **Diagnostic Checklist:**
  1. Execute **Scenario C** (two concurrent paid orders crossing `reorderThreshold`) and **Scenario D** (5 concurrent orders competing for 10 units).
  2. Audit `GET /api/v1/inventory/skus/{sku}` (`version`, `available`, `committed`), the movement ledger, and `GET /api/v1/warehouse/replenishments`.
- **Pass Criteria:** Strict stock conservation holds under high concurrency, `available` never goes negative, and `warehouse-service` coalesces overlapping shortages into a single safe replenishment PO bounded by `maxSafeReplenishmentQuantity`.
- **Research Direction:** Compare optimistic concurrency control, pessimistic row locking, atomic conditional SQL updates, and single-partition serialized consumption by `sku` key—and evaluate which fits `inventory-service` and `warehouse-service` best.

---

## Chaos & Fault-Injection Verification Matrix

Before considering your architecture complete, run **every test** below against your running local system and record pass/fail evidence:

| Test ID | Target Failure | How to Execute the Test | Required Proof of Pass |
| :--- | :--- | :--- | :--- |
| **`CHAOS-01`** | `FAIL-01` | Run **Scenario A1** (`10,000` crates) and **Scenario A2** (`180` crates, card limit `$5,000`). | Order rejected; 1 decline email; `available=200`, `reserved=0`; **0** warehouse POs. |
| **`CHAOS-02`** | `FAIL-02` | Rewind Kafka consumer offsets backwards by 10 messages on all consumer groups after 3 completed orders. | Balances, stock counts, PO counts, and notification counts remain **100% unchanged**. |
| **`CHAOS-03`** | `FAIL-03` | Publish a stale/duplicate earlier event after an order reaches a terminal state (e.g., `REJECTED_PAYMENT` or `CANCELLED`). | Order stays in terminal state; illegal transition logged and rejected. |
| **`CHAOS-04`** | `FAIL-04` | Enable `crashAfterDbCommit: true` on `order-service` / `payment-service` / `inventory-service`, submit order, restart crashed service. | System self-heals after restart; zero orphaned DB commits without downstream events. |
| **`CHAOS-05`** | `FAIL-05` | Stop `notification-service` (or set `delayMs: 15000`); submit 20 valid orders. | `POST /api/v1/orders` stays `<500ms` p95; orders confirm; notifications deliver once `notification-service` recovers. |
| **`CHAOS-06`** | `FAIL-06` | Kill `payment-service` mid-order (if reservations exist) and wait past the configured reservation timeout. | Order times out cleanly; `reservedQuantity` returns to `0`; `availableQuantity` fully restored. |
| **`CHAOS-07`** | `FAIL-07` | Inject 1 corrupt/unparseable JSON message onto an active partition, immediately followed by 5 valid orders routed to the same partition. | Corrupt message isolated for inspection; all 5 valid orders succeed without manual intervention. |
| **`CHAOS-08`** | `FAIL-08` | Inject `delayMs: 3000` on a consumer and send a burst of 15 orders across 2 consumer instances. | No rebalance storm / eviction loop; all 15 orders complete cleanly with zero duplicates. |
| **`CHAOS-09`** | `FAIL-09` | Set `failNextN: 3` on a downstream dependency and submit orders. | Transient failures recover automatically with paced retries; no duplicate side effects on success. |
| **`CHAOS-10`** | `FAIL-10` | Send an order with `X-Correlation-Id: trace-e2e-verify`. | Exact correlation ID appears in logs & records of all 5 services involved. |
| **`CHAOS-11`** | `FAIL-11` | Fire 10 simultaneous identical `POST /api/v1/orders` requests with the same `Idempotency-Key`, plus 1 with altered body. | Exactly 1 order created; 10 identical requests succeed idempotently; altered body gets `409 Conflict`. |
| **`CHAOS-12`** | `FAIL-12` | Run **Scenario C** (concurrent reorder threshold) and **Scenario D** (5 concurrent orders for 4 units each on stock of 10). | Exactly 2 orders succeed in Scenario D (`available=2`); at most 1 PO issued in Scenario C. |
