# FreshBulk — Perishable Goods Order & Replenishment Platform

> **Specification-Driven Architecture Challenge (Java Microservices & Apache Kafka)**

---

## 1. Purpose of This Specification

This repository contains a **requirements-first, specification-driven architecture goal**—not code and not a pre-baked solution.

Your goal is to **research, design, and eventually implement** a Java microservices system using Apache Kafka (alongside synchronous protocols where appropriate) that solves a deceptively hard real-world distributed systems problem: **balancing synchronous and asynchronous processing when independent-looking microservices actually have strict business dependencies.**

### The Problem This System Exists to Prove

In distributed systems, asynchronous message queues and event-driven architectures are frequently oversold with the slogan *"decouple everything so every service can act independently."* In reality, business processes are rarely independent:

1. **Delivery & Ordering Are Not Free:** Many messaging systems do not provide guaranteed, exactly-once, in-order message delivery. Apache Kafka does **not** give you end-to-end exactly-once processing out of the box—it can only be approximated or achieved through deliberate engineering across producers, brokers, consumers, and state stores.
2. **Idempotency Is Mandatory:** If a consumer performs a side effect more than once when a message is redelivered, retried, or replayed during a failure or rebalance, your data and your customers' bank accounts will be corrupted.
3. **Naive Decoupling Creates Costly Real-World Bugs:** Consider a customer purchasing perishable groceries who accidentally types too many zeros on an order quantity:
   - An **Inventory** consumer sees the huge order and immediately triggers a **Warehouse** replenishment order to restock the depleted item.
   - Meanwhile, a **Payment** consumer rejects the charge (insufficient funds, card limit, or fraud check).
   - The **Notification** service emails the customer that their order was declined—and the customer realizes they never wanted 10,000 crates of avocados in the first place.
   - **The catastrophe:** If the services were naively decoupled without coordinating causality, the **Warehouse replenishment order still goes through**. Days later, truckloads of perishable inventory arrive that cannot be sold before they expire.

Your architecture must prevent this failure mode—and the broader class of sync/async, ordering, duplicate-delivery, and partial-failure bugs—**without** collapsing into a fragile, tightly coupled synchronous monolith where one slow downstream service takes down the entire platform.

---

## 2. How to Read & Use These Specifications

This specification is intentionally structured to separate **what the system MUST do** from **how you CHOOSE to architect it**:

- **Provided here:** Business context from zero, hard domain invariants, functional & non-functional requirements, API endpoint contracts, inter-service communication constraints, acceptance test scenarios, and a troubleshooting catalog of real failure modes.
- **Intentionally left for YOU to research & design:** Sync vs. async boundaries (where not hard-constrained), workflow coordination strategy, Kafka topic topology and partitioning strategy, broker/producer/consumer delivery configuration, state-to-event atomicity mechanism, deduplication storage design, retry/dead-letter design, and Java framework/tooling choices.

> **Rule of engagement:** Before writing Java code, treat every `[ARCHITECTURAL DECISION REQUIRED]` callout across these documents as a research assignment. Document your choices in Architecture Decision Records (ADRs) explaining *why* your design satisfies the invariants and survives the failure modes in [04-troubleshooting-and-failure-modes.md](spec/04-troubleshooting-and-failure-modes.md).

---

## 3. Specification Map

Read the files in order:

| Document | Focus | What You Will Learn |
| :--- | :--- | :--- |
| [spec/01-domain-and-requirements.md](spec/01-domain-and-requirements.md) | **Domain, Rules & Acceptance Criteria** | The business problem from zero, bounded contexts for all 5 services, hard business invariants (`INV-*`), functional requirements (`FR-*`), non-functional requirements (`NFR-*`), and concrete end-to-end verification scenarios. |
| [spec/02-api-and-endpoints.md](spec/02-api-and-endpoints.md) | **API & Endpoints Contract** | Every REST endpoint to expose across the platform, required headers, payload semantics, status code expectations, and fault-injection/observability endpoints needed to test the architecture. |
| [spec/03-service-communication-contract.md](spec/03-service-communication-contract.md) | **Service Communication & Design Boundaries** | Every required interaction between services, latency and reversibility constraints, logical message/event requirements, guarantees you must engineer, and the list of mandatory ADRs you must author. |
| [spec/04-troubleshooting-and-failure-modes.md](spec/04-troubleshooting-and-failure-modes.md) | **Troubleshooting & Failure Playbook** | 12 concrete distributed-systems failure modes (`FAIL-01` to `FAIL-12`), how they manifest, how to diagnose them in a running Java + Kafka system, and the chaos tests your implementation must pass. |

---

## 4. Target Platform Constraints

- **Implementation Language:** Java (modern LTS, e.g., Java 21+).
- **Architectural Style:** Microservices with independent deployability and **isolated data ownership** (no shared database tables across services).
- **Messaging Backbone:** Apache Kafka for asynchronous event/message flows.
- **Synchronous Transport:** HTTP/REST (mandatory for external APIs defined in `02-api-and-endpoints.md`; internal sync transport—if and where you choose sync—is your design choice).
- **Scope Boundary:** No UI is required; all external verification happens via HTTP APIs, observable logs/metrics/traces, database inspection, and Kafka inspection.

---

## 5. Suggested Execution Roadmap

1. **Phase 1 — Study the Spec:** Read all four documents under `spec/` thoroughly. Map out every invariant (`INV-01` through `INV-08`) and every failure mode (`FAIL-01` through `FAIL-12`).
2. **Phase 2 — Research & Design (No Code Yet):** Research the open architectural questions in `spec/03-service-communication-contract.md` and `spec/04-troubleshooting-and-failure-modes.md`. Produce your system diagrams and complete all required ADRs (`ADR-01` through `ADR-08`).
3. **Phase 3 — Baseline Implementation:** Build the 5 Java microservices with their required endpoints, local databases, and chosen communication mechanisms. Pass the happy-path and typo-order acceptance tests.
4. **Phase 4 — Chaos & Failure Proof:** Execute every failure scenario in `spec/04-troubleshooting-and-failure-modes.md` against your running system (kill processes mid-flight, replay messages, delay consumers, send duplicate requests, inject out-of-order deliveries) and prove every invariant still holds.
