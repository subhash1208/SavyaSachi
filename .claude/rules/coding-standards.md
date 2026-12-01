---
description: "Use when writing TypeScript or Node web-framework code — enforces explicit types, async I/O, 3-tier architecture, and testing conventions."
paths: ["**/*.ts", "**/*.tsx"]
---

# Coding Standards

## TypeScript
- 100% explicit type coverage on all function signatures; no `any` (narrow `unknown` instead)
- `async` functions (`async`/`await`) for ALL DB queries, LLM calls, network requests
- Specific exception handling → map to an HTTP error response in routers
- Never block the Node event loop with sync calls (`*Sync` fs/crypto APIs, CPU-heavy loops)
- Module-level state: immutable constants only — see Module-Level State below.

## Architecture (3-Tier)
- Routers: Validate via zod schemas, delegate to services via constructor or DI. ZERO business logic.
- Services: Business logic, orchestrates repos/agents
- Repositories: Data access only. Parameterized SQL. Never raw string interpolation.

## Testing
- Test runner as declared in package.json (Vitest or Jest); await async tests
- Mock configuration reads in ALL tests (reads env vars that don't exist in CI)
- Co-locate tests in `app/tests/` directory

## Naming
- Files: snake_case (`order_agent.ts`)
- Classes: PascalCase (`OrderAgent`)

## Error Handling
- WHEN catching exceptions in services → raise an HTTP error with appropriate status code
- WHEN LLM/MCP calls fail → log error, return graceful fallback message
- NEVER leak stack traces to the client
- NEVER use a catch-all `catch` without logging

## Canonical Code Patterns

### Async I/O (REQUIRED for DB / LLM / MCP)
```typescript
// ✅ CORRECT
export async function fetchConversation(sessionId: string): Promise<Conversation | null> {
  const { rows } = await pool.query<ConversationRow>('SELECT * FROM conversations WHERE session_id = $1', [sessionId]);
  return rows[0] ? toConversation(rows[0]) : null;
}

// ❌ WRONG — blocks event loop
export function fetchConversation(sessionId: string): Conversation | null {
  const rows = JSON.parse(readFileSync('conversations.json', 'utf8')) as ConversationRow[];
  return rows.find((r) => r.session_id === sessionId) ?? null;
}
```

### Exception → HTTP Error Mapping
```typescript
// service.ts
export async function getUser(userId: string): Promise<User> {
  const user = await userRepo.get(userId);
  if (!user) throw new UserNotFoundError(userId); // specific service-layer error
  return user;
}

// router.ts
app.get('/users/:userId', async (req, res) => {
  try {
    res.json(UserOut.fromDomain(await userService.getUser(req.params.userId)));
  } catch (err) {
    if (err instanceof UserNotFoundError) {
      res.status(404).json({ detail: err.message });
      return;
    }
    throw err;
  }
});
```

### Test with Mocked `get_config()`
```typescript
import { describe, it, expect, vi } from 'vitest';
import { getConfig } from './config';
import { MyAgent } from './my-agent';

vi.mock('./config', () => ({
  getConfig: vi.fn(() => ({ MCP_URL: 'http://localhost:8080' })),
}));

describe('MyAgent', () => {
  it('uses config', async () => {
    const result = await MyAgent.createAndExecute({ event: {}, userInput: 'hi' });
    expect(result.text).toBeTruthy();
    expect(getConfig).toHaveBeenCalled();
  });
});
```

### Type Discipline
```typescript
// ✅ CORRECT
async function processItems(items: Item[], limit = 10): Promise<Record<string, number>> {
  ...
}

// ❌ WRONG — implicit any, missing return type
function processItems(items, limit = 10) {
  ...
}
```

## Simplicity First
- Prefer the smallest implementation that is complete, readable, and production-grade. Fewer lines is a tiebreaker — never an excuse to drop types, async I/O, error handling, or logging.
- Before writing non-trivial logic, search BOTH the local codebase (platform APIs, existing dependencies) AND the web for an existing or simpler approach. "Look it up" means the web too, not just grep — verify the current library API and the idiomatic pattern against real sources, preferring the last 12–18 months. Never invent an approach from memory.
- Two modules with the same shape (get token → HTTP call → parse → validate → log) should share a base class or helper, not be copy-edited. Duplicated structure is a defect, caught at review.
- Tests should land near 1–2× production lines. Past ~2×, you are testing the test suite. Cover each behaviour once, at the lowest level that can fail.
- Reserve mutation testing for security- and correctness-critical paths, named up front. Applying it to every string literal and log level costs hours and buys nothing.
- Treat over-engineering as a defect, caught at review. Do not add an abstraction, indirection, configuration knob, or layer the current requirement does not demand: no factory with one implementation, interface with one implementor, unused config knob, or generalisation for a second case that does not exist. Solve the problem in front of you.
- Rewrite any function that needs a comment to explain WHAT it does; comments explain WHY a non-obvious decision was made. Self-evident code needs none.
- Before handing off work, re-read your diff and remove every line you can without losing a type annotation, error path, log line, or test. If it can be shorter, it is not finished. Length is not thoroughness — a reviewer reading 300 lines where 80 would do will miss the bug in both.

## Documentation Discipline
- JSDoc is COMPACT by house style. One line for most functions, imperative mood. Add @param/@returns/@throws primarily when a parameter, side-effect, or failure mode is non-obvious from the signature — TypeScript types already document types, so never restate them in prose.
- No numeric line ceiling: no style guide or linter enforces one, and canonical JSDoc examples run well past five lines when @param/@returns/@throws are genuinely needed. Default to short and let content decide — brevity is a preference here, not a standard.
- Function/method JSDoc: no usage tutorials, no `@example` blocks duplicating the tests, no rationale essays, no change history, no ASCII diagrams. Module header comments are exempt — a brief "Typical usage example:" block is fine, and a CLI script header may run several screens.
- Prefer short, single-purpose comments that explain WHY, not WHAT. Multi-line block comments are legitimate and expected for non-obvious algorithms, source citations, `eslint-disable` justifications, and required legal/license headers — multi-paragraph block comments are sanctioned, so never flag these.
- Doc-to-code proportion is a HUMAN REVIEW heuristic, not a machine check: if a diff's added JSDoc/comment lines clearly dwarf its added code lines, cut the prose. No off-the-shelf linter measures this.
- EXCEPTION, and it is the opposite of brevity: LLM tool descriptions are the model-facing contract. Anthropic's tool-use guidance calls for detailed descriptions — purpose, every argument, and an explicit WHEN NOT TO CALL negative scope. Write these in full; the practical ceiling is the 1024-character tool-description limit, not house brevity.
- Do not create a `.md` file to explain a change unless explicitly asked.

## Module-Level State (globals)
- ALLOWED at module level: immutable constants in UPPER_SNAKE_CASE (`string`, `number`, `readonly` tuples, frozen objects), prompt strings in `*_prompts.ts`, the logger instance, and type/interface/zod-schema definitions.
- Judge module-level state by MUTATION PATTERN, not by type. A handle created once at startup and never mutated afterwards — DB pool, HTTP client — is fine at module level or in a startup-initialised container, as framework tutorials do. A collection WRITTEN TO during request or invocation handling (cache, registry, per-request accumulator) must NOT live at bare module scope.
- Module-level `let` reassignment is discouraged but legal. Reserve it for the one-time startup-populated singleton; never for a value mutated per request.
- WHY (failure modes, not style):
  - Tests leak into each other — module state survives the whole test-runner process, so ordering silently decides outcomes. Standard fix is a per-test setup/teardown, a module mock reset, or DI overrides.
  - Import-time reads freeze values — a bare `process.env[...]` at module level captures whatever existed at import and ignores later refresh.
  - Concurrency — requests interleave on one event loop, and background worker threads may run beside the event loop; unsynchronised shared state is a data race.
  - Lifecycle leaks — state set during one agent invocation survives into the next, so one user's data can surface in another user's turn.
- USE INSTEAD, in order: pass it in as a parameter or constructor argument; framework DI for request scope and a startup-initialised container for process-scoped resources; instance attributes on the owning class for per-invocation state; `AsyncLocalStorage` for ambient per-request values (note: it does not propagate into worker threads); a memoiser with a bounded size for genuine memoisation of pure functions.
- A memoised zero-argument settings/config getter is a standard pattern, NOT an anti-pattern — tests override it via DI or a reset hook. It only becomes a bug when the value must reflect a live runtime refresh; then add an explicit invalidate hook rather than dropping the cache. Never memoise an `async` function's Promise.
- IF a process-scoped singleton is genuinely unavoidable it MUST have: bounded size; a lock MATCHING THE CONCURRENCY MODEL — an async mutex when every mutator is an async task on one event loop, a worker-thread-safe primitive when any mutator is a real worker thread such as a background worker — never held across unrelated I/O; an explicit reset function; that reset wired into the config-refresh path; and a test asserting reset clears it.
- A single atomic dict get/set needs no lock; any check-then-act or read-modify-write sequence needs one unconditionally, including one that spans an `await`.
- NEVER hold secrets, tokens, user ids, or session data in module-level state.
