//
//  AuthorizationBroker.swift
//  P4 — the local MCP authorization gateway. A real WebSocket server bound to
//  127.0.0.1:19876 (loopback only). Agents connect, send an AccessIntent as
//  JSON, and receive an AccessEffect. Every decision runs through the
//  deny-by-default PolicyEngine and is sealed into the tamper-evident AuditLog.
//
//  Loopback enforcement is twofold: the listener requires the loopback interface,
//  and each new connection's peer is checked to be a loopback host. Non-local
//  peers are dropped before any intent is read.
//
//  WebSocket framing uses Network.framework's native NWProtocolWebSocket — no
//  hand-rolled RFC 6455 codec.
//

import Foundation
import Network

@MainActor
final class AuthorizationBroker: ObservableObject {
    static let port: UInt16 = 19876

    @Published private(set) var isRunning = false
    @Published private(set) var lastError: String?

    private var listener: NWListener?
    private let engine: PolicyEngine
    private let audit: AuditLog
    /// Resolves an agentId to its granted capability at decision time.
    private let capabilities: () -> [String: AgentCapability]
    private let queue = DispatchQueue(label: "com.authbox.mac.broker")
    /// Clock for the failed-auth window; injectable so the window reset is testable.
    private let now: () -> Date

    // Failed-auth flood guard: unknown-agent / bad-token intents are sealed
    // into the audit chain, and each seal is a file write plus a Keychain
    // update. Without a cap, any local process can spam the loopback socket
    // and grow audit-chain.jsonl without bound while stalling the UI. Intents
    // beyond the window cap are still DENIED — only their individual seal is
    // skipped.
    private var failedAuthWindowStart = Date.distantPast
    private var failedAuthCount = 0
    static let failedAuthWindow: TimeInterval = 60
    static let failedAuthSealCap = 20

    /// True while the failed-auth seal budget for the current window lasts;
    /// every call counts one failed attempt.
    private func shouldSealFailedAuth() -> Bool {
        let t = now()
        if t.timeIntervalSince(failedAuthWindowStart) > Self.failedAuthWindow {
            failedAuthWindowStart = t
            failedAuthCount = 0
        }
        failedAuthCount += 1
        return failedAuthCount <= Self.failedAuthSealCap
    }

    init(engine: PolicyEngine, audit: AuditLog,
         capabilities: @escaping () -> [String: AgentCapability],
         now: @escaping () -> Date = Date.init) {
        self.engine = engine
        self.audit = audit
        self.capabilities = capabilities
        self.now = now
    }

    // MARK: - Lifecycle

    func start(on port: UInt16 = AuthorizationBroker.port) throws {
        guard listener == nil else { return }
        let params = NWParameters.tcp
        params.requiredInterfaceType = .loopback          // loopback-only bind
        params.allowLocalEndpointReuse = true
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)

        let listener = try NWListener(using: params, on: NWEndpoint.Port(rawValue: port)!)
        listener.stateUpdateHandler = { [weak self] state in
            Task { @MainActor in
                switch state {
                case .ready:  self?.isRunning = true
                case .failed(let e): self?.lastError = "\(e)"; self?.isRunning = false
                case .cancelled: self?.isRunning = false
                default: break
                }
            }
        }
        listener.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
        listener.start(queue: queue)
        self.listener = listener
    }

    func stop() {
        listener?.cancel()
        listener = nil
        isRunning = false
    }

    // MARK: - Connection handling

    private nonisolated func accept(_ conn: NWConnection) {
        guard isLoopbackPeer(conn) else { conn.cancel(); return }
        conn.start(queue: queue)
        receive(on: conn)
    }

    /// Defense in depth: accept ONLY verified loopback IP literals. A `.name`
    /// peer (e.g. "localhost") is rejected — it depends on resolver state and is
    /// a dead path for real inbound TCP, so it would only be an over-broad accept.
    /// (SEC-006) Note: loopback proves locality, NOT identity — per-agent token
    /// authentication in `decide` is the real gate (SEC-001).
    private nonisolated func isLoopbackPeer(_ conn: NWConnection) -> Bool {
        if case let .hostPort(host, _) = conn.endpoint {
            switch host {
            case .ipv4(let a): return a.isLoopback
            case .ipv6(let a): return a.isLoopback
            default: return false
            }
        }
        return false
    }

    private nonisolated func receive(on conn: NWConnection) {
        conn.receiveMessage { [weak self] data, context, _, error in
            // NWProtocolWebSocket delivers every complete message with
            // isComplete == true, so gating the re-arm on !isComplete answered
            // only the FIRST request per connection and never cancelled dead
            // sockets. Keep listening while the socket is healthy; tear it
            // down on error, on the peer's close frame, or at end of stream
            // (both of which arrive with error == nil).
            let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                as? NWProtocolWebSocket.Metadata
            if meta?.opcode == .close || context?.isFinal == true {
                conn.cancel()
                return
            }
            // Only data frames carry intents; control frames are never parsed.
            if let data, !data.isEmpty, meta?.opcode == .text || meta?.opcode == .binary {
                self?.process(data, on: conn)
            }
            if error == nil {
                self?.receive(on: conn)   // keep listening on a persistent socket
            } else {
                conn.cancel()
            }
        }
    }

    private nonisolated func process(_ data: Data, on conn: NWConnection) {
        Task { @MainActor in
            let effect = await self.decide(data)
            let payload = (try? JSONEncoder().encode(effect)) ?? Data("{}".utf8)
            let meta = NWProtocolWebSocket.Metadata(opcode: .text)
            let ctx = NWConnection.ContentContext(identifier: "effect", metadata: [meta])
            conn.send(content: payload, contentContext: ctx, isComplete: true, completion: .idempotent)
        }
    }

    // MARK: - Decision (deny-by-default + step-up + audit)

    func decide(_ data: Data) async -> AccessEffect {
        guard let intent = try? JSONDecoder().decode(AccessIntent.self, from: data) else {
            return AccessEffect(allowed: false, reason: "Malformed intent", appliedPolicies: [])
        }
        return await decide(intent)
    }

    func decide(_ intent: AccessIntent) async -> AccessEffect {
        // SEC-001: authenticate the agent BEFORE evaluating policies. Loopback
        // proves locality, not identity — every local process can reach this
        // socket. An unknown agent or a bad/absent bearer token is denied
        // fail-closed, and the attempt is still sealed into the audit chain so a
        // brute-force or impersonation attempt is itself a tamper-evident Fact.
        // Failed-auth seals are capped per window (see shouldSealFailedAuth);
        // the denial itself is unconditional.
        guard let capability = capabilities()[intent.agentId] else {
            let effect = AccessEffect(allowed: false, reason: "Unknown agent", appliedPolicies: [])
            return shouldSealFailedAuth() ? sealed(intent, effect) : effect
        }
        guard AgentToken.matches(intent.token, storedHash: capability.tokenHash) else {
            let effect = AccessEffect(allowed: false, reason: "Agent authentication failed", appliedPolicies: [])
            return shouldSealFailedAuth() ? sealed(intent, effect) : effect
        }

        var effect = engine.evaluate(capability.policies, intent: intent)
        if let approvalId = effect.pendingApprovalId {
            let approved = await engine.requestApproval(approvalId, intent: intent)
            effect = AccessEffect(
                allowed: approved,
                reason: approved ? "Approved via step-up" : "Denied or timed out at step-up",
                appliedPolicies: effect.appliedPolicies)
        }
        return sealed(intent, effect)
    }

    /// Seal a decision into the audit chain and return it. The audit Fact never
    /// records the bearer token — only agentId/action/itemId/allowed/reason.
    @discardableResult
    private func sealed(_ intent: AccessIntent, _ effect: AccessEffect) -> AccessEffect {
        audit.append(intent: intent, effect: effect)
        return effect
    }
}
