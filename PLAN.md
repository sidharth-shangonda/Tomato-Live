# Tomato Live implementation plan

The public REST contract and race conditions drive the build. Create new local commits at each stage. Only claim the tests documented in the validation log after running them.

1. Bootstrap TypeScript, migrations and a real PostgreSQL/PostGIS test database.
2. Add roles, evaluation actors, orders, payments and high-frequency locations. Check identity, idempotency, raw-body verification and the paid-order gate.
3. Run a separate queue worker. Lock orders before riders, reserve physical slots, reassign expired offers and recover missed work. Test real concurrent transactions.
4. Add customer-only tracking, ETA and fact-bound AI tools. Check missed events, stale fixes and authorization.
5. Exercise route batching, demand-aware scheduling and role-based rate limits without changing the nearest-rider rule.
6. Run a moving-rider simulator, saturation and recovery checks. Ship deployment files, API docs, evidence and walkthrough notes.

The database owns every assignment and capacity decision. A simulation or optional optimization must never bypass the same production commands. Test data stays isolated from real accounts and payments.
