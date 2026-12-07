---
name: Database concurrency tests
description: How to test lock behaviour between parallel transactions in API tests without touching real data.
---

Lock and race tests need several real connections; the single-connection temp-table test store cannot exercise them.

**Why:** Temp tables are visible to one session only, so parallel transactions on other connections would not see the test data.

**How to apply:** Use a throwaway schema with a connection pool pinned to it via search_path, drop it in the after hook, and pause work inside a locked transaction with a test trigger that waits on an advisory lock held by the test. Detect blocking through pg_locks instead of sleeps.

Never mark pooled clients as "already released" by object identity.

**Why:** pg pools reuse client objects, so an identity-based guard skipped a later commit and left a transaction open, hanging the next test.

**How to apply:** Keep release state per acquisition (a closure flag), and always register cleanup so a failed assertion cannot leave locks behind.
