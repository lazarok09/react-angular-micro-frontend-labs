# 02 — API & Endpoints Specification

This document defines the HTTP/REST surface that the five Java microservices must expose for **external clients**, **operators**, and **end-to-end verification**.

> **Important Scope Boundary:** This document defines *external and operational endpoints*—not how services talk to each other internally. Whether two services communicate internally via HTTP/gRPC (synchronous) or Apache Kafka (asynchronous) is **your architectural decision** (see [03-service-communication-contract.md](03-service-communication-contract.md)).

---

## 1. Global API Conventions

All services must adhere to the following cross-cutting conventions:

### 1.1 Required & Propagated Headers
| Header | Required On | Purpose |
| :--- | :--- | :--- |
| `X-Correlation-Id` | Optional on inbound client requests; **mandatory** on all outbound responses and internal hops | Distributed trace/correlation identifier (UUID). If omitted by the client, the entry service generates one and echoes it back in the response header. |
| `Idempotency-Key` | **Mandatory** on mutating `POST` endpoints that create resources or trigger actions | Client-generated unique key (UUID or opaque string, max 128 chars). Repeating the same request with the same key must return the original outcome without duplicating side effects. Reusing the key with a *different* request body must return `409 Conflict` (or `422 Unprocessable Entity`). |
| `Content-Type` | All endpoints with bodies | `application/json` |

### 1.2 Standard Error Envelope
All `4xx` and `5xx` responses across all five services must return a consistent JSON structure:

```json
{
  "timestamp": "2026-01-15T14:22:10Z",
  "status": 422,
  "errorCode": "QUANTITY_EXCEEDS_MAX_ORDER_LIMIT",
  "message": "Requested quantity 10000 for SKU-AVO-01 exceeds maximum allowed per-order quantity of 500.",
  "correlationId": "9f2c8b4e-1b7d-4e3a-9c52-8d7f6a1c2e3b",
  "path": "/api/v1/orders"
}
```

### 1.3 Standard Operational Endpoints (All 5 Services)
Every microservice must expose:
- `GET /health/live` — Liveness probe (`200 OK` if JVM process is alive).
- `GET /health/ready` — Readiness probe (`200 OK` only if DB and required messaging/broker dependencies are healthy; `503 Service Unavailable` otherwise).
- `GET /metrics` — Operational metrics endpoint (request latency, error rates, consumer lag / processing counters, DB pool usage).

---

## 2. `order-service` Endpoints

**Responsibility:** Client order intake, order status queries, and cancellation requests.

### 2.1 Create Order
- **Endpoint:** `POST /api/v1/orders`
- **Required Headers:** `Idempotency-Key`
- **Request Body:**
  ```json
  {
    "customerId": "CUST-1001",
    "customerEmail": "owner@sunnycafe.example",
    "paymentAccountId": "ACC-CAFE-1",
    "items": [
      {
        "sku": "SKU-AVO-01",
        "quantity": 10
      }
    ]
  }
  ```
- **Validation Rules:**
  - `customerId`, `customerEmail`, `paymentAccountId` must be non-blank; `customerEmail` must be syntactically valid.
  - `items` must be non-empty; each `quantity` must be `>= 1`; no duplicate `sku` entries within the same order.
- **Response Body (Accepted or Confirmed):**
  ```json
  {
    "orderId": "ORD-8a7f6c2e-...",
    "status": "PENDING | CONFIRMED | REJECTED_VALIDATION | ...",
    "totalAmount": 450.00,
    "currency": "USD",
    "items": [
      {
        "sku": "SKU-AVO-01",
        "quantity": 10,
        "unitPrice": 45.00
      }
    ],
    "failureReason": null,
    "correlationId": "9f2c8b4e-...",
    "createdAt": "2026-01-15T14:22:10Z"
  }
  ```
- **Expected HTTP Status Codes:**
  - `201 Created` **OR** `202 Accepted` — *(See architectural decision callout below!)*
  - `400 Bad Request` — Missing required header (`Idempotency-Key`), malformed JSON, negative/zero quantity, duplicate SKUs.
  - `409 Conflict` — `Idempotency-Key` reused with a different request payload.
  - `422 Unprocessable Entity` — Business validation failure rejected synchronously (e.g., unknown SKU, quantity exceeds `maxOrderQuantity` sanity threshold, or immediate decline if payment/inventory are synchronous in your design).
  - `503 Service Unavailable` — Required synchronous dependency unavailable (if applicable to your design).

> **`[ARCHITECTURAL DECISION REQUIRED]` — Sync vs. Async Intake Contract:**
> You must decide what `POST /api/v1/orders` completes **before** returning to the client versus what completes **asynchronously**:
> - If your design completes payment/stock validation *synchronously* before responding, `POST /api/v1/orders` returns `201 Created` (terminal `CONFIRMED`) or `422`/`402` (rejected).
> - If your design validates intake synchronously and hands off fulfillment *asynchronously*, `POST /api/v1/orders` returns `202 Accepted` with an intermediate state (e.g., `PENDING` / `RECEIVED`) and a `Location: /api/v1/orders/{orderId}` header for polling.
> - **Constraint:** Regardless of which status code you choose, **Scenario A1** (gross typo) and **Scenario A2** (payment declined) must NEVER trigger a warehouse replenishment PO (`INV-01`), and `notification-service` outages must NEVER break this endpoint (`FR-20`).

### 2.2 Get Order Status & Audit Timeline
- **Endpoint:** `GET /api/v1/orders/{orderId}`
- **Purpose:** Inspect current order state, total price, failure reason, and ordered history of state transitions (crucial for verifying `INV-05` monotonic transitions).
- **Response (`200 OK`):**
  ```json
  {
    "orderId": "ORD-8a7f6c2e-...",
    "customerId": "CUST-1001",
    "customerEmail": "owner@sunnycafe.example",
    "paymentAccountId": "ACC-CAFE-1",
    "status": "REJECTED_PAYMENT",
    "failureReason": "TRANSACTION_LIMIT_EXCEEDED",
    "totalAmount": 8100.00,
    "items": [
      { "sku": "SKU-AVO-01", "quantity": 180, "unitPrice": 45.00 }
    ],
    "history": [
      { "status": "PENDING", "timestamp": "2026-01-15T14:22:10.100Z", "detail": "Order received" },
      { "status": "REJECTED_PAYMENT", "timestamp": "2026-01-15T14:22:10.420Z", "detail": "Declined: TRANSACTION_LIMIT_EXCEEDED" }
    ],
    "correlationId": "9f2c8b4e-..."
  }
  ```
- **Errors:** `404 Not Found` if `orderId` does not exist.

### 2.3 Cancel Order
- **Endpoint:** `POST /api/v1/orders/{orderId}/cancel`
- **Required Headers:** `Idempotency-Key`
- **Purpose:** Requests cancellation of an order that has not yet reached a non-cancellable state.
- **Request Body:**
  ```json
  {
    "reason": "CUSTOMER_TYPO"
  }
  ```
- **Expected HTTP Status Codes:**
  - `200 OK` or `202 Accepted` — Cancellation accepted/completed.
  - `404 Not Found` — Order does not exist.
  - `409 Conflict` — Order is already in a non-cancellable or terminal state (e.g., already `REJECTED_PAYMENT` or past cancellation cutoff).

---

## 3. `inventory-service` Endpoints

**Responsibility:** Perishable SKU catalog configuration, stock inspection, manual adjustments, and movement ledger queries.

### 3.1 Create or Update Perishable SKU
- **Endpoint:** `PUT /api/v1/inventory/skus/{sku}`
- **Purpose:** Seed or update SKU catalog metadata and initial stock levels for testing and operations.
- **Request Body:**
  ```json
  {
    "name": "Organic Hass Avocados (Crate)",
    "unitPrice": 45.00,
    "initialAvailableQuantity": 200,
    "reorderThreshold": 50,
    "replenishmentBatchSize": 150,
    "maxOrderQuantity": 500,
    "shelfLifeDays": 7,
    "dailySalesRate": 25,
    "maxSafeReplenishmentQuantity": 175
  }
  ```
- **Validation Rules:** `unitPrice > 0`, `reorderThreshold >= 0`, `replenishmentBatchSize > 0`, `replenishmentBatchSize <= maxSafeReplenishmentQuantity`, `shelfLifeDays >= 1`, `maxOrderQuantity >= 1`.
- **Expected Status Codes:** `200 OK` / `201 Created`, `400 Bad Request`.

### 3.2 Get SKU Stock Snapshot
- **Endpoint:** `GET /api/v1/inventory/skus/{sku}`
- **Purpose:** Inspect real-time stock breakdown to verify `INV-03` (stock conservation, no negative stock, no leaked reservations).
- **Response (`200 OK`):**
  ```json
  {
    "sku": "SKU-AVO-01",
    "name": "Organic Hass Avocados (Crate)",
    "unitPrice": 45.00,
    "availableQuantity": 200,
    "reservedQuantity": 0,
    "committedQuantity": 0,
    "reorderThreshold": 50,
    "replenishmentBatchSize": 150,
    "maxOrderQuantity": 500,
    "shelfLifeDays": 7,
    "maxSafeReplenishmentQuantity": 175,
    "version": 12
  }
  ```

### 3.3 List SKU Stock Movement Ledger
- **Endpoint:** `GET /api/v1/inventory/skus/{sku}/movements?orderId={optional}`
- **Purpose:** Audit every reservation, release, commitment, and replenishment receipt applied to a SKU (verifies `FR-02` and `INV-07` idempotency).
- **Response (`200 OK`):** Ordered list of ledger entries containing `movementId`, `sku`, `type` (`INITIAL_LOAD`, `RESERVED`, `RELEASED`, `COMMITTED`, `REPLENISHMENT_RECEIVED`, `MANUAL_ADJUSTMENT`), `quantityDelta`, `referenceId` (`orderId` or `replenishmentId`), `correlationId`, and `occurredAt`.

### 3.4 Manual Stock Adjustment (Admin / Spoilage Write-Off)
- **Endpoint:** `POST /api/v1/inventory/skus/{sku}/adjustments`
- **Required Headers:** `Idempotency-Key`
- **Purpose:** Simulates physical stock counts or expired perishable write-offs.
- **Request Body:**
  ```json
  {
    "quantityDelta": -20,
    "reason": "SPOILAGE_WRITEOFF"
  }
  ```
- **Expected Status Codes:** `200 OK`, `404 Not Found`, `409 Conflict` (if adjustment would make `availableQuantity < 0`).

---

## 4. `payment-service` Endpoints

**Responsibility:** Simulated customer payment accounts, payment audit inspection, and test fault controls.

### 4.1 Create or Configure Payment Account
- **Endpoint:** `PUT /api/v1/payments/accounts/{accountId}`
- **Purpose:** Seed simulated customer balances and limits for test scenarios.
- **Request Body:**
  ```json
  {
    "customerId": "CUST-1001",
    "balance": 5000.00,
    "perTransactionLimit": 5000.00,
    "status": "ACTIVE"
  }
  ```
  *(Supported account statuses: `ACTIVE`, `FROZEN`.)*
- **Expected Status Codes:** `200 OK` / `201 Created`, `400 Bad Request`.

### 4.2 Get Payment Account Balance & Ledger
- **Endpoint:** `GET /api/v1/payments/accounts/{accountId}`
- **Purpose:** Verify exact remaining balance after successful, declined, or retried orders (verifies `INV-02`).

### 4.3 Get Payment Transaction by Order ID
- **Endpoint:** `GET /api/v1/payments/orders/{orderId}`
- **Purpose:** Inspect the payment decision, charged amount, refund status, and attempt count for an order.
- **Response (`200 OK`):**
  ```json
  {
    "paymentId": "PAY-3b1e9c...",
    "orderId": "ORD-8a7f6c2e-...",
    "paymentAccountId": "ACC-CAFE-1",
    "amount": 8100.00,
    "status": "DECLINED",
    "declineReason": "TRANSACTION_LIMIT_EXCEEDED",
    "correlationId": "9f2c8b4e-...",
    "updatedAt": "2026-01-15T14:22:10.350Z"
  }
  ```
- **Errors:** `404 Not Found` if no payment attempt has been recorded for `orderId`.

---

## 5. `warehouse-service` Endpoints

**Responsibility:** External supplier replenishment Purchase Orders (POs) and inbound receipt confirmation.

### 5.1 List Replenishment Purchase Orders
- **Endpoint:** `GET /api/v1/warehouse/replenishments?sku={optional}&status={optional}`
- **Purpose:** Primary verification endpoint for `INV-01` and `INV-08` (confirming **zero** POs exist for unpaid/typo orders, and no duplicate POs exist for concurrent paid orders).
- **Response (`200 OK`):**
  ```json
  [
    {
      "replenishmentId": "PO-7d2a4f...",
      "sku": "SKU-AVO-01",
      "quantity": 150,
      "status": "DISPATCHED",
      "triggeringOrderId": "ORD-9c1d2e...",
      "estimatedShelfLifeDays": 7,
      "dispatchedAt": "2026-01-15T14:22:12Z",
      "receivedAt": null,
      "correlationId": "9f2c8b4e-..."
    }
  ]
  ```

### 5.2 Get Single Replenishment PO
- **Endpoint:** `GET /api/v1/warehouse/replenishments/{replenishmentId}`
- **Expected Status Codes:** `200 OK`, `404 Not Found`.

### 5.3 Receive Replenishment Shipment (Supplier Delivery)
- **Endpoint:** `POST /api/v1/warehouse/replenishments/{replenishmentId}/receive`
- **Required Headers:** `Idempotency-Key`
- **Purpose:** Marks a `DISPATCHED` supplier PO as `RECEIVED`, triggering stock replenishment credit in `inventory-service`.
- **Expected Status Codes:** `200 OK` / `202 Accepted`, `404 Not Found`, `409 Conflict` (if not in `DISPATCHED` state).

---

## 6. `notification-service` Endpoints

**Responsibility:** Querying persisted simulated customer notifications to verify `INV-04` and `FR-19`/`FR-20`.

### 6.1 List Notifications
- **Endpoint:** `GET /api/v1/notifications?orderId={optional}&recipientEmail={optional}`
- **Purpose:** Verify that declined or confirmed customers received **exactly one** accurate notification with the right reason and correlation ID.
- **Response (`200 OK`):**
  ```json
  [
    {
      "notificationId": "NTF-5a4c2b...",
      "orderId": "ORD-8a7f6c2e-...",
      "recipientEmail": "owner@sunnycafe.example",
      "type": "ORDER_DECLINED",
      "reason": "TRANSACTION_LIMIT_EXCEEDED",
      "subject": "Order ORD-8a7f6c2e-... could not be completed",
      "correlationId": "9f2c8b4e-...",
      "createdAt": "2026-01-15T14:22:11Z"
    }
  ]
  ```

---

## 7. Fault-Injection / Chaos Control Endpoints (Test Profile Only)

To verify the troubleshooting scenarios in [04-troubleshooting-and-failure-modes.md](04-troubleshooting-and-failure-modes.md), each service (enabled **only** in a `dev`/`test` profile) should expose a lightweight fault control endpoint:

- **`POST /internal/faults`** (on `payment-service`, `inventory-service`, `warehouse-service`, `notification-service`)
- **Required Capabilities:**
  - `delayMs` — Inject artificial latency before processing a request or message (tests timeouts, rebalance storms, and sync isolation).
  - `failNextN` — Force the next `N` processing attempts to fail with a transient error (tests retries, backoff, and no-duplicate side effects).
  - `crashAfterDbCommit` (boolean, one-shot) — Terminate/throw immediately after local database commit before any post-commit side effect (tests atomicity between DB and broker).
- **`DELETE /internal/faults`** — Reset all active fault rules.

> **Why this matters:** Without deterministic fault injection, it is almost impossible to prove that your architecture actually survives partial crashes, slow consumers, and duplicate deliveries.

---

## 8. Internal Inter-Service Endpoints (Architect's Choice)

Notice what is **intentionally omitted** from this document:
- Internal endpoints such as "reserve inventory", "authorize payment", or "commit stock" are **NOT** prescribed as HTTP endpoints here.
- If your architecture decides that certain hops (e.g., `order-service -> inventory-service` SKU price/limit validation, or `order-service -> payment-service` authorization) should be **synchronous**, you will design and document those internal API contracts yourself (HTTP/REST or gRPC) in your architecture documentation.
- If your architecture decides a hop should be **asynchronous**, it will happen via Kafka messages rather than an internal HTTP endpoint.
