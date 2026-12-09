import { describe, expect, it, vi } from 'vitest';
import type { AgentPolicy } from '@authbox/shared';
import { PolicyEngine } from './policy-engine.js';

function policy(overrides: Partial<AgentPolicy>): AgentPolicy {
  return {
    id: 'policy-1',
    agentId: 'agent-1',
    policyType: 'action_perm',
    rules: {},
    priority: 1,
    enabled: true,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  } as AgentPolicy;
}

describe('PolicyEngine', () => {
  it('denies unknown policy types instead of failing open', () => {
    const engine = new PolicyEngine();
    const decision = engine.evaluate(
      [
        policy({
          policyType: 'scope_access' as AgentPolicy['policyType'],
          rules: { allowedActions: ['read'] },
        }),
      ],
      { agentId: 'agent-1', action: 'read', itemType: 'login', itemId: 'GitHub' },
    );

    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('Unknown policy type');
  });

  it('denies scoped item policies when required request attributes are missing', () => {
    const engine = new PolicyEngine();
    const decision = engine.evaluate(
      [
        policy({
          policyType: 'item_scope',
          rules: { allowedItemTypes: ['login'], allowedItemIds: ['GitHub'] },
        }),
      ],
      { agentId: 'agent-1', action: 'read' },
    );

    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('Missing item type');
  });

  it('gives each item_scope check its own reason, in order', () => {
    const engine = new PolicyEngine();
    const scope = policy({
      id: 'scope',
      policyType: 'item_scope',
      rules: { allowedItemTypes: ['login'], allowedItemIds: ['GitHub'], allowedFolderIds: ['f1'], deniedItemIds: ['Bad'] },
    });
    const reason = (request: Partial<{ itemType: string; itemId: string; folderId: string }>) =>
      engine.evaluate([scope], { agentId: 'agent-1', action: 'read', ...request }).reason;

    expect(reason({ itemType: 'card', itemId: 'Bad' })).toBe('Item explicitly denied');
    expect(reason({ itemType: '', itemId: 'GitHub', folderId: 'f1' })).toBe('Missing item type for scoped policy');
    expect(reason({ itemType: 'card', itemId: 'GitHub', folderId: 'f1' })).toBe("Item type 'card' not in allowed types");
    expect(reason({ itemType: 'login', folderId: 'f1' })).toBe('Missing item ID for scoped policy');
    expect(reason({ itemType: 'login', itemId: 'Other', folderId: 'f1' })).toBe('Item ID not in allowed list');
    expect(reason({ itemType: 'login', itemId: 'GitHub' })).toBe('Missing folder ID for scoped policy');
    expect(reason({ itemType: 'login', itemId: 'GitHub', folderId: 'f2' })).toBe('Folder not in allowed list');
    expect(reason({ itemType: 'login', itemId: 'GitHub', folderId: 'f1' })).toBe('All policies passed');
  });

  it('denies with the same reason when no policy is defined or every one is disabled', () => {
    const engine = new PolicyEngine();
    const request = { agentId: 'agent-1', action: 'read' as const };
    const off = policy({ enabled: false });
    expect(engine.evaluate([], request)).toEqual({ allowed: false, reason: 'No policies defined', appliedPolicies: [] });
    expect(engine.evaluate([off], request)).toEqual({ allowed: false, reason: 'All policies disabled', appliedPolicies: [] });
    const pending = { allowed: false, reason: 'Step-up approval required', appliedPolicies: [] };
    expect(engine.commitStepUp([], request, pending)).toEqual({ allowed: false, reason: 'No policies defined', appliedPolicies: [] });
    expect(engine.commitStepUp([off], request, pending)).toEqual({ allowed: false, reason: 'All policies disabled', appliedPolicies: [] });
  });
});

describe('PolicyEngine rate_limit', () => {
  const hourly = policy({
    id: 'hourly',
    policyType: 'rate_limit',
    rules: { maxRequests: 2, windowSeconds: 3600 },
  });
  const request = { agentId: 'agent-1', action: 'read' as const, itemType: 'login', itemId: 'x' };

  it('keeps a long window when counters are swept', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const engine = new PolicyEngine();
      expect(engine.evaluate([hourly], request).allowed).toBe(true);
      expect(engine.evaluate([hourly], request).allowed).toBe(true);
      expect(engine.evaluate([hourly], request).allowed).toBe(false);

      // The server sweeps every 5 minutes; that must not refill an hourly budget.
      vi.setSystemTime(10 * 60 * 1000);
      engine.pruneExpiredCounters();
      expect(engine.evaluate([hourly], request).allowed).toBe(false);

      vi.setSystemTime(3600 * 1000);
      engine.pruneExpiredCounters();
      expect(engine.evaluate([hourly], request).allowed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives each rate_limit policy its own counter', () => {
    const engine = new PolicyEngine();
    const burst = policy({
      id: 'burst',
      policyType: 'rate_limit',
      priority: 2,
      rules: { maxRequests: 3, windowSeconds: 1 },
    });
    // Both policies are checked on each call; with a shared counter the
    // hourly limit of 2 would only be seen against the burst policy's count.
    expect(engine.evaluate([burst, hourly], request).allowed).toBe(true);
    expect(engine.evaluate([burst, hourly], request).allowed).toBe(true);
    const third = engine.evaluate([burst, hourly], request);
    expect(third.allowed).toBe(false);
    expect(third.reason).toContain('per 3600s');
  });
});

describe('PolicyEngine step_up', () => {
  const request = { agentId: 'agent-1', action: 'read' as const, itemId: 'GitHub' };
  const stepUp = policy({
    id: 'stepup',
    policyType: 'step_up',
    priority: 10,
    rules: { requireApproval: true, approvalTimeoutSeconds: 120 },
  });

  it('surfaces a pending approval id and the policy timeout when every other policy passes', () => {
    const engine = new PolicyEngine();
    const allowRead = policy({ id: 'actions', policyType: 'action_perm', rules: { allowedActions: ['read'] } });

    const decision = engine.evaluate([stepUp, allowRead], request);

    expect(decision.allowed).toBe(false);
    expect(decision.pendingApprovalId).toMatch(/^stepup_/);
    expect(decision.approvalTimeoutMs).toBe(120_000);
    expect(decision.appliedPolicies).toEqual(['stepup', 'actions']);
  });

  it('does not offer an approval when a lower-priority policy denies', () => {
    const engine = new PolicyEngine();
    const proxyOnly = policy({ id: 'actions', policyType: 'action_perm', rules: { allowedActions: ['proxy'] } });

    const decision = engine.evaluate([stepUp, proxyOnly], request);

    expect(decision.allowed).toBe(false);
    expect(decision.pendingApprovalId).toBeUndefined();
    expect(decision.reason).toContain('not permitted');
  });

  it('does not offer an approval when a higher-priority policy denies', () => {
    const engine = new PolicyEngine();
    const denyItem = policy({
      id: 'scope',
      policyType: 'item_scope',
      priority: 20,
      rules: { deniedItemIds: ['GitHub'] },
    });

    const decision = engine.evaluate([stepUp, denyItem], request);

    expect(decision.allowed).toBe(false);
    expect(decision.pendingApprovalId).toBeUndefined();
    expect(decision.reason).toBe('Item explicitly denied');
  });

  it('defaults the approval timeout to 60 seconds', () => {
    const engine = new PolicyEngine();
    const decision = engine.evaluate(
      [policy({ id: 'stepup', policyType: 'step_up', rules: { requireApproval: true } })],
      request,
    );
    expect(decision.approvalTimeoutMs).toBe(60_000);
  });

  it('does not let a pending approval timer keep the process alive', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const engine = new PolicyEngine();
      const pending = engine.requestApproval('stepup_test', request, 60_000);
      const timer = setTimeoutSpy.mock.results.at(-1)?.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);

      expect(engine.resolveApproval('stepup_test', true)).toBe(true);
      await expect(pending).resolves.toBe(true);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('rejects the approval when the timeout elapses', async () => {
    vi.useFakeTimers();
    try {
      const engine = new PolicyEngine();
      const pending = engine.requestApproval('stepup_timeout', request, 5_000);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(5_000);
      await expect(pending).resolves.toBe(false);
      expect(engine.getPendingApprovals()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves no timer behind when the user answers first', async () => {
    vi.useFakeTimers();
    try {
      const engine = new PolicyEngine();
      const pending = engine.requestApproval('stepup_answer', request, 5_000);
      engine.resolveApproval('stepup_answer', false);
      await expect(pending).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PolicyEngine step_up timeout bounds', () => {
  const request = { agentId: 'agent-1', action: 'read' as const, itemId: 'GitHub' };
  const timeoutFor = (approvalTimeoutSeconds: unknown) =>
    new PolicyEngine().evaluate(
      [
        policy({
          id: 'stepup',
          policyType: 'step_up',
          rules: { requireApproval: true, approvalTimeoutSeconds: approvalTimeoutSeconds as number },
        }),
      ],
      request,
    ).approvalTimeoutMs;

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, '30'])(
    'falls back to 60 seconds for an unusable value (%s)',
    (value) => {
      expect(timeoutFor(value)).toBe(60_000);
    },
  );

  it('caps an over-large value at one day', () => {
    expect(timeoutFor(10_000_000)).toBe(86_400_000);
  });

  it('keeps a value inside the bounds', () => {
    expect(timeoutFor(1)).toBe(1_000);
    expect(timeoutFor(86_400)).toBe(86_400_000);
  });
});

describe('PolicyEngine step_up with rate_limit', () => {
  const request = { agentId: 'agent-1', action: 'read' as const, itemId: 'GitHub' };
  const listRequest = { agentId: 'agent-1', action: 'read' as const };
  const stepUp = policy({ id: 'stepup', policyType: 'step_up', priority: 10, rules: { requireApproval: true } });
  const limit = policy({
    id: 'limit',
    policyType: 'rate_limit',
    priority: 0,
    rules: { maxRequests: 2, windowSeconds: 3600 },
  });

  it('does not charge a lower-priority rate limit until the step-up is approved', () => {
    const engine = new PolicyEngine();

    for (let i = 0; i < 3; i++) {
      expect(engine.evaluate([stepUp, limit], listRequest).pendingApprovalId).toBeDefined();
    }
    const pending = engine.evaluate([stepUp, limit], request);
    expect(pending.pendingApprovalId).toBeDefined();

    expect(engine.commitStepUp([stepUp, limit], request, pending)).toEqual({
      allowed: true,
      reason: 'Step-up approval granted by user',
      appliedPolicies: ['stepup', 'limit'],
    });
    expect(engine.commitStepUp([stepUp, limit], request, pending).allowed).toBe(true);

    const exhausted = engine.evaluate([stepUp, limit], request);
    expect(exhausted.allowed).toBe(false);
    expect(exhausted.pendingApprovalId).toBeUndefined();
    expect(exhausted.reason).toBe('Rate limit exceeded: 2 requests per 3600s');
  });

  it('carries on a step-up decision only the fields commitStepUp reads', () => {
    const engine = new PolicyEngine();
    const highLimit = policy({ ...limit, id: 'high', priority: 20 });
    const pending = engine.evaluate([highLimit, stepUp, limit], request);

    expect(Object.keys(pending).sort()).toEqual([
      'allowed',
      'appliedPolicies',
      'approvalTimeoutMs',
      'chargedWindows',
      'pendingApprovalId',
      'reason',
    ]);
    expect(Object.keys(pending.chargedWindows ?? {})).toEqual(['high']);
  });

  it('refuses the approved step-up when the budget ran out while it was pending', () => {
    const engine = new PolicyEngine();
    const first = engine.evaluate([stepUp, limit], request);
    const second = engine.evaluate([stepUp, limit], request);
    const third = engine.evaluate([stepUp, limit], request);
    expect([first, second, third].every((d) => d.pendingApprovalId)).toBe(true);

    expect(engine.commitStepUp([stepUp, limit], request, first).allowed).toBe(true);
    expect(engine.commitStepUp([stepUp, limit], request, second).allowed).toBe(true);
    expect(engine.commitStepUp([stepUp, limit], request, third)).toEqual({
      allowed: false,
      reason: 'Rate limit exceeded: 2 requests per 3600s',
      appliedPolicies: ['stepup', 'limit'],
    });
  });

  it('still charges a rate limit ranked above the step-up when the call is evaluated', () => {
    const engine = new PolicyEngine();
    const highLimit = policy({ ...limit, priority: 20 });

    engine.evaluate([stepUp, highLimit], request);
    const second = engine.evaluate([stepUp, highLimit], request);
    const third = engine.evaluate([stepUp, highLimit], request);
    expect(third.pendingApprovalId).toBeUndefined();
    expect(third.reason).toBe('Rate limit exceeded: 2 requests per 3600s');
    // The approved call already counted against the higher limit: committing
    // it neither charges it again nor refuses it for its own use.
    expect(engine.commitStepUp([stepUp, highLimit], request, second).allowed).toBe(true);
  });
});

describe('PolicyEngine step_up commit re-judges on the policies at approval time', () => {
  const request = { agentId: 'agent-1', action: 'read' as const, itemId: 'GitHub' };
  const stepUp = policy({
    id: 'stepup',
    policyType: 'step_up',
    priority: 10,
    rules: { requireApproval: true, approvalTimeoutSeconds: 86400 },
  });

  it('denies when the time window closed while the approval was pending', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 0, 5, 16, 30));
      const window = policy({
        id: 'hours',
        policyType: 'time_window',
        priority: 0,
        rules: { allowedHours: { start: 16, end: 17 } },
      });
      const engine = new PolicyEngine();
      const pending = engine.evaluate([stepUp, window], request);
      expect(pending.pendingApprovalId).toBeDefined();

      vi.setSystemTime(new Date(2026, 0, 5, 18, 30));
      expect(engine.commitStepUp([stepUp, window], request, pending)).toEqual({
        allowed: false,
        reason: 'Current hour 18 outside allowed window 16-17',
        appliedPolicies: ['stepup', 'hours'],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('denies when a policy changed to refuse the item while the approval was pending', () => {
    const engine = new PolicyEngine();
    const pending = engine.evaluate([stepUp], request);
    expect(pending.pendingApprovalId).toBeDefined();

    const scope = policy({ id: 'scope', policyType: 'item_scope', priority: 0, rules: { deniedItemIds: ['GitHub'] } });
    expect(engine.commitStepUp([stepUp, scope], request, pending)).toEqual({
      allowed: false,
      reason: 'Item explicitly denied',
      appliedPolicies: ['stepup', 'scope'],
    });
  });

  it('denies when every policy was disabled while the approval was pending', () => {
    const engine = new PolicyEngine();
    const pending = engine.evaluate([stepUp], request);

    expect(engine.commitStepUp([{ ...stepUp, enabled: false }], request, pending)).toEqual({
      allowed: false,
      reason: 'All policies disabled',
      appliedPolicies: [],
    });
  });

  it('does not ask again when the step-up policy is still in place', () => {
    const engine = new PolicyEngine();
    const notify = vi.fn();
    engine.onApprovalNeeded = notify;
    const pending = engine.evaluate([stepUp], request);

    expect(engine.commitStepUp([stepUp], request, pending)).toMatchObject({ allowed: true });
    expect(notify).not.toHaveBeenCalled();
  });

  it('charges a rate limit added while the approval was pending, and refuses once it is used up', () => {
    const engine = new PolicyEngine();
    const first = engine.evaluate([stepUp], request);
    const second = engine.evaluate([stepUp], request);

    const added = policy({ id: 'added', policyType: 'rate_limit', priority: 20, rules: { maxRequests: 1, windowSeconds: 3600 } });
    expect(engine.commitStepUp([added, stepUp], request, first).allowed).toBe(true);
    expect(engine.commitStepUp([added, stepUp], request, second)).toEqual({
      allowed: false,
      reason: 'Rate limit exceeded: 1 requests per 3600s',
      appliedPolicies: ['added'],
    });
  });

  it('denies when a higher-ranked rate limit was lowered below the use already counted', () => {
    const engine = new PolicyEngine();
    const high = policy({ id: 'high', policyType: 'rate_limit', priority: 20, rules: { maxRequests: 5, windowSeconds: 3600 } });
    engine.evaluate([high, stepUp], request);
    const pending = engine.evaluate([high, stepUp], request);
    expect(pending.pendingApprovalId).toBeDefined();

    // Two calls are counted; a budget of two still covers this one, one does not.
    expect(engine.commitStepUp([{ ...high, rules: { maxRequests: 2, windowSeconds: 3600 } }, stepUp], request, pending).allowed).toBe(true);
    expect(engine.commitStepUp([{ ...high, rules: { maxRequests: 1, windowSeconds: 3600 } }, stepUp], request, pending)).toMatchObject({
      allowed: false,
      reason: 'Rate limit exceeded: 1 requests per 3600s',
    });
  });
});

describe('PolicyEngine step_up prompt cap', () => {
  const stepUp = policy({ id: 'stepup', policyType: 'step_up', priority: 10, rules: { requireApproval: true } });
  const limit = policy({
    id: 'limit',
    policyType: 'rate_limit',
    priority: 0,
    rules: { maxRequests: 5, windowSeconds: 60 },
  });
  const request = (agentId: string) => ({ agentId, action: 'read' as const, itemId: 'GitHub' });

  /** Evaluate and, when a step-up is offered, open its prompt the way the server does. */
  function ask(engine: PolicyEngine, agentId: string) {
    const decision = engine.evaluate([stepUp, limit], request(agentId));
    if (decision.pendingApprovalId) {
      void engine.requestApproval(decision.pendingApprovalId, request(agentId), decision.approvalTimeoutMs);
    }
    return decision;
  }

  it('opens at most three prompts per agent, however many calls arrive', () => {
    const engine = new PolicyEngine();
    const notify = vi.fn();
    engine.onApprovalNeeded = notify;

    const decisions = Array.from({ length: 1000 }, () => ask(engine, 'agent-1'));

    expect(decisions.filter((d) => d.pendingApprovalId)).toHaveLength(3);
    expect(notify).toHaveBeenCalledTimes(3);
    expect(engine.getPendingApprovals()).toHaveLength(3);
    const refused = decisions[3];
    expect(refused.allowed).toBe(false);
    expect(refused.reason).toBe('Too many step-up approvals pending');
    expect(refused.appliedPolicies).toEqual(['stepup', 'limit']);
    for (const p of engine.getPendingApprovals()) engine.resolveApproval(p.id, false);
  });

  it('counts each agent on its own and frees a slot once a prompt is answered', () => {
    const engine = new PolicyEngine();
    for (let i = 0; i < 3; i++) ask(engine, 'agent-1');

    expect(ask(engine, 'agent-2').pendingApprovalId).toBeDefined();
    expect(ask(engine, 'agent-1').pendingApprovalId).toBeUndefined();

    const [first] = engine.getPendingApprovals();
    engine.resolveApproval(first.id, false);
    expect(ask(engine, 'agent-1').pendingApprovalId).toBeDefined();
    for (const p of engine.getPendingApprovals()) engine.resolveApproval(p.id, false);
  });
});

describe('PolicyEngine step_up commit across a rate-limit window rollover', () => {
  const request = { agentId: 'agent-1', action: 'read' as const, itemId: 'GitHub' };
  const stepUp = policy({ id: 'stepup', policyType: 'step_up', priority: 10, rules: { requireApproval: true } });
  // Ranked above the step-up, so evaluate() charges it before asking.
  const limit = policy({
    id: 'limit',
    policyType: 'rate_limit',
    priority: 20,
    rules: { maxRequests: 2, windowSeconds: 60 },
  });
  const limitOnly = [limit];

  function withFakeTimers(run: () => void): void {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      run();
    } finally {
      vi.useRealTimers();
    }
  }

  it('refuses the approved call when its charge expired and the new window is full', () => {
    withFakeTimers(() => {
      const engine = new PolicyEngine();
      const pending = engine.evaluate([stepUp, limit], request);
      expect(pending.pendingApprovalId).toBeDefined();

      vi.advanceTimersByTime(61_000);
      expect(engine.evaluate(limitOnly, request).allowed).toBe(true);
      expect(engine.evaluate(limitOnly, request).allowed).toBe(true);

      expect(engine.commitStepUp([stepUp, limit], request, pending)).toEqual({
        allowed: false,
        reason: 'Rate limit exceeded: 2 requests per 60s',
        appliedPolicies: ['limit'],
      });
    });
  });

  it('charges the approved call in the new window when its charge expired', () => {
    withFakeTimers(() => {
      const engine = new PolicyEngine();
      const pending = engine.evaluate([stepUp, limit], request);

      vi.advanceTimersByTime(61_000);
      expect(engine.evaluate(limitOnly, request).allowed).toBe(true);
      expect(engine.commitStepUp([stepUp, limit], request, pending).allowed).toBe(true);

      // 1 other call + the approved one fill the new window.
      expect(engine.evaluate(limitOnly, request)).toMatchObject({
        allowed: false,
        reason: 'Rate limit exceeded: 2 requests per 60s',
      });
    });
  });

  it('charges the approved call when its window expired and no call opened a new one', () => {
    withFakeTimers(() => {
      const engine = new PolicyEngine();
      const pending = engine.evaluate([stepUp, limit], request);

      vi.advanceTimersByTime(61_000);
      expect(engine.commitStepUp([stepUp, limit], request, pending).allowed).toBe(true);
      expect(engine.evaluate(limitOnly, request).allowed).toBe(true);
      expect(engine.evaluate(limitOnly, request).allowed).toBe(false);
    });
  });

  it('does not charge the approved call again while its charge is in the current window', () => {
    withFakeTimers(() => {
      const engine = new PolicyEngine();
      const pending = engine.evaluate([stepUp, limit], request);

      vi.advanceTimersByTime(30_000);
      expect(engine.evaluate(limitOnly, request).allowed).toBe(true);
      // The window is full, but one of its two charges is this request's own.
      expect(engine.commitStepUp([stepUp, limit], request, pending).allowed).toBe(true);
      expect(engine.evaluate(limitOnly, request).allowed).toBe(false);

      vi.advanceTimersByTime(30_000);
      expect(engine.evaluate(limitOnly, request).allowed).toBe(true);
    });
  });

  it('judges the approved call as new when windowSeconds changed while it was pending', () => {
    withFakeTimers(() => {
      const engine = new PolicyEngine();
      const pending = engine.evaluate([stepUp, limit], request);

      // Same limit, longer window: the window the call was charged in is replaced.
      const longer = { ...limit, rules: { maxRequests: 2, windowSeconds: 120 } };
      vi.advanceTimersByTime(10_000);
      expect(engine.evaluate([longer], request).allowed).toBe(true);
      expect(engine.evaluate([longer], request).allowed).toBe(true);

      expect(engine.commitStepUp([stepUp, longer], request, pending)).toEqual({
        allowed: false,
        reason: 'Rate limit exceeded: 2 requests per 120s',
        appliedPolicies: ['limit'],
      });
    });
  });

  it('judges the approved call at one moment when its window ends during the commit', () => {
    withFakeTimers(() => {
      const engine = new PolicyEngine();
      const pending = engine.evaluate([stepUp, limit], request);
      expect(engine.evaluate(limitOnly, request).allowed).toBe(true);

      // Lowered to 1 while pending: the other call already uses it up in this window.
      const lowered = { ...limit, rules: { maxRequests: 1, windowSeconds: 60 } };
      // The clock crosses the window end between two reads inside one commit.
      const now = vi.spyOn(Date, 'now').mockReturnValueOnce(59_999).mockReturnValue(60_000);
      try {
        // Judged at 59_999, inside the window its charge landed in, where the
        // other call fills the lowered limit. Reading the clock again for the
        // check would find no window and let the call through uncharged.
        expect(engine.commitStepUp([stepUp, lowered], request, pending)).toEqual({
          allowed: false,
          reason: 'Rate limit exceeded: 1 requests per 60s',
          appliedPolicies: ['limit'],
        });
      } finally {
        now.mockRestore();
      }
    });
  });

  it('charges the approved call in the window it was judged in when that window ends during the commit', () => {
    withFakeTimers(() => {
      const engine = new PolicyEngine();
      // Ranked below the step-up, so evaluate() only checks it and the commit charges it.
      const deferred = { ...limit, priority: 5 };
      const pending = engine.evaluate([stepUp, deferred], request);
      expect(pending.chargedWindows).toEqual({});
      expect(engine.evaluate([deferred], request).allowed).toBe(true);

      // The clock crosses the window end between two reads inside one commit.
      const now = vi.spyOn(Date, 'now').mockReturnValueOnce(59_999).mockReturnValue(60_000);
      try {
        expect(engine.commitStepUp([stepUp, deferred], request, pending).allowed).toBe(true);
      } finally {
        now.mockRestore();
      }

      // Judged and charged at 59_999, so the window opening at 60_000 is empty.
      // Charging on a second clock reading would put the call in that new window.
      vi.setSystemTime(60_000);
      expect(engine.evaluate([deferred], request).allowed).toBe(true);
      expect(engine.evaluate([deferred], request).allowed).toBe(true);
      expect(engine.evaluate([deferred], request).allowed).toBe(false);
    });
  });
});
