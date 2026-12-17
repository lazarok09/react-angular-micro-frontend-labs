# 03 — Service Communication Contract & Architectural Boundaries

This document defines **what information must flow between the five services**, **what causal dependencies and constraints govern each interaction**, and **which distributed-systems guarantees your communication layer must satisfy**.

It intentionally stops short of telling you *how* to wire the architecture—every transport choice, coordination model, and Kafka configuration is yours to research and justify.

---

## 1. The Core Architectural Reality: Causal Dependencies

A common mistake in microservice architectures is assuming every service can subscribe to a single `OrderCreated` broadcast and act independently in parallel. Look closely at the **true business dependencies** in FreshBulk:

```mermaid
flowchart LR
    Client["Client / Storefront"] --> Order["order-service"]
    Order -. "1. Catalog / Sanity / Stock Check" .-> Inventory["inventory-service"]
    Order -. "2. Payment Decision" .-> Payment["payment-service"]
    Payment -. "3. Payment Settled Gate (HARD DEPENDENCY)" .-> Inventory
    Inventory -. "4. Authorized Low-Stock Signal (ONLY AFTER PAID COMMIT)" .-> Warehouse["warehouse-service"]
    Warehouse -. "5. Inbound Stock Arrival" .-> Inventory
    Order -. "6. Final Order Outcome" .-> Notification["notification-service"]
```

> **Notice the dotted arrows:** The arrows above represent **logical information flows and causal gates**, NOT a prescribed choice between REST, gRPC, or Kafka, and NOT a prescribed choice of who calls whom. Your architecture must satisfy the **causal gates**, especially:
>
> **Hard Gate:** `warehouse-service` must **never** receive or act upon a replenishment trigger derived from an order whose payment has not been irrevocably approved.

---

## 2. Required Inter-Service Interactions (Sync vs. Async Decision Matrix)

Every interaction below **must** exist in some form in your system. For each hop, the table specifies the **business constraints**—you must decide whether the hop is **Synchronous** (e.g., HTTP/gRPC) or **Asynchronous** (Kafka), who initiates it, and why.

| Hop ID | Logical Interaction | Business Purpose | Latency Tolerance | Side-Effect Reversibility | If Target Is Down, Intake Should... | Chosen Mode |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`COMM-01`** | `order-service` ↔ `inventory-service` (Catalog / Validation) | Verify SKU exists, fetch authoritative `unitPrice`, and check `maxOrderQuantity` sanity guardrail (`INV-06`). | Very low (client is waiting for basic validation). | Read-only / no side effect. | Must not silently accept invalid SKUs or 10,000-crate typos. | `[ARCHITECT DECISION]` |
| **`COMM-02`** | `order-service` ↔ `inventory-service` (Stock Availability / Hold) | Ensure enough stock exists and prevent concurrent overselling (`INV-03`). | Low to moderate. | **Reversible** (a hold/reservation can be released if payment fails—*if* bounded by TTL/compensation). | Must never oversell or leave permanent phantom holds. | `[ARCHITECT DECISION]` |
| **`COMM-03`** | `order-service` ↔ `payment-service` (Payment Decision) | Validate funds/limits and authorize/capture payment for the order (`INV-02`). | Low to moderate (user expects timely confirmation or decline). | Reversible via void/refund *if* stock later fails; better yet if ordered cleanly with stock. | Must never lose payment state or double-charge on retry. | `[ARCHITECT DECISION]` |
| **`COMM-04`** | Payment Approved → `inventory-service` (Stock Commitment) | Convert tentative hold (or check) into **permanent committed stock deduction** and evaluate reorder threshold (`FR-04`). | Moderate (seconds acceptable if order intake is async). | High-impact (authorizes downstream fulfillment & replenishment). | Must retry safely without committing stock twice. | `[ARCHITECT DECISION]` |
| **`COMM-05`** | Payment Declined / Cancelled → `inventory-service` (Release Hold) | Release any tentatively held stock back to `available` (`INV-03`). | Moderate (bounded window; perishables must not stay locked). | Safe & idempotent. | Must eventually release even after crashes (`FAIL-06`). | `[ARCHITECT DECISION]` |
| **`COMM-06`** | `inventory-service` → `warehouse-service` (Low-Stock Replenishment) | Signal that **paid, committed** demand pushed `available` below `reorderThreshold` (`INV-01`, `INV-08`). | High tolerance (seconds to minutes acceptable). | **IRREVERSIBLE** once `DISPATCHED` to supplier! | **Must NOT block checkout** (`NFR-05`); must be buffered reliably and never duplicated. | `[ARCHITECT DECISION]` |
| **`COMM-07`** | `warehouse-service` → `inventory-service` (Replenishment Received) | Credit `availableQuantity` when supplier shipment arrives (`FR-18`). | High tolerance (asynchronous operational event). | Durable stock increment (must be idempotent). | Must buffer and apply exactly once when inventory recovers. | `[ARCHITECT DECISION]` |
| **`COMM-08`** | Terminal Order Outcome → `notification-service` | Notify customer of `CONFIRMED`, `REJECTED_PAYMENT`, `REJECTED_INVENTORY`, or `CANCELLED` (`INV-04`, `FR-20`). | High tolerance (seconds to minutes acceptable). | External email (cannot "un-send", so must not duplicate or send prematurely). | **MUST NOT block checkout or payment** (`FR-20`). Must deliver upon recovery. | `[ARCHITECT DECISION]` |

### Key Trade-Off Questions to Research for This Matrix
1. **Where does the Sync/Async boundary sit?**
   - If you make `COMM-01`, `COMM-02`, and `COMM-03` **synchronous**, what happens to checkout latency, tail timeouts, and availability when `payment-service` slows down? How do you avoid cascading thread exhaustion?
   - If you make `COMM-02` and `COMM-03` **asynchronous**, how do you guarantee ordering between inventory check, payment approval/rejection, and warehouse replenishment? What does the client see when `POST /api/v1/orders` returns?
   - Is a **hybrid** boundary stronger than pure sync or pure async? Which hops genuinely benefit from sync request/response and which hops genuinely belong on Kafka?
2. **In what order should Stock Reservation vs. Payment happen?**
   - Option A: Reserve stock first → Charge payment → Commit stock (or release reservation on decline).
   - Option B: Authorize/charge payment first → Deduct stock (or refund payment if out of stock).
   - Compare both options against Scenario A2 (the typo order), Scenario D (concurrent oversell race), and `FAIL-06` (zombie reservations).

---

## 3. Logical Message & Payload Requirements

For every interaction you choose to implement asynchronously over Apache Kafka (and for auditability across sync boundaries), the following **minimum contract rules** apply.

### 3.1 Mandatory Message Metadata Envelope
Every asynchronous message flowing through Kafka **must** carry (in payload or headers):

| Field | Requirement | Why It Is Required |
| :--- | :--- | :--- |
| `messageId` (UUID) | Globally unique per logical event/command emitted. | Enables consumer-side deduplication and audit trails (`INV-07`). |
| `messageType` | Explicit semantic name of the fact/command. | Prevents ambiguity and supports routing/observability. |
| `schemaVersion` | Explicit version identifier (e.g., `1`). | Supports backward-compatible evolution without breaking consumers. |
| `occurredAt` (UTC ISO-8601) | Timestamp when the business fact occurred at the producer. | Enables latency diagnostics, TTL checks, and audit timelines. |
| `correlationId` (UUID) | Propagated end-to-end from the originating HTTP request (`X-Correlation-Id`). | Mandatory for tracing an order across 5 services (`NFR-06`, `FAIL-10`). |
| `causationId` (UUID) | The `messageId` (or request ID) that directly caused this message to be produced. | Allows reconstructing the causal chain during incident post-mortems. |
| `aggregateId` / Business Key | The primary domain identifier (`orderId`, `sku`, or `replenishmentId`). | Critical for ordering guarantees and entity-level correlation. |

### 3.2 Required Logical Domain Facts
Regardless of how you design your Kafka topics or commands vs. events, your communication layer must convey these distinct business semantics (never conflate tentative actions with committed ones!):

1. **Order Requested / Intake Recorded** — `orderId`, `customerId`, `customerEmail`, `paymentAccountId`, `items[{sku, quantity, unitPrice}]`, `totalAmount`.
2. **Payment Approved** — `orderId`, `paymentId`, `amount`, `settledAt`.
3. **Payment Declined** — `orderId`, `paymentId`, `declineReason`, `declinedAt`.
4. **Stock Reserved** *(if using two-phase reservation)* — `orderId`, `items[{sku, quantity}]`, `reservationExpiresAt`.
5. **Stock Reservation Released** *(if using two-phase reservation)* — `orderId`, `items[{sku, quantity}]`, `releaseReason`.
6. **Stock Committed (Paid)** — `orderId`, `items[{sku, quantity}]`, `committedAt`.
7. **Stock Rejection (Insufficient Stock)** — `orderId`, `failedSkus[{sku, requested, available}]`.
8. **Authorized Low-Stock / Replenishment Eligible** — `sku`, `currentAvailable`, `reorderThreshold`, `recommendedBatchSize`, `maxSafeReplenishmentQuantity`, `shelfLifeDays`, `triggeringOrderId` *(MUST reference a paid/committed order or verified manual adjustment!)*.
9. **Replenishment Received** — `replenishmentId`, `sku`, `receivedQuantity`, `receivedAt`.
10. **Order Terminal Outcome (For Notification)** — `orderId`, `customerEmail`, `finalStatus`, `reason` (if rejected/cancelled), `totalAmount`.

> **Design Warning:** Notice how separating **Stock Reserved** from **Stock Committed (Paid)** makes it structurally obvious why naive architectures fail `INV-01`—if `warehouse-service` listens to unverified order requests or tentative reservations instead of paid commitments, the "10,000 Avocados" bug is guaranteed to happen.

---

## 4. Guarantees You Must Research & Engineer (Kafka Reality Check)

Apache Kafka is a distributed, replicated commit log—**not** a magical exactly-once workflow engine. To satisfy `INV-01` through `INV-08` and `NFR-02` through `NFR-04`, your design must explicitly address all six problem areas below.

### 4.1 Delivery Semantics (Producer → Broker → Consumer)
- **The Requirement:** No critical business transition may be silently lost on broker/service failure, AND no business side effect may be applied twice on redelivery.
- **What You Must Research:**
  - Why Kafka defaults do **not** guarantee zero data loss or exactly-once end-to-end processing.
  - The difference between *at-most-once*, *at-least-once*, and *exactly-once* semantics (and the crucial difference between Kafka-to-Kafka exactly-once vs. Kafka-to-External-Database/HTTP exactly-once!).
  - When offsets should be committed relative to database commits and side effects.

### 4.2 Ordering Guarantees
- **The Requirement:** Events for the same `orderId` must not scramble order state (`INV-05`), and events for the same `sku` must not corrupt stock balances or reorder evaluations (`INV-03`).
- **What You Must Research:**
  - Where Kafka guarantees strict ordering—and where it makes **zero** ordering guarantees.
  - How producer retries, in-flight requests, partitioning keys, and multi-consumer concurrency interact with message ordering.
  - What happens when an order contains **multiple SKUs** (`orderId` ordering vs. `sku` ordering tension!).

### 4.3 Database-to-Broker Atomicity (The Dual-Write Problem)
- **The Requirement:** If `order-service`, `payment-service`, or `inventory-service` commits a state change to its local database and the JVM crashes 1 millisecond later (before publishing to Kafka—or after publishing to Kafka but before the DB commits), the system must **never** permanently diverge (`FAIL-04`).
- **What You Must Research:**
  - Why writing to a SQL/NoSQL database and calling a Kafka producer in the same method is **not** atomic.
  - Standard patterns in microservices to achieve atomic state persistence + reliable event publication without brittle distributed 2PC transactions.

### 4.4 Consumer Idempotency & Deduplication
- **The Requirement:** Replaying any previously processed message (e.g., after a consumer rebalance, crash before offset commit, or manual offset rewind) must be a safe no-op with zero duplicate charges, stock deductions, POs, or emails (`INV-07`).
- **What You Must Research:**
  - Natural idempotency (state machine guards) vs. explicit deduplication tracking.
  - How to make deduplication checks and business state mutations **atomic** inside the consumer's local database.
  - Retention/bounds on deduplication records over time.

### 4.5 Error Handling, Retries & Poison Pills
- **The Requirement:**
  - Transient failures (temporary DB hiccup, network blip) must recover automatically without flooding downstream services (`FAIL-09`).
  - Permanent failures (corrupt payload, deserialization failure, unrecoverable domain bug) must **never** permanently stall a partition and block healthy orders behind them (`FAIL-07`).
- **What You Must Research:**
  - Non-blocking vs. blocking retries and how each affects strict per-key ordering!
  - Dead-letter / parking strategies and operational replay procedures.

### 4.6 Workflow Coordination & Consistency Across Services
- **The Requirement:** Multi-step order fulfillment (validation, stock hold/commit, payment, replenishment gate, notification) must handle partial failures cleanly, release resources on failure/timeout, and prevent premature irreversible actions (`INV-01`, `INV-03`, `FR-10`).
- **What You Must Research:**
  - Centralized coordination vs. decentralized event-driven choreography—trade-offs in visibility, coupling, debugging, and enforcing the payment-before-replenishment gate.
  - Handling timeouts and compensating actions when a step never replies.

---

## 5. Mandatory Architecture Decision Records (ADRs)

Before writing implementation code, you must research and author **eight ADRs** (e.g., under `docs/adr/`) documenting your chosen design, rejected alternatives, and how your choice satisfies the invariants:

| ADR ID | Decision Topic | Core Question You Must Answer |
| :--- | :--- | :--- |
| **`ADR-01`** | **Sync vs. Async Boundary** | For each hop `COMM-01`..`COMM-08`, which protocol did you choose, what does `POST /api/v1/orders` return (`201` vs. `202`), and how do you isolate checkout from slow downstream services? |
| **`ADR-02`** | **Multi-Service Workflow Coordination** | How are Order, Payment, Inventory, and Warehouse coordinated so unpaid/declined orders can *never* trigger a `DISPATCHED` replenishment PO (`INV-01`)? |
| **`ADR-03`** | **Stock vs. Payment Ordering & Concurrency** | Do you reserve stock before payment or authorize payment before stock deduction? How do you prevent concurrent overselling (`Scenario D`) and zombie reservations (`FAIL-06`)? |
| **`ADR-04`** | **Kafka Topology, Partitioning & Ordering** | What topics, keys, and consumer groups do you use? How do you guarantee ordering per `orderId` and per `sku`, including multi-item orders? |
| **`ADR-05`** | **Delivery Semantics & DB/Broker Atomicity** | How do you configure producer/broker/consumer durability and solve the dual-write crash problem (`FAIL-04`)? |
| **`ADR-06`** | **End-to-End Idempotency & Deduplication** | How are client API retries (`Idempotency-Key`) and Kafka consumer replays deduplicated atomically across all 5 services (`INV-02`, `INV-07`)? |
| **`ADR-07`** | **Failure Recovery, Retries & Poison Pills** | How do you distinguish transient vs. permanent errors, avoid rebalance storms (`FAIL-08`), avoid retry storms (`FAIL-09`), and handle poison pills without losing order or blocking partitions (`FAIL-07`)? |
| **`ADR-08`** | **Perishable Replenishment Safety & Coalescing** | How do `inventory-service` and `warehouse-service` prevent duplicate concurrent POs (`Scenario C`) and enforce perishable shelf-life caps (`INV-08`)? |
