import type { AgentPolicy, PolicyRules } from '@authbox/shared';

export interface AccessRequest {
  agentId: string;
  action: 'read' | 'use' | 'proxy';
  itemType?: string;
  itemId?: string;
  folderId?: string;
}

export interface AccessDecision {
  allowed: boolean;
  reason: string;
  appliedPolicies: string[];
  /** When step-up is required, this contains a request ID to track the approval. */
  pendingApprovalId?: string;
  /** How long to wait for the step-up approval, from the policy's approvalTimeoutSeconds. */
  approvalTimeoutMs?: number;
  /**
   * On a step-up decision: the rate_limit policies ranked below the step-up,
   * which evaluate() only checked. commitStepUp charges them on approval.
   */
  deferredPolicyIds?: string[];
}

type PolicyResult = { allowed: boolean; reason: string; pendingApprovalId?: string };

const DEFAULT_APPROVAL_TIMEOUT_SECONDS = 60;
/** Longest step-up wait a policy may ask for; also keeps the delay inside setTimeout's range. */
const MAX_APPROVAL_TIMEOUT_SECONDS = 24 * 60 * 60;
/**
 * Most step-up prompts one agent may have open at once. Rate limits ranked
 * below a step-up are only charged on approval, so this is what bounds the
 * prompts (and pending entries) a flood of calls can create.
 */
const MAX_PENDING_APPROVALS_PER_AGENT = 3;

/**
 * Policy rules arrive unvalidated, and setTimeout turns NaN, 0, negatives and
 * delays above 2^31-1 ms into an immediate auto-deny. Use the default for an
 * unusable value and cap a long one.
 */
function approvalTimeoutMs(seconds: unknown): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return DEFAULT_APPROVAL_TIMEOUT_SECONDS * 1000;
  }
  return Math.min(seconds, MAX_APPROVAL_TIMEOUT_SECONDS) * 1000;
}

export interface PendingApproval {
  id: string;
  agentId: string;
  action: string;
  itemType?: string;
  itemId?: string;
  reason: string;
  createdAt: number;
  resolve: (approved: boolean) => void;
}

/** Enabled policies, highest priority first. */
function byPriority(policies: AgentPolicy[]): AgentPolicy[] {
  return policies.filter((p) => p.enabled).sort((a, b) => b.priority - a.priority);
}

export class PolicyEngine {
  /** Keyed by `${policyId}\u0000${agentId}`: each rate_limit policy keeps its own window. */
  private rateLimitCounters = new Map<string, { count: number; windowStart: number; windowMs: number }>();
  private pendingApprovals = new Map<string, PendingApproval>();

  /** Callback invoked when step-up approval is needed. Set by the MCP server. */
  onApprovalNeeded?: (approval: PendingApproval) => void;

  evaluate(policies: AgentPolicy[], request: AccessRequest): AccessDecision {
    if (policies.length === 0) {
      return { allowed: false, reason: 'No policies defined', appliedPolicies: [] };
    }

    const enabled = byPriority(policies);

    if (enabled.length === 0) {
      return { allowed: false, reason: 'All policies disabled', appliedPolicies: [] };
    }

    const applied: string[] = [];
    const deferred: string[] = [];
    let stepUp: { pendingApprovalId: string; approvalTimeoutMs: number } | undefined;

    for (const policy of enabled) {
      // Behind a pending step-up the call may never be granted (the user can
      // refuse, and list_available_services never asks), so a rate limit there
      // is only checked here and is charged by commitStepUp once approved.
      const defer = stepUp !== undefined && policy.policyType === 'rate_limit';
      const result: PolicyResult = defer
        ? this.checkRateLimit(policy.id, request.agentId, policy.rules, 'check')
        : this.evaluatePolicy(policy, request);
      applied.push(policy.id);
      if (defer) deferred.push(policy.id);

      if (result.allowed) continue;

      // A step-up is only offered once every other policy has passed, so a
      // user approval can never override an unrelated deny, including one from
      // a lower-priority policy that comes later in this loop.
      if (result.pendingApprovalId) {
        stepUp ??= {
          pendingApprovalId: result.pendingApprovalId,
          approvalTimeoutMs: approvalTimeoutMs(policy.rules.approvalTimeoutSeconds),
        };
        continue;
      }

      return { allowed: false, reason: result.reason, appliedPolicies: applied };
    }

    if (stepUp) {
      if (this.pendingApprovalCount(request.agentId) >= MAX_PENDING_APPROVALS_PER_AGENT) {
        return { allowed: false, reason: 'Too many step-up approvals pending', appliedPolicies: applied };
      }
      return {
        allowed: false,
        reason: 'Step-up approval required',
        appliedPolicies: applied,
        deferredPolicyIds: deferred,
        ...stepUp,
      };
    }

    return { allowed: true, reason: 'All policies passed', appliedPolicies: applied };
  }

  /**
   * Finish a step-up the user approved, judging the request again on
   * `policies` as they stand now (the caller re-reads them): an approval can
   * wait up to a day, and in that time a time window may close or the user may
   * narrow or disable a policy. Step-up policies are skipped, so this never
   * asks again. Rate limits are charged at most once per request: one charged
   * by evaluate() is only checked with this request already counted; one
   * deferred, or added since, is charged here, and only when every policy
   * passes.
   */
  commitStepUp(
    policies: AgentPolicy[],
    request: AccessRequest,
    pending: AccessDecision,
  ): AccessDecision {
    const enabled = byPriority(policies);
    if (enabled.length === 0) {
      return {
        allowed: false,
        reason: policies.length === 0 ? 'No policies defined' : 'All policies disabled',
        appliedPolicies: [],
      };
    }

    const applied: string[] = [];
    const toCharge: AgentPolicy[] = [];

    for (const policy of enabled) {
      applied.push(policy.id);
      let result: PolicyResult;
      if (policy.policyType === 'step_up') {
        continue;
      } else if (policy.policyType === 'rate_limit') {
        const charged =
          pending.appliedPolicies.includes(policy.id) &&
          !pending.deferredPolicyIds?.includes(policy.id);
        result = this.checkRateLimit(
          policy.id, request.agentId, policy.rules, charged ? 'counted' : 'check',
        );
        if (!charged) toCharge.push(policy);
      } else {
        result = this.evaluatePolicy(policy, request);
      }
      if (!result.allowed) {
        return { allowed: false, reason: result.reason, appliedPolicies: applied };
      }
    }

    for (const policy of toCharge) {
      this.checkRateLimit(policy.id, request.agentId, policy.rules, 'charge');
    }
    return { allowed: true, reason: 'Step-up approval granted by user', appliedPolicies: applied };
  }

  /**
   * Narrow a list of item IDs to the ones every enabled item_scope policy lets
   * the agent see: explicitly denied IDs are removed, and an allow-list keeps
   * only its own entries. Used so list_available_services does not reveal
   * services the agent is barred from.
   */
  visibleItems(policies: AgentPolicy[], itemIds: string[]): string[] {
    const scopes = policies.filter((p) => p.enabled && p.policyType === 'item_scope');
    return itemIds.filter((id) =>
      scopes.every(
        (p) =>
          !p.rules.deniedItemIds?.includes(id) &&
          (!p.rules.allowedItemIds || p.rules.allowedItemIds.includes(id)),
      ),
    );
  }

  private evaluatePolicy(policy: AgentPolicy, request: AccessRequest): PolicyResult {
    const rules = policy.rules;

    switch (policy.policyType) {
      case 'item_scope':
        return this.checkItemScope(rules, request);
      case 'action_perm':
        return this.checkActionPermission(rules, request);
      case 'rate_limit':
        return this.checkRateLimit(policy.id, request.agentId, rules, 'charge');
      case 'time_window':
        return this.checkTimeWindow(rules);
      case 'step_up':
        return this.checkStepUp(rules);
      default:
        return { allowed: false, reason: `Unknown policy type: ${policy.policyType}` };
    }
  }

  private checkItemScope(
    rules: PolicyRules,
    request: AccessRequest,
  ): { allowed: boolean; reason: string } {
    if (rules.deniedItemIds?.includes(request.itemId ?? '')) {
      return { allowed: false, reason: 'Item explicitly denied' };
    }

    if (rules.allowedItemTypes && !request.itemType) {
      return { allowed: false, reason: 'Missing item type for scoped policy' };
    }

    if (rules.allowedItemTypes && request.itemType) {
      const allowed = rules.allowedItemTypes as string[];
      if (!allowed.includes(request.itemType)) {
        return { allowed: false, reason: `Item type '${request.itemType}' not in allowed types` };
      }
    }

    if (rules.allowedItemIds && !request.itemId) {
      return { allowed: false, reason: 'Missing item ID for scoped policy' };
    }

    if (rules.allowedItemIds && request.itemId) {
      if (!rules.allowedItemIds.includes(request.itemId)) {
        return { allowed: false, reason: 'Item ID not in allowed list' };
      }
    }

    if (rules.allowedFolderIds && !request.folderId) {
      return { allowed: false, reason: 'Missing folder ID for scoped policy' };
    }

    if (rules.allowedFolderIds && request.folderId) {
      if (!rules.allowedFolderIds.includes(request.folderId)) {
        return { allowed: false, reason: 'Folder not in allowed list' };
      }
    }

    return { allowed: true, reason: 'Item scope check passed' };
  }

  private checkActionPermission(
    rules: PolicyRules,
    request: AccessRequest,
  ): { allowed: boolean; reason: string } {
    if (!rules.allowedActions || rules.allowedActions.length === 0) {
      return { allowed: true, reason: 'No action restrictions' };
    }

    if (!rules.allowedActions.includes(request.action)) {
      return { allowed: false, reason: `Action '${request.action}' not permitted` };
    }

    return { allowed: true, reason: 'Action permitted' };
  }

  /**
   * `charge` counts the request when it fits. `check` only asks whether it
   * would fit. `counted` asks whether a request already charged still fits,
   * for a limit lowered after it was charged. The last two change no counter.
   */
  private checkRateLimit(
    policyId: string,
    agentId: string,
    rules: PolicyRules,
    mode: 'charge' | 'check' | 'counted',
  ): { allowed: boolean; reason: string } {
    if (!rules.maxRequests || !rules.windowSeconds) {
      return { allowed: true, reason: 'No rate limit configured' };
    }

    const now = Date.now();
    const windowMs = rules.windowSeconds * 1000;
    const key = `${policyId}\u0000${agentId}`;
    const counter = this.rateLimitCounters.get(key);

    if (!counter || now - counter.windowStart >= counter.windowMs || counter.windowMs !== windowMs) {
      if (mode === 'charge') this.rateLimitCounters.set(key, { count: 1, windowStart: now, windowMs });
      return { allowed: true, reason: 'Rate limit check passed' };
    }

    const used = mode === 'counted' ? counter.count - 1 : counter.count;
    if (used >= rules.maxRequests) {
      return { allowed: false, reason: `Rate limit exceeded: ${rules.maxRequests} requests per ${rules.windowSeconds}s` };
    }

    if (mode === 'charge') counter.count++;
    return { allowed: true, reason: 'Rate limit check passed' };
  }

  private checkTimeWindow(rules: PolicyRules): { allowed: boolean; reason: string } {
    if (!rules.allowedHours) {
      return { allowed: true, reason: 'No time window restriction' };
    }

    const now = new Date();
    const hour = now.getHours();
    const { start, end } = rules.allowedHours;

    const inWindow = start <= end
      ? hour >= start && hour < end
      : hour >= start || hour < end; // wraps midnight

    if (!inWindow) {
      return { allowed: false, reason: `Current hour ${hour} outside allowed window ${start}-${end}` };
    }

    if (rules.allowedDays) {
      const day = now.getDay();
      if (!rules.allowedDays.includes(day)) {
        return { allowed: false, reason: `Day ${day} not in allowed days` };
      }
    }

    return { allowed: true, reason: 'Time window check passed' };
  }

  private checkStepUp(rules: PolicyRules): PolicyResult {
    if (!rules.requireApproval) {
      return { allowed: true, reason: 'No step-up required' };
    }

    // Create a pending approval entry so the caller can wait for user decision.
    const approvalId = `stepup_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    return {
      allowed: false,
      reason: 'Step-up approval required',
      pendingApprovalId: approvalId,
    };
  }

  /**
   * Request step-up approval asynchronously. Returns a promise that resolves
   * when the user approves or rejects the request. Times out after the
   * specified duration (default: 60s), which callers take from the decision's
   * approvalTimeoutMs.
   */
  requestApproval(
    approvalId: string,
    request: AccessRequest,
    timeoutMs = DEFAULT_APPROVAL_TIMEOUT_SECONDS * 1000,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      // Auto-reject on timeout. Unref'd so a pending approval never keeps the
      // process alive, and cleared as soon as the user answers.
      const timer = setTimeout(() => {
        if (this.pendingApprovals.delete(approvalId)) {
          resolve(false);
        }
      }, timeoutMs);
      timer.unref?.();

      const pending: PendingApproval = {
        id: approvalId,
        agentId: request.agentId,
        action: request.action,
        itemType: request.itemType,
        itemId: request.itemId,
        reason: 'Step-up approval required for this action',
        createdAt: Date.now(),
        resolve: (approved: boolean) => {
          clearTimeout(timer);
          this.pendingApprovals.delete(approvalId);
          resolve(approved);
        },
      };

      this.pendingApprovals.set(approvalId, pending);

      // Notify the bridge (extension popup) about the approval request
      this.onApprovalNeeded?.(pending);
    });
  }

  /**
   * Resolve a pending approval (called when user clicks approve/deny in the extension).
   */
  resolveApproval(approvalId: string, approved: boolean): boolean {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return false;

    pending.resolve(approved);
    return true;
  }

  private pendingApprovalCount(agentId: string): number {
    let count = 0;
    for (const pending of this.pendingApprovals.values()) {
      if (pending.agentId === agentId) count++;
    }
    return count;
  }

  /** Get all pending approvals (for UI display). */
  getPendingApprovals(): PendingApproval[] {
    return Array.from(this.pendingApprovals.values());
  }

  /**
   * Drop counters whose window has already ended. Only frees memory: a live
   * window is never reset early, so a limit longer than the sweep interval
   * still holds for its whole window.
   */
  pruneExpiredCounters(now: number = Date.now()): void {
    for (const [key, counter] of this.rateLimitCounters) {
      if (now - counter.windowStart >= counter.windowMs) {
        this.rateLimitCounters.delete(key);
      }
    }
  }
}
