import XCTest
import CloudKit
@testable import AuthBox
import AuthBoxCrypto

/// Locks the sync contract between `VaultSyncEngine` and its `VaultBackend` (AppState)
/// without CKSyncEngine or an iCloud container:
/// - a push carries the item's real edit time, not the push time;
/// - a `.serverRecordChanged` conflict never brings back an item deleted locally;
/// - after a conflict the local edit wins, every re-push builds on the server record
///   (change tag carried) until a save or delete of it reaches the server;
/// - sync events that land after `lockVault()` act on the stored rows, not the
///   emptied in-memory list.
@MainActor
final class VaultSyncBackendTests: XCTestCase {

    private let vaultKey = VaultCrypto.generateVaultKey()
    private let zoneID = CKRecordZone.ID(zoneName: "Vault", ownerName: CKCurrentUserDefaultName)

    private func makeState() throws -> (AppState, VaultStore) {
        let store = try VaultStore(inMemory: true)
        return (AppState(store: store, vaultKey: vaultKey), store)
    }

    private func payloadJSON(title: String) throws -> String {
        let data = try JSONEncoder().encode(VaultItemPayload(from: VaultItem(title: title)))
        return try XCTUnwrap(String(data: data, encoding: .utf8))
    }

    private func recordID(_ id: UUID) -> CKRecord.ID {
        CKRecord.ID(recordName: id.uuidString, zoneID: zoneID)
    }

    /// The server's copy of `id`, as it comes back in a `.serverRecordChanged` error.
    private func serverRecord(id: UUID, title: String, updatedAt: Date) throws -> CKRecord {
        try VaultBlobCodec.makeRecord(id: id, plaintextJSON: try payloadJSON(title: title),
                                      vaultKey: vaultKey, updatedAt: updatedAt, zoneID: zoneID)
    }

    // MARK: - Push carries the edit time

    @MainActor
    private final class FixedBackend: VaultSyncEngine.VaultBackend {
        var local: (payloadJSON: String, updatedAt: Date)?
        var lookupFails = false
        struct LookupFailed: Error {}
        init(local: (payloadJSON: String, updatedAt: Date)?) { self.local = local }
        func localPayload(for id: UUID) throws -> (payloadJSON: String, updatedAt: Date)? {
            if lookupFails { throw LookupFailed() }
            return local
        }
        func applyRemoteUpsert(id: UUID, payloadJSON: String, updatedAt: Date?) {}
        func applyRemoteUpdate(id: UUID, payloadJSON: String, updatedAt: Date?) {}
        func applyRemoteDelete(id: UUID) {}
        func syncDidApplyRemoteChanges() {}
    }

    func testPushRecordCarriesTheEditTimeNotThePushTime() throws {
        let editedAt = Date(timeIntervalSince1970: 1_000)
        let backend = FixedBackend(local: (try payloadJSON(title: "GitHub"), editedAt))
        let id = UUID()
        var bases = VaultSyncEngine.ConflictBases()
        let record = try XCTUnwrap(bases.pushRecord(
            for: recordID(id), backend: backend, vaultKey: vaultKey))
        let decoded = try VaultBlobCodec.decode(record, vaultKey: vaultKey)
        XCTAssertEqual(decoded.id, id)
        XCTAssertEqual(decoded.updatedAt, editedAt,
                       "A late push of an old edit must not carry the push time, or it beats newer edits")
    }

    func testPushRecordIsNilWhenTheItemIsGone() throws {
        let backend = FixedBackend(local: nil)
        var bases = VaultSyncEngine.ConflictBases()
        XCTAssertNil(try bases.pushRecord(
            for: recordID(UUID()), backend: backend, vaultKey: vaultKey))
    }

    func testPushRecordThrowsWhenTheLookupFails() {
        let backend = FixedBackend(local: nil)
        backend.lookupFails = true
        var bases = VaultSyncEngine.ConflictBases()
        XCTAssertThrowsError(try bases.pushRecord(
            for: recordID(UUID()), backend: backend, vaultKey: vaultKey))
    }

    // MARK: - Conflict bases (what the engine re-pushes after `.serverRecordChanged`)

    private func conflictError(_ server: CKRecord) -> CKError {
        CKError(.serverRecordChanged, userInfo: [CKRecordChangedErrorServerRecordKey: server])
    }

    /// A conflict the local edit wins: the bases hold the server record and the id
    /// comes back for re-queue.
    private func conflictWonLocally(id: UUID, bases: inout VaultSyncEngine.ConflictBases)
        throws -> (FixedBackend, CKRecord) {
        let editedAt = Date(timeIntervalSince1970: 2_000)
        let backend = FixedBackend(local: (try payloadJSON(title: "Local edit"), editedAt))
        let server = try serverRecord(id: id, title: "Server copy",
                                      updatedAt: Date(timeIntervalSince1970: 1_000))
        let requeue = bases.applySent(savedIDs: [], deletedIDs: [],
                                      failedSaveErrors: [conflictError(server)],
                                      vaultKey: vaultKey, backend: backend)
        XCTAssertEqual(requeue, [server.recordID], "The winning local edit must be re-queued")
        return (backend, server)
    }

    func testConflictWonLocallyRepushesOnTheServerRecordAcrossRetries() throws {
        var bases = VaultSyncEngine.ConflictBases()
        let id = UUID()
        let (backend, server) = try conflictWonLocally(id: id, bases: &bases)

        let first = try XCTUnwrap(bases.pushRecord(for: recordID(id), backend: backend,
                                                   vaultKey: vaultKey))
        XCTAssertTrue(first === server, "The re-push must carry the server record's change tag")
        XCTAssertEqual(try VaultBlobCodec.decode(first, vaultKey: vaultKey).updatedAt,
                       Date(timeIntervalSince1970: 2_000))

        // CKSyncEngine retried or deferred the push: the base is still held.
        let retry = try XCTUnwrap(bases.pushRecord(for: recordID(id), backend: backend,
                                                   vaultKey: vaultKey))
        XCTAssertTrue(retry === server)
    }

    func testSavedRecordSpendsItsConflictBase() throws {
        var bases = VaultSyncEngine.ConflictBases()
        let id = UUID()
        let (backend, server) = try conflictWonLocally(id: id, bases: &bases)

        XCTAssertEqual(bases.applySent(savedIDs: [recordID(id)], deletedIDs: [],
                                       failedSaveErrors: [], vaultKey: vaultKey,
                                       backend: backend), [])

        let next = try XCTUnwrap(bases.pushRecord(for: recordID(id), backend: backend,
                                                  vaultKey: vaultKey))
        XCTAssertFalse(next === server, "A later edit must not build on a spent server record")
    }

    func testDeletedRecordSpendsItsConflictBase() throws {
        var bases = VaultSyncEngine.ConflictBases()
        let id = UUID()
        let (backend, server) = try conflictWonLocally(id: id, bases: &bases)

        _ = bases.applySent(savedIDs: [], deletedIDs: [recordID(id)], failedSaveErrors: [],
                            vaultKey: vaultKey, backend: backend)

        let next = try XCTUnwrap(bases.pushRecord(for: recordID(id), backend: backend,
                                                  vaultKey: vaultKey))
        XCTAssertFalse(next === server)
    }

    func testPushOfAGoneItemDropsItsConflictBase() throws {
        var bases = VaultSyncEngine.ConflictBases()
        let id = UUID()
        let (backend, server) = try conflictWonLocally(id: id, bases: &bases)
        let local = backend.local

        backend.local = nil
        XCTAssertNil(try bases.pushRecord(for: recordID(id), backend: backend, vaultKey: vaultKey))

        backend.local = local
        let next = try XCTUnwrap(bases.pushRecord(for: recordID(id), backend: backend,
                                                  vaultKey: vaultKey))
        XCTAssertFalse(next === server)
    }

    func testFailedLookupKeepsTheConflictBase() throws {
        var bases = VaultSyncEngine.ConflictBases()
        let id = UUID()
        let (backend, server) = try conflictWonLocally(id: id, bases: &bases)

        backend.lookupFails = true
        XCTAssertThrowsError(try bases.pushRecord(for: recordID(id), backend: backend,
                                                  vaultKey: vaultKey))

        backend.lookupFails = false
        let next = try XCTUnwrap(bases.pushRecord(for: recordID(id), backend: backend,
                                                  vaultKey: vaultKey))
        XCTAssertTrue(next === server)
    }

    func testConflictWonByTheServerIsNotRequeued() throws {
        var bases = VaultSyncEngine.ConflictBases()
        let id = UUID()
        let backend = FixedBackend(local: (try payloadJSON(title: "Local edit"),
                                           Date(timeIntervalSince1970: 1_000)))
        let server = try serverRecord(id: id, title: "Server copy",
                                      updatedAt: Date(timeIntervalSince1970: 2_000))

        XCTAssertEqual(bases.applySent(savedIDs: [], deletedIDs: [],
                                       failedSaveErrors: [conflictError(server)],
                                       vaultKey: vaultKey, backend: backend), [])

        let next = try XCTUnwrap(bases.pushRecord(for: recordID(id), backend: backend,
                                                  vaultKey: vaultKey))
        XCTAssertFalse(next === server)
    }

    func testOnlyServerRecordChangedWithAServerRecordIsResolved() throws {
        var bases = VaultSyncEngine.ConflictBases()
        let id = UUID()
        let backend = FixedBackend(local: (try payloadJSON(title: "Local edit"),
                                           Date(timeIntervalSince1970: 2_000)))
        let server = try serverRecord(id: id, title: "Server copy",
                                      updatedAt: Date(timeIntervalSince1970: 1_000))
        let otherCode = CKError(.networkFailure,
                                userInfo: [CKRecordChangedErrorServerRecordKey: server])
        let noServerRecord = CKError(.serverRecordChanged)

        XCTAssertEqual(bases.applySent(savedIDs: [], deletedIDs: [],
                                       failedSaveErrors: [otherCode, noServerRecord],
                                       vaultKey: vaultKey, backend: backend), [],
                       "Retryable errors are CKSyncEngine's to re-queue, not this merge's")

        let next = try XCTUnwrap(bases.pushRecord(for: recordID(id), backend: backend,
                                                  vaultKey: vaultKey))
        XCTAssertFalse(next === server)
    }

    // MARK: - `.serverRecordChanged` conflicts

    func testConflictDoesNotResurrectAnItemDeletedAfterThePush() throws {
        let (state, store) = try makeState()
        let item = VaultItem(title: "GitHub")
        state.addItem(item)
        let id = item.id
        state.didEditItem(item)          // the save now in flight
        state.deleteItem(item)           // deleted before the save comes back

        let server = try serverRecord(id: id, title: "GitHub (other device)",
                                      updatedAt: Date(timeIntervalSince1970: 500))
        let resolution = try VaultSyncEngine.resolveConflict(serverRecord: server,
                                                             vaultKey: vaultKey, backend: state)

        XCTAssertEqual(resolution, .keepServerCopy)
        XCTAssertNil(try store.fetch(id: id), "The deleted item must stay deleted")
        XCTAssertTrue(try store.fetchAll().isEmpty)
        XCTAssertTrue(state.vaultItems.isEmpty)
    }

    func testConflictWithNewerLocalEditKeepsItAndPushesAgain() throws {
        let (state, store) = try makeState()
        let item = VaultItem(title: "Local edit")
        state.addItem(item)
        state.didEditItem(item)
        let server = try serverRecord(id: item.id, title: "Server copy",
                                      updatedAt: item.updatedAt.addingTimeInterval(-60))

        let resolution = try VaultSyncEngine.resolveConflict(serverRecord: server,
                                                             vaultKey: vaultKey, backend: state)

        XCTAssertEqual(resolution, .pushLocalEdit)
        XCTAssertEqual(try store.fetch(id: item.id)?.title, "Local edit")
    }

    func testConflictWithNewerServerCopyAdoptsIt() throws {
        let (state, store) = try makeState()
        let item = VaultItem(title: "Local edit")
        state.addItem(item)
        let serverAt = item.updatedAt.addingTimeInterval(60)
        let server = try serverRecord(id: item.id, title: "Server copy", updatedAt: serverAt)

        let resolution = try VaultSyncEngine.resolveConflict(serverRecord: server,
                                                             vaultKey: vaultKey, backend: state)

        XCTAssertEqual(resolution, .keepServerCopy)
        let stored = try XCTUnwrap(store.fetch(id: item.id))
        XCTAssertEqual(stored.title, "Server copy")
        XCTAssertEqual(stored.updatedAt, serverAt)
        XCTAssertEqual(try store.fetchAll().count, 1)
    }

    // MARK: - Sync events after lock

    func testRemoteUpsertAfterLockUpdatesTheStoredRowInPlace() throws {
        let (state, store) = try makeState()
        let item = VaultItem(title: "Before")
        state.addItem(item)
        state.lockVault()

        let remoteAt = item.updatedAt.addingTimeInterval(60)
        state.applyRemoteUpsert(id: item.id, payloadJSON: try payloadJSON(title: "After"),
                                updatedAt: remoteAt)

        let rows = try store.fetchAll()
        XCTAssertEqual(rows.count, 1, "A pull after lock must update the row, not add a duplicate")
        XCTAssertEqual(rows.first?.title, "After")
        XCTAssertEqual(rows.first?.updatedAt, remoteAt)
    }

    func testRemoteUpsertAfterLockKeepsANewerLocalEdit() throws {
        let (state, store) = try makeState()
        let item = VaultItem(title: "Newer local")
        state.addItem(item)
        state.lockVault()

        state.applyRemoteUpsert(id: item.id, payloadJSON: try payloadJSON(title: "Older remote"),
                                updatedAt: item.updatedAt.addingTimeInterval(-60))

        let rows = try store.fetchAll()
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows.first?.title, "Newer local")
    }

    func testRemoteDeleteAfterLockRemovesTheStoredRow() throws {
        let (state, store) = try makeState()
        let item = VaultItem(title: "Gone elsewhere")
        state.addItem(item)
        state.lockVault()

        state.applyRemoteDelete(id: item.id)

        XCTAssertTrue(try store.fetchAll().isEmpty)
    }

    func testRemoteChangesAfterLockDoNotRepopulateTheList() throws {
        let (state, _) = try makeState()
        state.addItem(VaultItem(title: "Secret"))
        state.lockVault()

        state.syncDidApplyRemoteChanges()

        XCTAssertTrue(state.vaultItems.isEmpty, "A locked vault must not list items")
    }

    func testLocalPayloadAfterLockStillReadsTheStoredRow() throws {
        let (state, _) = try makeState()
        let item = VaultItem(title: "Queued push")
        state.addItem(item)
        state.lockVault()

        let local = try XCTUnwrap(state.localPayload(for: item.id))
        XCTAssertEqual(local.updatedAt, item.updatedAt)
        XCTAssertTrue(local.payloadJSON.contains("Queued push"))
    }

    func testDidEditItemStampsAndSavesTheEditTime() throws {
        let (state, store) = try makeState()
        let item = VaultItem(title: "Edited")
        state.addItem(item)
        let old = Date(timeIntervalSince1970: 1_000)
        item.updatedAt = old
        try store.save()

        item.title = "Edited again"
        state.didEditItem(item)

        let stored = try XCTUnwrap(store.fetch(id: item.id))
        XCTAssertGreaterThan(stored.updatedAt, old)
        XCTAssertEqual(try state.localPayload(for: item.id)?.updatedAt, stored.updatedAt)
    }

    // MARK: - VaultStore.fetch(id:)

    func testStoreFetchByIdReturnsTheMatchingRowOrNil() throws {
        let store = try VaultStore(inMemory: true)
        let a = VaultItem(title: "A")
        let b = VaultItem(title: "B")
        try store.insert(a)
        try store.insert(b)

        XCTAssertEqual(try store.fetch(id: b.id)?.title, "B")
        XCTAssertEqual(try store.fetch(id: a.id)?.id, a.id)
        XCTAssertNil(try store.fetch(id: UUID()))
    }
}
