/** Verifies renewal budgets and lifecycle behavior with an explicit clock instead of wall-clock delays. */

import test from "node:test";
import assert from "node:assert/strict";
import { RefreshScheduler, type RefreshSession, type RefreshSchedulerEvent } from "../src/auth/refresh-scheduler";
import { TokenSession, TokenSessionError, type TokenStatus } from "../src/auth/token-session";

/** Run only timers already due at the requested instant, then settle queued promise callbacks. */
class Clock {
  now = 1_000;
  nextId = 0;
  timers = new Map<number, { callback: () => void; at: number }>();
  setTimer = (callback: () => void, delay: number) => {
    const id = ++this.nextId;
    this.timers.set(id, { callback, at: this.now + delay }); return id;
  };
  clearTimer = (id: unknown) => { this.timers.delete(id as number); };
  options() { return { now: () => this.now, setTimer: this.setTimer, clearTimer: this.clearTimer }; }
  async at(time: number) {
    this.now = time;
    const due = [...this.timers].filter(([, timer]) => timer.at <= time);
    for (const [id, timer] of due) { this.timers.delete(id); timer.callback(); }
    await settle();
  }
}
/** Drain the scheduler promise chain without advancing the fake clock. */
async function settle() { for (let i = 0; i < 6; i++) await Promise.resolve(); }
/** Keep an attempt unresolved to test stop/dispose handling of late completions. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}
/** Connect a mutable status fixture to the scheduler and record observable renewal events. */
function setup(outcome: (attempt: number, state: TokenStatus, clock: Clock) => Promise<TokenStatus>) {
  const clock = new Clock();
  let calls = 0;
  const state: TokenStatus = { state: "ready", expiresAt: 3_000, nextRefreshAt: 2_000, refreshCount: 0 };
  const session: RefreshSession = { status: () => ({ ...state }), refresh: () => { calls++; return outcome(calls, state, clock); } };
  const events: RefreshSchedulerEvent[] = [];
  const scheduler = new RefreshScheduler(session, { ...clock.options(), onEvent: event => events.push(event) });
  return { scheduler, clock, state, session, events, calls: () => calls };
}
/** Model a recoverable failure that publishes a one-second session cooldown. */
function transient(_attempt: number, state: TokenStatus, clock: Clock): Promise<TokenStatus> {
  state.state = "cooldown"; state.nextRefreshAt = clock.now + 1_000;
  return Promise.reject(new TokenSessionError("refresh_network_error", state.nextRefreshAt));
}
/** Model a successful hour-long rotation with the usual one-minute early refresh point. */
function success(_attempt: number, state: TokenStatus, clock: Clock): Promise<TokenStatus> {
  state.state = "ready"; state.refreshCount++; state.expiresAt = clock.now + 3_600_000;
  state.nextRefreshAt = clock.now + 3_540_000;
  return Promise.resolve({ ...state });
}

test("starts at expiry schedule, and temporary failures stop after initial attempt plus two retries", async () => {
  const f = setup(transient);
  f.scheduler.start();
  await f.clock.at(1_999); assert.equal(f.calls(), 0);
  await f.clock.at(2_000); assert.equal(f.calls(), 1);
  await f.clock.at(3_000); assert.equal(f.calls(), 2);
  await f.clock.at(4_000); assert.equal(f.calls(), 3);
  assert.equal(f.scheduler.status().state, "paused");
  assert.equal(f.scheduler.status().pauseReason, "retry_budget_exhausted");
  assert.equal(f.scheduler.status().attemptsRemaining, 0);
  assert.equal(f.clock.timers.size, 0);
  f.scheduler.tick(); f.scheduler.start();
  await f.clock.at(10_000_000);
  assert.equal(f.calls(), 3);
  assert.deepEqual(f.events.filter(event => event.type === "failed").map(event => event.retrying), [true, true, false]);
});

test("only manualReset restores exhausted background retry budget", async () => {
  const f = setup(transient); f.scheduler.start();
  for (const at of [2_000, 3_000, 4_000]) await f.clock.at(at);
  f.scheduler.clear(); f.scheduler.start(); await f.clock.at(5_000);
  assert.equal(f.calls(), 3);
  f.scheduler.manualReset(); await settle();
  assert.equal(f.calls(), 4);
  assert.equal(f.scheduler.status().attemptsUsed, 1);
  assert.equal(f.scheduler.status().pauseReason, undefined);
});

test("successful renewal resets retries for the next token lifetime", async () => {
  const f = setup((attempt, state, clock) => attempt === 2 ? success(attempt, state, clock) : transient(attempt, state, clock));
  f.scheduler.start(); await f.clock.at(2_000); await f.clock.at(3_000);
  assert.equal(f.calls(), 2);
  assert.equal(f.scheduler.status().attemptsUsed, 0);
  assert.equal(f.scheduler.status().attemptsRemaining, 3);
  assert.equal(f.scheduler.status().lastError, undefined);
  const next = f.scheduler.status().nextAttemptAt!;
  await f.clock.at(next);
  assert.equal(f.calls(), 3);
  assert.equal(f.scheduler.status().attemptsUsed, 1);
});

test("terminal and unknown failures stop immediately until an explicit reset", async (t) => {
  for (const failure of [new TokenSessionError("invalid_grant"), new Error("untrusted error description")]) {
    await t.test(failure.name, async () => {
      const f = setup(async () => { throw failure; });
      f.scheduler.start(); await f.clock.at(2_000);
      assert.equal(f.calls(), 1);
      assert.equal(f.scheduler.status().pauseReason, "terminal_error");
      assert.ok(!JSON.stringify(f.scheduler.status()).includes("untrusted"));
      f.scheduler.tick(); await f.clock.at(100_000);
      assert.equal(f.calls(), 1);
      f.scheduler.manualReset(); await settle();
      assert.equal(f.calls(), 2);
    });
  }
});

test("Retry-After is honored and repeated visibility ticks cannot duplicate an attempt", async () => {
  const f = setup(async (_attempt, state, clock) => {
    state.state = "cooldown"; state.nextRefreshAt = clock.now + 90_000;
    throw new TokenSessionError("refresh_rate_limited", state.nextRefreshAt);
  });
  f.scheduler.start(); await f.clock.at(2_000);
  for (let i = 0; i < 10; i++) f.scheduler.tick();
  await f.clock.at(91_999); assert.equal(f.calls(), 1);
  await f.clock.at(92_000); assert.equal(f.calls(), 2);
});

test("tick recalculates after suspension or clock moving backward, without relying on an old timer", async () => {
  const f = setup(success); f.scheduler.start();
  f.clock.now = 500;
  f.scheduler.tick();
  assert.equal([...f.clock.timers.values()][0].at, 2_000);
  f.clock.now = 10_000; // Browser suspension skipped the queued timer.
  f.scheduler.tick(); await settle();
  assert.equal(f.calls(), 1);
  assert.equal(f.scheduler.status().nextAttemptAt, f.state.nextRefreshAt);
  await f.clock.at(10_001); assert.equal(f.calls(), 1);
});

test("a changed refresh timing hint defers without consuming the retry budget or spinning", async () => {
  const f = setup(async (_attempt, _state, clock) => { throw new TokenSessionError("refresh_not_due", clock.now + 20_000); });
  f.scheduler.start(); await f.clock.at(2_000);
  assert.equal(f.scheduler.status().attemptsUsed, 0);
  assert.equal(f.scheduler.status().nextAttemptAt, 22_000);
  for (let i = 0; i < 20; i++) f.scheduler.tick();
  assert.equal(f.calls(), 1);
  await f.clock.at(22_000); assert.equal(f.calls(), 2);
});

test("clear/dispose remove timers, and disposed schedulers cannot restart", async () => {
  const f = setup(success); f.scheduler.start();
  assert.equal(f.clock.timers.size, 1);
  f.scheduler.clear(); assert.equal(f.clock.timers.size, 0);
  await f.clock.at(2_000); assert.equal(f.calls(), 0);
  f.scheduler.start(); await settle(); assert.equal(f.calls(), 1);
  f.scheduler.dispose(); f.scheduler.start(); f.scheduler.manualReset(); f.scheduler.tick();
  await f.clock.at(10_000_000);
  assert.equal(f.calls(), 1);
  assert.equal(f.scheduler.status().state, "disposed");
});

test("a late successful network result after clear cannot restart scheduling or emit success", async () => {
  const pending = deferred<TokenStatus>();
  const f = setup(() => pending.promise);
  f.scheduler.start(); await f.clock.at(2_000);
  assert.equal(f.scheduler.status().state, "refreshing");
  for (let i = 0; i < 20; i++) f.scheduler.tick();
  assert.equal(f.calls(), 1);
  f.scheduler.clear();
  pending.resolve({ ...f.state, nextRefreshAt: 4_000 }); await settle();
  assert.equal(f.scheduler.status().state, "stopped");
  assert.equal(f.clock.timers.size, 0);
  assert.equal(f.events.filter(event => event.type === "refreshed").length, 0);
});

test("signed-out, revoking, and externally-refreshing sessions cannot schedule token work", async () => {
  const f = setup(success);
  for (const state of ["signed_out", "revoking", "refreshing"] as const) {
    f.state.state = state; f.scheduler.start(); f.scheduler.tick();
    await f.clock.at(5_000);
    assert.equal(f.calls(), 0); assert.equal(f.clock.timers.size, 0);
  }
  f.state.state = "ready"; f.scheduler.tick(); await settle();
  assert.equal(f.calls(), 1);
});

// Integration with real token parsing catches successful-refresh loops hidden by simple session mocks.
test("real TokenSession short-TTL rotations schedule in the future instead of a successful refresh loop", async () => {
  const clock = new Clock();
  let requests = 0;
  const tokenResponse = (id: number) => ({ access_token: `access-${id}`, refresh_token: `refresh-${id}`,
    token_type: "Bearer", expires_in: 10, scope: "resource.invoke chatgpt.tokens.use.direct" });
  const session = new TokenSession({ now: () => clock.now, fetch: async () => {
    requests++; return new Response(JSON.stringify(tokenResponse(requests)), { status: 200 });
  } });
  session.install(tokenResponse(0), { clientId: "issued-client", subject: "subject", nonce: "nonce" });
  const scheduler = new RefreshScheduler(session, clock.options());
  scheduler.start();
  assert.equal(scheduler.status().nextAttemptAt, 6_000);
  await clock.at(6_000);
  for (let i = 0; i < 10; i++) await settle();
  assert.equal(requests, 1);
  assert.equal(session.status().refreshCount, 1);
  assert.equal(scheduler.status().nextAttemptAt, 11_000);
  for (let i = 0; i < 10; i++) scheduler.tick();
  await settle(); assert.equal(requests, 1);
  await clock.at(11_000);
  for (let i = 0; i < 10; i++) await settle();
  assert.equal(requests, 2);
  assert.equal(scheduler.status().nextAttemptAt, 16_000);
  scheduler.dispose(); session.clear();
});

/** Advance time during real TokenSession verification to expose expiry and scheduling edge cases. */
function realSessionWithSlowVerifier(lifetimeSeconds: number, verificationMs: number) {
  const clock = new Clock();
  let requests = 0;
  const tokenResponse = (id: number) => ({ access_token: `access-${id}`, refresh_token: `refresh-${id}`,
    token_type: "Bearer", expires_in: lifetimeSeconds, scope: "resource.invoke chatgpt.tokens.use.direct", id_token: "fixture-id-token" });
  const session = new TokenSession({ now: () => clock.now, fetch: async () => {
    requests++; return new Response(JSON.stringify(tokenResponse(requests)), { status: 200 });
  }, verifyRefreshedIdToken: async () => {
    await Promise.resolve();
    clock.now += verificationMs;
  } });
  session.install(tokenResponse(0), { clientId: "issued-client", subject: "subject", nonce: "nonce" });
  const events: RefreshSchedulerEvent[] = [];
  const scheduler = new RefreshScheduler(session, { ...clock.options(), onEvent: event => events.push(event) });
  return { session, scheduler, clock, events, requests: () => requests };
}

test("slow verification past a short token's refresh point pauses after one successful rotation", async () => {
  const f = realSessionWithSlowVerifier(10, 6_000);
  f.scheduler.start();
  await f.clock.at(6_000);
  for (let i = 0; i < 10; i++) await settle();
  assert.equal(f.requests(), 1);
  assert.equal(f.session.status().refreshCount, 1);
  assert.equal(f.session.status().state, "ready"); // Still valid, but its refresh point has passed.
  assert.equal(f.session.status().expiresAt, 16_000);
  assert.equal(f.scheduler.status().state, "paused");
  assert.equal(f.scheduler.status().pauseReason, "refresh_timing_invalid");
  assert.equal(f.scheduler.status().lastError, "refresh_timing_invalid");
  assert.equal(f.clock.timers.size, 0);
  assert.deepEqual(f.events.filter(event => event.type !== "attempt"), [
    { type: "refreshed" }, { type: "failed", code: "refresh_timing_invalid", retrying: false },
  ]);
  for (let i = 0; i < 10; i++) { f.scheduler.start(); f.scheduler.tick(); }
  await f.clock.at(1_000_000);
  assert.equal(f.requests(), 1);
  f.scheduler.dispose(); f.session.clear();
});

test("verification reaching replacement expiry clears tokens and pauses without recording refresh success", async () => {
  const f = realSessionWithSlowVerifier(10, 10_000);
  f.scheduler.start(); await f.clock.at(6_000);
  for (let i = 0; i < 10; i++) await settle();
  assert.equal(f.requests(), 1);
  assert.equal(f.session.status().state, "signed_out");
  assert.equal(f.session.status().lastError, "refresh_timing_invalid");
  assert.equal(f.session.status().refreshCount, 0);
  assert.equal(f.scheduler.status().pauseReason, "refresh_timing_invalid");
  assert.equal(f.clock.timers.size, 0);
  assert.equal(f.events.filter(event => event.type === "refreshed").length, 0);
  f.scheduler.start(); f.scheduler.tick(); await f.clock.at(1_000_000);
  assert.equal(f.requests(), 1);
  f.scheduler.dispose(); f.session.clear();
});

test("normal hour-long real sessions retain the 59-minute schedule after slow verification", async () => {
  const f = realSessionWithSlowVerifier(3_600, 6_000);
  f.scheduler.start();
  assert.equal(f.scheduler.status().nextAttemptAt, 3_541_000);
  await f.clock.at(3_540_999); assert.equal(f.requests(), 0);
  await f.clock.at(3_541_000);
  for (let i = 0; i < 10; i++) await settle();
  assert.equal(f.requests(), 1);
  assert.equal(f.session.status().refreshCount, 1);
  assert.equal(f.scheduler.status().state, "scheduled");
  assert.equal(f.scheduler.status().nextAttemptAt, 7_081_000);
  assert.equal(f.scheduler.status().lastError, undefined);
  assert.equal(f.events.filter(event => event.type === "failed").length, 0);
  for (let i = 0; i < 10; i++) f.scheduler.tick();
  await settle(); assert.equal(f.requests(), 1);
  f.scheduler.dispose(); f.session.clear();
});
