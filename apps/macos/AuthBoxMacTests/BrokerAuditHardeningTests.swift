//
//  BrokerAuditHardeningTests.swift
//  Regressions for the broker / audit / provisioning hardening:
//    - a persistent broker socket answers EVERY request, not only the first;
//    - failed-auth intents stay denied but only the first 20 per 60 s are sealed;
//    - an audit fact that failed to reach disk is neither kept in the chain nor
//      advances the head anchor, and a partial write leaves no fragment behind;
//    - provisioning rejects a checksum-invalid recovery phrase before deriving,
//      and a phrase split by newlines/tabs derives like the single-spaced one.
//

import XCTest
import Network
@testable import AuthBoxMac

private final class HardeningAnchor: AuditHeadAnchorStore, @unchecked Sendable {
    private var head: AuditHead?
    func load() -> AuditHead? { head }
    func save(_ h: AuditHead) { head = h }
    func clear() { head = nil }
}

private struct PassingBiometric: BiometricAuthenticating {
    func authenticate(reason: String) async -> Result<Void, AuthError> { .success(()) }
    func availability() -> Result<Void, AuthError> { .success(()) }
}

private struct IdentityKeyWrap: VaultKeyWrapping {
    func wrap(masterKey: Data) throws -> Data { masterKey }
    func unwrap(wrapped: Data, reason: String) async throws -> Data { wrapped }
    func isProvisioned() -> Bool { false }
    func provisionIfNeeded() throws {}
}

private final class MemoryWrappedKeyStore: WrappedKeyStore, @unchecked Sendable {
    var blob: Data?
    func save(_ data: Data) throws { blob = data }
    func load() throws -> Data? { blob }
    func clear() throws { blob = nil }
}

@MainActor
final class BrokerAuditHardeningTests: XCTestCase {

    private static let token = "hardening-test-bearer-token"

    private func capability() -> [String: AgentCapability] {
        let stamp = Date(timeIntervalSince1970: 0)
        let cap = AgentCapability(id: "agent-1", name: "Test Agent", policies: [
            AgentPolicy(id: "p-action", agentId: "agent-1", policyType: .action_perm,
                        rules: PolicyRules(allowedActions: [.read]),
                        priority: 10, enabled: true, createdAt: stamp, updatedAt: stamp),
        ], tokenHash: AgentToken.hash(BrokerAuditHardeningTests.token))
        return [cap.id: cap]
    }

    // MARK: - A22: failed-auth seal cap

    func test_failed_auth_flood_is_denied_but_seals_are_capped() async {
        let audit = AuditLog()
        let broker = AuthorizationBroker(engine: PolicyEngine(), audit: audit, capabilities: capability)
        let attempts = AuthorizationBroker.failedAuthSealCap + 5
        for i in 0..<attempts {
            let intent = i.isMultiple(of: 2)
                ? AccessIntent(agentId: "ghost-\(i)", action: .read, token: "x")
                : AccessIntent(agentId: "agent-1", action: .read, token: "wrong")
            let effect = await broker.decide(intent)
            XCTAssertFalse(effect.allowed, "attempt \(i) must stay denied past the seal cap")
        }
        XCTAssertEqual(audit.facts.count, AuthorizationBroker.failedAuthSealCap,
                       "only the first \(AuthorizationBroker.failedAuthSealCap) failed attempts per window are sealed")
        XCTAssertTrue(audit.verify())

        // An authenticated decision is never subject to the failed-auth cap.
        let ok = await broker.decide(AccessIntent(agentId: "agent-1", action: .read,
                                                  token: BrokerAuditHardeningTests.token))
        XCTAssertTrue(ok.allowed)
        XCTAssertEqual(audit.facts.count, AuthorizationBroker.failedAuthSealCap + 1)
    }

    func test_failed_auth_seal_budget_resets_after_window() async {
        var clock = Date(timeIntervalSince1970: 1_000)
        let audit = AuditLog()
        let broker = AuthorizationBroker(engine: PolicyEngine(), audit: audit,
                                         capabilities: capability, now: { clock })
        let cap = AuthorizationBroker.failedAuthSealCap
        let bad = AccessIntent(agentId: "agent-1", action: .read, token: "wrong")
        for _ in 0..<(cap + 3) { _ = await broker.decide(bad) }
        XCTAssertEqual(audit.facts.count, cap, "first window exhausted")

        // Past the window: the budget starts over, so failed attempts are sealed again.
        clock = clock.addingTimeInterval(AuthorizationBroker.failedAuthWindow + 1)
        let denied = await broker.decide(bad)
        XCTAssertFalse(denied.allowed)
        XCTAssertEqual(audit.facts.count, cap + 1, "the first attempt of a new window is sealed")
        for _ in 0..<(cap + 3) { _ = await broker.decide(bad) }
        XCTAssertEqual(audit.facts.count, cap * 2, "and the new window is capped again")
        XCTAssertTrue(audit.verify())
    }

    // MARK: - A22: one persistent socket answers every request

    func test_persistent_socket_answers_second_request() async throws {
        let port: UInt16 = 19913
        let broker = AuthorizationBroker(engine: PolicyEngine(), audit: AuditLog(), capabilities: capability)
        try broker.start(on: port)
        defer { broker.stop() }
        let deadline = Date().addingTimeInterval(3)
        while !broker.isRunning && Date() < deadline {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTAssertTrue(broker.isRunning)

        let intent = AccessIntent(agentId: "agent-1", action: .read, token: BrokerAuditHardeningTests.token)
        let effects = try await sendTwice(intent, toPort: port)
        XCTAssertEqual(effects.count, 2)
        XCTAssertTrue(effects.allSatisfy(\.allowed), "both requests on one connection are answered")
    }

    /// Sends `intent` twice over ONE WebSocket connection, waiting for each reply.
    /// Fails with a timeout if the broker stops answering after the first.
    private func sendTwice(_ intent: AccessIntent, toPort port: UInt16) async throws -> [AccessEffect] {
        let params = NWParameters.tcp
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        let conn = NWConnection(to: .url(URL(string: "ws://127.0.0.1:\(port)")!), using: params)
        let queue = DispatchQueue(label: "test.ws.hardening")

        return try await withCheckedThrowingContinuation { cont in
            var resumed = false
            var effects: [AccessEffect] = []
            func finish(_ result: Result<[AccessEffect], Error>) {
                guard !resumed else { return }
                resumed = true
                conn.cancel()
                cont.resume(with: result)
            }
            func roundTrip() {
                let payload = (try? JSONEncoder().encode(intent)) ?? Data()
                let meta = NWProtocolWebSocket.Metadata(opcode: .text)
                let ctx = NWConnection.ContentContext(identifier: "intent", metadata: [meta])
                conn.send(content: payload, contentContext: ctx, isComplete: true,
                          completion: .contentProcessed { err in
                    if let err { finish(.failure(err)); return }
                    conn.receiveMessage { data, _, _, recvErr in
                        if let recvErr { finish(.failure(recvErr)); return }
                        guard let data, let effect = try? JSONDecoder().decode(AccessEffect.self, from: data) else {
                            finish(.failure(URLError(.cannotParseResponse))); return
                        }
                        effects.append(effect)
                        if effects.count == 2 { finish(.success(effects)) } else { roundTrip() }
                    }
                })
            }
            conn.stateUpdateHandler = { state in
                switch state {
                case .ready: roundTrip()
                case .failed(let e): finish(.failure(e))
                default: break
                }
            }
            conn.start(queue: queue)
            queue.asyncAfter(deadline: .now() + 3) { finish(.failure(URLError(.timedOut))) }
        }
    }

    // MARK: - A27: audit chain only advances on a confirmed write

    func test_unwritable_store_does_not_advance_chain_or_anchor() throws {
        // A directory at the log path: FileHandle(forWritingTo:) fails, so the
        // fact never reaches disk.
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("audit-unwritable-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let anchor = HardeningAnchor()
        let log = AuditLog(url: dir, anchor: anchor, now: { Date(timeIntervalSince1970: 100) })
        XCTAssertEqual(anchor.load()?.count, 0, "precondition: TOFU anchored the empty chain")

        log.append(intent: AccessIntent(agentId: "a", action: .read, itemType: "login", itemId: "x"),
                   effect: AccessEffect(allowed: true, reason: "ok", appliedPolicies: []))

        XCTAssertEqual(log.facts.count, 0, "an unsealed fact is not kept in the in-memory chain")
        XCTAssertEqual(anchor.load()?.count, 0, "and the head anchor does not move past it")
        XCTAssertTrue(log.verify())
    }

    func test_file_store_append_reports_success() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("audit-ok-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: url) }
        let fact = AuditFact(seq: 0, timestamp: Date(timeIntervalSince1970: 1), agentId: "a",
                             action: "read", itemId: nil, allowed: true, reason: "ok",
                             prevHash: AuditLog.genesisHash, hash: "h")
        XCTAssertTrue(AuditFileStore(url: url).append(fact))
        XCTAssertEqual(AuditFileStore(url: url).load(), [fact])
    }

    private struct DiskFull: Error {}

    private func fact(_ seq: Int, prev: String) -> AuditFact {
        AuditFact(seq: seq, timestamp: Date(timeIntervalSince1970: Double(seq)), agentId: "a",
                  action: "read", itemId: nil, allowed: true, reason: "ok",
                  prevHash: prev, hash: "h\(seq)")
    }

    func test_file_store_append_reports_failed_write() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("audit-enospc-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: url) }
        let first = fact(0, prev: AuditLog.genesisHash)
        XCTAssertTrue(AuditFileStore(url: url).append(first))

        var failing = AuditFileStore(url: url)
        failing.write = { _, _ in throw DiskFull() }
        XCTAssertFalse(failing.append(fact(1, prev: first.hash)), "a failed write is reported, not swallowed")
        XCTAssertEqual(AuditFileStore(url: url).load(), [first])
    }

    func test_partial_write_is_cut_back_so_the_next_line_still_decodes() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("audit-partial-\(UUID().uuidString).jsonl")
        defer { try? FileManager.default.removeItem(at: url) }
        let first = fact(0, prev: AuditLog.genesisHash)
        XCTAssertTrue(AuditFileStore(url: url).append(first))
        let before = try Data(contentsOf: url)

        // Half the line reaches the file, then the disk fills up.
        var partial = AuditFileStore(url: url)
        partial.write = { handle, line in
            try handle.write(contentsOf: line.prefix(line.count / 2))
            throw DiskFull()
        }
        XCTAssertFalse(partial.append(fact(1, prev: first.hash)))
        XCTAssertEqual(try Data(contentsOf: url), before, "the fragment is truncated away")

        let next = fact(1, prev: first.hash)
        XCTAssertTrue(AuditFileStore(url: url).append(next))
        XCTAssertEqual(AuditFileStore(url: url).load(), [first, next],
                       "the next sealed line does not fuse with a leftover fragment")
    }

    // MARK: - A23: checksum-invalid recovery phrase is rejected

    private func makeSession(_ store: MemoryWrappedKeyStore) -> VaultSession {
        VaultSession(biometric: PassingBiometric(), keyWrap: IdentityKeyWrap(),
                     wrappedStore: store, idleTimeout: 0)
    }

    func test_provision_rejects_checksum_invalid_mnemonic() {
        let store = MemoryWrappedKeyStore()
        let session = makeSession(store)
        // 12 valid wordlist words whose checksum does not match.
        let bad = Array(repeating: "abandon", count: 12).joined(separator: " ")
        XCTAssertThrowsError(try session.provisionAndUnlock(mnemonic: bad)) { error in
            XCTAssertEqual(error as? VaultSessionError, .invalidMnemonic)
        }
        XCTAssertFalse(session.isUnlocked)
        XCTAssertNil(store.blob, "nothing is provisioned from an invalid phrase")
    }

    func test_provision_accepts_valid_mnemonic() throws {
        let store = MemoryWrappedKeyStore()
        let session = makeSession(store)
        let good = Array(repeating: "abandon", count: 11).joined(separator: " ") + " about"
        XCTAssertTrue(try session.provisionAndUnlock(mnemonic: good))
        XCTAssertTrue(session.isUnlocked)
        XCTAssertNotNil(store.blob)
    }

    func test_phrase_pasted_one_word_per_line_derives_the_same_vault_key() throws {
        let words = Array(repeating: "abandon", count: 11) + ["about"]
        let single = words.joined(separator: " ")
        let messy = "\n  " + words[0..<6].joined(separator: "\n") + "\t\t"
            + words[6...].joined(separator: "   ") + " \n"
        XCTAssertEqual(VaultSession.normalizeMnemonic(messy), single)
        XCTAssertEqual(VaultSession.normalizeMnemonic(single), single, "a clean phrase is unchanged")

        let a = makeSession(MemoryWrappedKeyStore())
        let b = makeSession(MemoryWrappedKeyStore())
        XCTAssertTrue(try a.provisionAndUnlock(mnemonic: single))
        XCTAssertTrue(try b.provisionAndUnlock(mnemonic: messy))
        XCTAssertNotNil(a.masterKeyForTesting)
        XCTAssertEqual(a.masterKeyForTesting, b.masterKeyForTesting)
    }
}
