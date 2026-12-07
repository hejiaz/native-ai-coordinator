# @native-ai/coordinator

Guarded dispatch preparation, durable routing, and restart recovery. The local coordinator owns dispatch
identity, delivery reconciliation, and concurrency. It orchestrates endpoints and moves bytes through
`@native-ai/workspace` — it never authors a worker's answer.

## Reconciliation

Dispatch is `prepared → submitted/unknown → native receipt → terminal → artifact ready`, not an
exactly-once guarantee. After an uncertain submission or a crash, `CoordinatorService` reconciles any attempt
whose send had started by **observe-then-collect** instead of resending it, so a crash between Send and
acknowledgment cannot double-send.

## Atomic preparation and the one send check

`SessionOpenProcessor` builds the canonical `AttemptRecord` from durable state: the session's exact target, the
adapter's transport and capacity pool, the input-artifact revisions routing authorized, the instruction revision its
assignment was planned under (held once, in the turn's request) and the policy revision it read.
`reserveDispatch()` (`storage/repositories/task-dispatch.ts`) commits the turn with its lease and queued send in one
transaction: it binds the turn once to its assignment (task, session, objective, delivery and instruction revision),
checks that the session is ready and bound to the exact target, asks the one target check, and checks global and
pool capacity (one native-turn slot stays reserved for the router) and the budget its unsent turns hold.

Nothing reaches the product before the send begins. In the transaction that charges the turn, the one send check
asks that the task is active and on the turn's instruction and policy revisions, that the policy revision is still
the latest, and that the exact target is still eligible. The unique delivery fingerprint rejects duplicate delivery.
A routing decision acts only under the revisions of the run that planned it; a saved policy pauses each task until it
is resumed and expires every dispatch proposal still waiting on a decision.

Depends on `@native-ai/shared`, `@native-ai/policy`, `@native-ai/routing`, `@native-ai/workspace`, `@native-ai/endpoint`.
