# 01 — Domain, Requirements & Acceptance Criteria

This document defines **what** the FreshBulk platform must do, **why** each business rule exists, and **how** correctness is verified—starting from zero assumptions. It specifies *requirements and invariants only*, leaving the architectural design choices to you.

---

## 1. Business Context (From Zero)

**FreshBulk** is an online B2B/B2C ordering platform specializing in **perishable food products** (e.g., fresh avocados, organic berries, artisanal dairy, cold-pressed juices).

Perishable commerce has two physical realities that software bugs turn into immediate financial loss:

1. **Short Shelf Life:** Unsold stock expires quickly (typically 3 to 10 days). Over-ordering stock from suppliers results in total spoilage write-offs.
2. **Irreversible External Supplier Orders:** When FreshBulk's internal stock of a product drops below its configured reorder point, the Warehouse submits a **Replenishment Purchase Order (PO)** to an external farm/distributor. Once dispatched to the supplier, a replenishment PO is **contractually binding and expensive or impossible to cancel**.

### The Canonical Incident ("The 10,000 Avocados Typo")

A small café owner intends to order **10** crates of avocados (`SKU-AVO-01`). Due to a keyboard slip, they submit an order for **10,000** crates (totaling $450,000).

- Current warehouse stock for `SKU-AVO-01` is **200** crates. Reorder threshold is **50** crates. Normal daily sales rate is **25** crates/day. Shelf life is **7** days.
- The customer's payment card has a $5,000 limit—so payment **will be declined**.
- The customer **must** be notified that their order was rejected (at which point they realize they mistyped the quantity).
- **What MUST NOT happen:** The system must **never** treat that unvalidated/unpaid 10,000-crate order as real demand that depletes stock or triggers a supplier replenishment PO for 10,000+ crates. Otherwise, truckloads of avocados arrive at the warehouse and rot before they can ever be sold.

This single incident captures the central architectural tension of the platform:
- You must know **which checks must happen synchronously (or block downstream side effects)** and **which work can safely happen asynchronously**.
- You must guarantee that **speculative or uncommitted actions** never trigger **irreversible downstream side effects**.

---

## 2. System Scope & Bounded Contexts

The platform consists of **five autonomous Java microservices**. Each service owns its own domain logic and its own isolated persistent data store. No service may directly read from or write to another service's database.

| Service | Primary Responsibility | Data It Owns | Data It MUST NOT Own |
| :--- | :--- | :--- | :--- |
| **`order-service`** | Receives customer order requests, validates request shape and basic order sanity rules, tracks the authoritative lifecycle state of every order, and exposes order status to clients. | Orders, order line items, order state history, client idempotency records. | Credit card / balance details, live SKU stock counts, supplier POs, email delivery templates/logs. |
| **`payment-service`** | Authorizes, captures, declines, or refunds customer payments against simulated payment accounts/limits. Enforces payment-side fraud/limit rules. | Customer payment accounts/limits, payment transactions, authorization/decline reasons, payment idempotency records. | Inventory stock levels, supplier replenishment rules, order line-item fulfillment state. |
| **`inventory-service`** | Tracks SKU catalog metadata (including shelf life and reorder thresholds), available vs. reserved vs. committed stock quantities, and determines when legitimate stock depletion warrants replenishment. | SKUs, stock levels (`available`, `reserved`, `committed`), reorder threshold, max safe order quantity, stock movement ledger. | Customer payment status, supplier PO execution details, customer contact info. |
| **`warehouse-service`** | Issues and tracks external supplier **Replenishment Purchase Orders (POs)** when authorized demand drops stock below safe levels. Simulates an irreversible external supplier boundary once a PO is `DISPATCHED`. | Replenishment POs, supplier dispatch records, expected delivery windows, spoilage risk metadata. | Customer orders, customer payments, real-time shopping cart reservations. |
| **`notification-service`** | Sends customer-facing notifications (simulated via persisted notification records and structured logs) for key order outcomes: confirmed, payment declined, out-of-stock/rejected, cancelled. | Notification records, delivery attempts, recipient metadata, deduplication records. | Order state transitions, stock quantities, payment ledgers. |

> **Note on Service Count:** You may introduce infrastructure components (e.g., Kafka, databases, API gateway, schema registry, observability stack) as part of your architecture, but the five domain bounded contexts above must remain clearly separated.

---

## 3. Core Business Invariants (Non-Negotiable Rules)

Every architectural decision you make will be judged against these **eight hard invariants**. Violating any invariant under normal load **or** under failure/retry conditions is a specification failure.

### `INV-01` — No Irreversible Replenishment for Unpaid Orders
A warehouse replenishment PO (`DISPATCHED` to an external supplier) **MUST NEVER** be triggered, sized, or committed based on an order whose payment has not been **irrevocably approved/settled**.
- Rejected, timed-out, cancelled, or still-pending orders must have **zero** net effect on supplier replenishment.

### `INV-02` — Single Financial Settlement (No Double Charging)
A customer **MUST NEVER** be charged more than once for the same order, regardless of client retries, network timeouts, Kafka redeliveries, or service crashes mid-transaction.

### `INV-03` — Stock Conservation (No Phantom Deductions or Leaks)
For every SKU at any quiescent point in time:
- `available + reserved + committed` must equal `total_received - total_shipped`.
- Stock temporarily held for an order that later fails payment or is cancelled **MUST** be released back to `available` within a bounded time window. No stock may remain permanently locked ("zombie reservations").
- `available` stock must never silently drop below zero due to concurrent orders racing on the same SKU.

### `INV-04` — Truthful & Non-Duplicate Customer Notifications
- A customer whose order is declined (payment failure, stock failure, or anomaly rejection) **MUST** receive a clear notification stating the order was rejected and why (high-level reason, e.g., `PAYMENT_DECLINED`, `QUANTITY_EXCEEDS_LIMIT`, `INSUFFICIENT_STOCK`).
- A customer **MUST NOT** receive conflicting final notifications for the same order (e.g., receiving both "Order Confirmed" and "Order Declined").
- A customer **MUST NOT** receive duplicate emails for the same lifecycle milestone due to message retries or consumer rebalances.

### `INV-05` — Monotonic Order State Machine
An order's lifecycle state must never regress backward or enter an impossible state due to out-of-order messages:
- Once an order reaches a terminal state (`CONFIRMED`, `REJECTED_PAYMENT`, `REJECTED_INVENTORY`, `REJECTED_VALIDATION`, `CANCELLED`), no stale or delayed event may overwrite it into another state.

### `INV-06` — Early Guardrails for Obvious Anomalies
Obvious customer input errors (such as negative quantities, unknown SKUs, or quantities wildly exceeding sane per-order thresholds—e.g., ordering 10,000 crates of a perishable item whose max single-order threshold is 100) must be caught as early as possible and **never** allowed to ripple into irreversible warehouse operations.
- *Design nuance:* Even if an order *passes* static sanity thresholds (e.g., ordering 80 crates when max is 100, which pushes stock below the reorder threshold) and then **fails payment**, `INV-01` must STILL hold! Do not rely solely on a quantity cap to solve the replenishment bug—both guardrails AND causal payment-before-replenishment guarantees are required.

### `INV-07` — Idempotent Processing Everywhere
Every write endpoint (when given the same idempotency key) and every asynchronous message consumer (when receiving the same logical event more than once) **MUST** produce the exact same final state as if processed exactly once.

### `INV-08` — Perishable Shelf-Life & Over-Stock Protection
When legitimate, paid demand *does* drop a SKU's committed/available stock below its `reorderThreshold`, `warehouse-service` must:
1. Not issue duplicate concurrent replenishment POs for the same SKU shortage (e.g., if three paid orders cross the threshold back-to-back, replenish rationally rather than ordering 3x the restock batch).
2. Respect the SKU's `maxSafeReplenishmentQuantity` (derived from `dailySalesRate * shelfLifeDays`) so no single automated replenishment PO can exceed what can realistically sell before expiring.

---

## 4. Functional Requirements

### 4.1 Catalog & Inventory Setup (`FR-01` to `FR-04`)
- **`FR-01` SKU Management:** Operators must be able to seed and query perishable SKUs with attributes: `sku`, `name`, `unitPrice`, `availableQuantity`, `reorderThreshold`, `replenishmentBatchSize`, `maxOrderQuantity`, `shelfLifeDays`, and `maxSafeReplenishmentQuantity`.
- **`FR-02` Stock Ledger:** Every stock state change (initial load, reservation, release, commitment, replenishment arrival, manual adjustment) must be recorded in an auditable movement history tied to `orderId` or `replenishmentId` and `correlationId`.
- **`FR-03` Reservation vs. Commitment Separation:** Inventory must distinguish between *tentative hold* (if your architecture uses reservations before payment settles) and *permanent deduction* (only after payment succeeds).
- **`FR-04` Replenishment Triggering:** A replenishment evaluation may only consider **committed (paid)** stock reductions—never tentative reservations or unvalidated orders.

### 4.2 Order Intake & Lifecycle (`FR-05` to `FR-10`)
- **`FR-05` Order Submission:** Customers submit orders containing `customerId`, `customerEmail`, `paymentAccountId`, and one or more line items (`sku`, `quantity`).
- **`FR-06` Client Idempotency:** Order creation requests must require a client-supplied `Idempotency-Key`. Repeating the exact same request with the same key must return the original order result rather than creating a second order. Reusing the same key with a *different* payload must be rejected with a conflict error.
- **`FR-07` Immediate Validation Feedback:** Syntactically invalid requests, missing headers, non-positive quantities, duplicate SKUs in the same order, or grossly anomalous orders (when configured to be validated at intake) must receive clear, fast feedback.
- **`FR-08` Order Lifecycle Tracking:** Clients must be able to query any order by `orderId` and inspect its current status, total amount, line items, failure reason (if rejected), and timestamps of each state transition.
- **`FR-09` Order Cancellation:** Customers may request cancellation of an order only while it is in a cancellable state (prior to final dispatch/fulfillment completion, as defined in your state machine). Cancellation must release any reserved stock and must never leave orphaned charges or replenishment POs.
- **`FR-10` Timeout / Expiry Handling:** An order must not remain stuck in an intermediate `PENDING` / `PROCESSING` state indefinitely if a downstream service is unreachable or crashes. Define and enforce a bounded timeout/reconciliation policy.

### 4.3 Payment Processing (`FR-11` to `FR-14`)
- **`FR-11` Simulated Payment Accounts:** `payment-service` must manage customer payment accounts with a configurable `balance` (or credit limit) and `perTransactionLimit`, plus an option to simulate forced declines or gateway timeouts for testing.
- **`FR-12` Deterministic Decline Reasons:** Payment failures must classify and report clear reasons: `INSUFFICIENT_FUNDS`, `TRANSACTION_LIMIT_EXCEEDED`, `ACCOUNT_FROZEN`, `FRAUD_SUSPECTED`, or `GATEWAY_ERROR`.
- **`FR-13` Payment Idempotency:** Processing the same `orderId` payment request multiple times must return the original payment outcome without deducting funds twice.
- **`FR-14` Refund / Void Capability:** If an order is cancelled or fails *after* a payment authorization/capture (depending on your ordering of payment vs. inventory checks), `payment-service` must support releasing/refunding the exact authorized/captured amount idempotently.

### 4.4 Warehouse Replenishment (`FR-15` to `FR-18`)
- **`FR-15` Replenishment PO Creation:** When legitimate, paid demand brings `available + inboundReplenishment` below `reorderThreshold`, `warehouse-service` creates and dispatches a replenishment PO to the simulated external supplier.
- **`FR-16` Supplier Irreversibility Boundary:** Once a replenishment PO transitions to `DISPATCHED`, it is considered **irreversible** in this specification (simulating real supplier commitments). Any test that causes a `DISPATCHED` PO for an unpaid/declined order is an automatic failure of `INV-01`.
- **`FR-17` Coalescing / Anti-Duplicate Replenishment:** `warehouse-service` must track active/in-flight replenishment POs per SKU so concurrent low-stock signals do not trigger redundant truckloads for the same shortage.
- **`FR-18` Replenishment Receipt:** An operator endpoint must allow marking a `DISPATCHED` replenishment PO as `RECEIVED`, which increases `available` stock in `inventory-service` (idempotently).

### 4.5 Customer Notifications (`FR-19` to `FR-20`)
- **`FR-19` Outcome Notifications:** `notification-service` must generate and persist a customer notification for every terminal order outcome (`CONFIRMED`, `REJECTED_PAYMENT`, `REJECTED_INVENTORY`, `CANCELLED`), including `orderId`, `recipientEmail`, `type`, `reason`, `correlationId`, and `sentAt`.
- **`FR-20` Delivery Decoupling:** A temporary outage or slowdown in `notification-service` (e.g., simulated SMTP delay of 10 seconds or crash) **MUST NOT** block order acceptance, payment settlement, or inventory commitment. Notifications must eventually be delivered once `notification-service` recovers, without duplicates.

---

## 5. Non-Functional Requirements

| ID | Category | Requirement |
| :--- | :--- | :--- |
| **`NFR-01`** | **Sync vs. Async Balance** | The architecture must explicitly justify every synchronous call and every asynchronous message hop. Pure "everything sync" (where a slow email/warehouse service breaks checkout) AND pure "everything naively async" (where unpaid orders trigger restocks) are both unacceptable. |
| **`NFR-02`** | **Delivery Guarantees** | No business-critical state transition (order outcome, payment decision, stock commit/release, authorized replenishment, customer notification) may be silently lost when a service or broker restarts. |
| **`NFR-03`** | **Ordering Scope** | Events affecting the same `orderId` must be processed in causal/logical order. Stock mutations affecting the same `sku` must not corrupt inventory counts or trigger false reorder decisions due to out-of-order application. |
| **`NFR-04`** | **End-to-End Idempotency** | Every state-mutating HTTP endpoint and every Kafka consumer must safely tolerate arbitrary duplicate deliveries (e.g., replaying the last 1,000 messages from a topic) with zero duplicate side effects. |
| **`NFR-05`** | **Latency & Availability Isolation** | The client-facing `POST /api/v1/orders` endpoint must target p95 response time `< 500ms` under normal local load, and must degrade gracefully (fail fast with clear error or queue safely—per your chosen design) rather than exhaust JVM threads if `warehouse-service` or `notification-service` is down. |
| **`NFR-06`** | **Observability & Traceability** | Every HTTP request and every Kafka message must propagate a `correlationId`. Logs across all 5 services must be structured (e.g., JSON) and include `service`, `correlationId`, `orderId` (when applicable), and `sku` (when applicable). |
| **`NFR-07`** | **Database Isolation** | Each microservice must use its own dedicated database or isolated schema with zero cross-service SQL joins or shared tables. |
| **`NFR-08`** | **Reproducible Local Execution** | The entire system (5 Java services, databases, Kafka cluster, and fault-injection controls) must be runnable locally for deterministic verification of all acceptance and failure scenarios. |

---

## 6. Acceptance Criteria & End-to-End Verification Scenarios

Your completed architecture and implementation must pass **all** of the following scenarios.

### Scenario A — The "10,000 Avocados Typo" (Core Spec Test)
- **Setup:**
  - `SKU-AVO-01`: `available = 200`, `reorderThreshold = 50`, `maxOrderQuantity = 500`, `unitPrice = 45.00`.
  - Customer account `ACC-CAFE-1`: `balance = 5000.00`, `perTransactionLimit = 5000.00`.
- **Sub-case A1 (Extreme Typo — Exceeds Sanity Limit):**
  - Customer submits order for `10,000` crates of `SKU-AVO-01`.
  - **Expected:** Order is rejected (`REJECTED_VALIDATION` or early sanity rejection). Payment is NOT charged. Inventory remains `available = 200`, `reserved = 0`, `committed = 0`. **Zero** warehouse replenishment POs are created.
- **Sub-case A2 (Plausible Typo — Passes Sanity Limit, Fails Payment):**
  - Customer submits order for `180` crates of `SKU-AVO-01` (total `$8,100` — below `maxOrderQuantity = 500`, would drop remaining stock from `200` to `20`, which is below `reorderThreshold = 50`, but exceeds customer's `$5,000` limit).
  - **Expected:**
    1. Payment is declined (`TRANSACTION_LIMIT_EXCEEDED` / `INSUFFICIENT_FUNDS`).
    2. Order reaches terminal state `REJECTED_PAYMENT`.
    3. Customer receives **exactly 1** notification explaining the payment decline.
    4. Inventory ends with `available = 200`, `reserved = 0`, `committed = 0`.
    5. **`warehouse-service` has ZERO replenishment POs created or dispatched for `SKU-AVO-01`.**

### Scenario B — Legitimate Large Paid Order Triggers Safe Replenishment
- **Setup:** Same SKU (`available = 200`, `reorderThreshold = 50`, `replenishmentBatchSize = 150`, `maxSafeReplenishmentQuantity = 175`). Customer account `ACC-HOTEL-1` has `balance = 50000.00`, `perTransactionLimit = 20000.00`.
- **Action:** Customer orders `160` crates (`$7,200`).
- **Expected:**
  1. Payment succeeds (charged `$7,200` exactly once).
  2. Order reaches terminal state `CONFIRMED`.
  3. Inventory transitions to `available = 40`, `reserved = 0`, `committed = 160`.
  4. Because `available (40) < reorderThreshold (50)` **from a paid/committed order**, `warehouse-service` creates and dispatches **exactly 1** replenishment PO for `150` crates (which is `<= maxSafeReplenishmentQuantity`).
  5. Customer receives **exactly 1** confirmation notification.

### Scenario C — Concurrent Paid Orders Near Reorder Threshold
- **Setup:** `SKU-BERRY-01`: `available = 100`, `reorderThreshold = 50`, `replenishmentBatchSize = 80`.
- **Action:** Two valid customers concurrently place paid orders for `35` crates each (leaving `30` crates available, below threshold `50`).
- **Expected:**
  1. Both orders succeed (`available = 30`, `committed = 70`).
  2. `warehouse-service` issues **at most 1** replenishment PO (not 2 duplicate POs), because the first PO already brings `available (30) + inbound (80) = 110 >= 50`.

### Scenario D — Concurrent Oversell Race
- **Setup:** `SKU-JUICE-01`: `available = 10`.
- **Action:** Five valid, funded customers concurrently submit orders for `4` units each (total demand `20` > available `10`).
- **Expected:**
  1. Exactly **2** orders succeed (`CONFIRMED`), deducting `8` units (`available = 2`).
  2. Exactly **3** orders fail (`REJECTED_INVENTORY`), and none of those 3 customers have a final settled charge (either never charged, or cleanly refunded/voided per your design).
  3. `available` never goes negative.

### Scenario E — Duplicate Message Replay & Client Retries
- **Action:**
  1. Submit `POST /api/v1/orders` 5 times concurrently with the same `Idempotency-Key`.
  2. Manually replay already-processed Kafka messages (or reset consumer offsets backwards by 10 messages) across `payment-service`, `inventory-service`, `warehouse-service`, and `notification-service`.
- **Expected:**
  1. Only 1 order exists.
  2. Only 1 payment charge exists.
  3. Inventory is deducted only once.
  4. At most 1 replenishment PO exists (if threshold crossed).
  5. Only 1 customer notification exists for the order's outcome.

### Scenario F — Downstream Non-Critical Outage Isolation
- **Action:** Stop `notification-service` (or inject a 15-second delay / 100% crash rate). Submit a valid order.
- **Expected:**
  1. Order intake, payment, inventory commitment, and (if needed) replenishment still complete within normal latency budgets.
  2. When `notification-service` is brought back online, the pending customer notification is delivered automatically—exactly once.
