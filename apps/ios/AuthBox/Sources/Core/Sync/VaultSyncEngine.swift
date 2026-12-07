import Foundation
import CloudKit
import OSLog
import AuthBoxCrypto

/// Drives iCloud sync of the vault using `CKSyncEngine` (iOS 17+).
///
/// `ICLOUD_SYNC_ARCHITECTURE.md` §2/§7.3: only AES-GCM ciphertext blobs ever leave
/// the device. This engine is the orchestration that the three already-proven,
/// CloudKit-free layers plug into:
/// - `VaultBlobCodec` (AuthBoxCrypto) — encrypts an item payload into a `CKRecord`
///   carrying only ciphertext, and decrypts on the way back (zero-knowledge on the wire);
/// - `VaultStore.encryptForSync` / the `VaultItemPayload` codec — the on-device crypto;
/// - `VaultSyncReconciler` — pure last-write-wins merge (used by `CKSyncEngine`'s own
///   conflict surface; the engine's record-level state mirrors its `SyncState` model).
///
/// The engine holds the `vaultKey` only in memory (handed in at unlock, cleared at lock).
/// It never persists plaintext and never uploads the seed or the vault key.
///
/// Verification posture: the codec/reconciler/blob layers are unit-tested ahead of the
/// container (see the architecture doc). This orchestration is exercised live against the
/// provisioned container `iCloud.com.authbox.vault` — the CloudKit round-trip is the
/// on-device acceptance step, not a unit test, exactly like the real-StoreKit path.
@available(iOS 17.0, *)
@MainActor
final class VaultSyncEngine {

    /// Where the apply step writes pulled items and reads local items for push.
    /// Kept as a protocol so the engine stays testable and decoupled from SwiftData.
    /// `@MainActor` so a `@MainActor` conformer (AppState) satisfies it cleanly under
    /// Swift 6 strict concurrency, and all calls happen on the main actor.
    @MainActor
    protocol VaultBackend: AnyObject {
        /// The current local item as `VaultItemPayload` JSON plus its real edit time.
        /// The edit time (NOT the push time) is what last-write-wins compares;
        /// stamping the push time would let an offline device's stale edit,
        /// pushed late, overwrite a newer one. Returns nil only when the item is
        /// gone (the engine then drops the push); throws when the lookup itself
        /// failed, so the push stays queued instead. Same lock-race rule as
        /// `applyRemoteUpsert`: must answer after the vault locked mid-event.
        func localPayload(for id: UUID) throws -> (payloadJSON: String, updatedAt: Date)?
        /// Apply a pulled item (insert or update in place, preserving the id),
        /// honoring last-write-wins by `updatedAt`. Must also land when the vault
        /// locked while the event was in flight: the engine decodes with its own
        /// key copy, and CKSyncEngine marks the fetch consumed, so a dropped
        /// change would never be fetched again.
        func applyRemoteUpsert(id: UUID, payloadJSON: String, updatedAt: Date?)
        /// Apply the server copy of an item this device pushed (a `.serverRecordChanged`
        /// conflict), honoring last-write-wins by `updatedAt`. Update-only: never inserts.
        /// A missing row means the item was deleted locally after the push; inserting
        /// the server copy would resurrect it (and the next unlock would re-upload it).
        func applyRemoteUpdate(id: UUID, payloadJSON: String, updatedAt: Date?)
        /// Apply a pulled deletion (same lock-race rule as `applyRemoteUpsert`).
        func applyRemoteDelete(id: UUID)
        /// Called after a batch of pulls so the UI can refresh.
        func syncDidApplyRemoteChanges()
    }

    private static let logger = Logger(subsystem: "com.authbox.app", category: "VaultSync")
    /// The `.serverRecordChanged` server records each push must build on (see `ConflictBases`).
    private var conflictBases = ConflictBases()
    private let containerIdentifier = "iCloud.com.authbox.vault"
    private let zoneID = CKRecordZone.ID(zoneName: "Vault", ownerName: CKCurrentUserDefaultName)
    private let stateDefaultsKey = "authbox.cksync.stateSerialization"

    private weak var backend: VaultBackend?
    private let vaultKey: Data
    private let database: CKDatabase
    private var engine: CKSyncEngine?

    init(vaultKey: Data, backend: VaultBackend,
         container: CKContainer = CKContainer(identifier: "iCloud.com.authbox.vault")) {
        self.vaultKey = vaultKey
        self.backend = backend
        self.database = container.privateCloudDatabase
    }

    // MARK: - Lifecycle

    /// Build the engine, restoring any persisted sync state, and ensure the zone exists.
    func start() {
        guard engine == nil else { return }
        var config = CKSyncEngine.Configuration(
            database: database,
            stateSerialization: loadStateSerialization(),
            delegate: self
        )
        config.automaticallySync = true
        let engine = CKSyncEngine(config)
        self.engine = engine

        // First run (no persisted state): create the custom zone the blobs live in.
        if loadStateSerialization() == nil {
            engine.state.add(pendingDatabaseChanges: [.saveZone(CKRecordZone(zoneID: zoneID))])
        }
    }

    func stop() { engine = nil }

    // MARK: - Local change intake (called by AppState on CRUD)

    func recordLocalUpsert(id: UUID) {
        let recordID = CKRecord.ID(recordName: id.uuidString, zoneID: zoneID)
        engine?.state.add(pendingRecordZoneChanges: [.saveRecord(recordID)])
    }

    func recordLocalDelete(id: UUID) {
        let recordID = CKRecord.ID(recordName: id.uuidString, zoneID: zoneID)
        engine?.state.add(pendingRecordZoneChanges: [.deleteRecord(recordID)])
    }

    /// Enqueue every current local item for upload — used on the first sync after a
    /// device already holds a vault, so existing items propagate to a fresh device.
    func enqueueAllLocal(ids: [UUID]) {
        let changes = ids.map { CKSyncEngine.PendingRecordZoneChange.saveRecord(
            CKRecord.ID(recordName: $0.uuidString, zoneID: zoneID)) }
        engine?.state.add(pendingRecordZoneChanges: changes)
    }

    // MARK: - State persistence

    private func loadStateSerialization() -> CKSyncEngine.State.Serialization? {
        guard let data = UserDefaults.standard.data(forKey: stateDefaultsKey) else { return nil }
        return try? JSONDecoder().decode(CKSyncEngine.State.Serialization.self, from: data)
    }

    private func persist(_ serialization: CKSyncEngine.State.Serialization) {
        guard let data = try? JSONEncoder().encode(serialization) else { return }
        UserDefaults.standard.set(data, forKey: stateDefaultsKey)
    }
}

// MARK: - CKSyncEngineDelegate

@available(iOS 17.0, *)
extension VaultSyncEngine: CKSyncEngineDelegate {

    func handleEvent(_ event: CKSyncEngine.Event, syncEngine: CKSyncEngine) async {
        switch event {
        case let .stateUpdate(update):
            persist(update.stateSerialization)

        case let .fetchedRecordZoneChanges(changes):
            applyFetched(changes)

        case let .sentRecordZoneChanges(sent):
            // CKSyncEngine re-queues retryable failures itself, but NOT
            // `.serverRecordChanged`: that one is merged here or the losing
            // device's edit is silently dropped forever.
            for failed in sent.failedRecordSaves {
                Self.logger.error("sync save failed: \(failed.record.recordID.recordName, privacy: .public) — \(failed.error.localizedDescription, privacy: .public)")
            }
            let requeue = conflictBases.applySent(
                savedIDs: sent.savedRecords.map(\.recordID),
                deletedIDs: sent.deletedRecordIDs,
                failedSaveErrors: sent.failedRecordSaves.map(\.error),
                vaultKey: vaultKey, backend: backend)
            if !requeue.isEmpty {
                syncEngine.state.add(pendingRecordZoneChanges: requeue.map { .saveRecord($0) })
            }

        case .accountChange, .willFetchChanges, .didFetchChanges,
             .willSendChanges, .didSendChanges, .fetchedDatabaseChanges,
             .sentDatabaseChanges, .willFetchRecordZoneChanges, .didFetchRecordZoneChanges:
            break

        @unknown default:
            break
        }
    }

    /// Build the next batch of records to upload. CKSyncEngine asks for this whenever it
    /// has pending record-zone changes; we materialize each pending id into a ciphertext
    /// `CKRecord` via the proven `VaultBlobCodec`, reading the plaintext only here, on-device.
    func nextRecordZoneChangeBatch(
        _ context: CKSyncEngine.SendChangesContext,
        syncEngine: CKSyncEngine
    ) async -> CKSyncEngine.RecordZoneChangeBatch? {
        let scope = context.options.scope
        let pending = syncEngine.state.pendingRecordZoneChanges.filter { scope.contains($0) }
        guard !pending.isEmpty else { return nil }

        // Materialize every pending save into a ciphertext record *here*, on the main actor,
        // reading plaintext + vault key while we're isolated. `recordProvider` is a
        // `@Sendable async` closure that crosses the actor boundary, so it must touch no
        // isolated state — it only does a pure dictionary lookup. CKRecord is
        // `@unchecked Sendable`, so the snapshot is safe to capture.
        var records: [CKRecord.ID: CKRecord] = [:]
        for change in pending {
            guard case let .saveRecord(recordID) = change else { continue }
            let record: CKRecord?
            do {
                record = try conflictBases.pushRecord(for: recordID, backend: backend,
                                                      vaultKey: vaultKey)
            } catch {
                // The lookup failed, not the item: keep the change queued (no record in
                // this batch) rather than dropping the edit as if it were deleted.
                Self.logger.error("sync push deferred: \(recordID.recordName, privacy: .public) — \(error.localizedDescription, privacy: .public)")
                continue
            }
            if let record {
                records[recordID] = record
            } else {
                // The item is gone locally — drop it from the push queue.
                syncEngine.state.remove(pendingRecordZoneChanges: [.saveRecord(recordID)])
            }
        }

        return await CKSyncEngine.RecordZoneChangeBatch(pendingChanges: pending) { [records] recordID in
            records[recordID]
        }
    }

    // MARK: - Record building and conflict resolution (no CKSyncEngine state)

    /// What a `.serverRecordChanged` conflict leaves to do for that record.
    enum ConflictResolution: Equatable {
        /// The local edit is strictly newer: push it again on top of the server record.
        case pushLocalEdit
        /// The server copy stands: it was adopted into the row, or the row is gone
        /// (deleted locally after the push) and stays gone.
        case keepServerCopy
    }

    /// Server records from `.serverRecordChanged` conflicts, keyed by record id. Every
    /// push of that id builds on its server record (change tag intact) until a save or
    /// delete of the id reaches the server, or the item is gone locally. Kept across
    /// batches, so a push that CKSyncEngine retries itself, or defers to a later batch,
    /// still carries the change tag; a fresh record has none and conflicts on every retry.
    /// Holds no CKSyncEngine state: the engine only forwards events and applies the
    /// returned re-queues, so this bookkeeping is unit-tested on its own.
    @MainActor
    struct ConflictBases {
        private var serverRecords: [CKRecord.ID: CKRecord] = [:]

        /// The ciphertext record to upload for a pending save, built on the id's conflict
        /// base when one is held. It carries the item's real edit time from
        /// `VaultBackend.localPayload`, never the push time. Returns nil when the item is
        /// gone locally (or cannot be encoded): the base is dropped and the caller drops
        /// the push. Throws when the backend lookup itself failed: the base is kept and
        /// the caller keeps the push queued.
        mutating func pushRecord(for recordID: CKRecord.ID, backend: VaultBackend?,
                                 vaultKey: Data) throws -> CKRecord? {
            guard let id = UUID(uuidString: recordID.recordName),
                  let local = try backend?.localPayload(for: id),
                  let record = try? VaultBlobCodec.makeRecord(
                      id: id, plaintextJSON: local.payloadJSON, vaultKey: vaultKey,
                      updatedAt: local.updatedAt, zoneID: recordID.zoneID,
                      baseRecord: serverRecords[recordID]) else {
                serverRecords[recordID] = nil
                return nil
            }
            return record
        }

        /// A sent batch came back. Saved and deleted ids reached the server, so their
        /// bases are spent. A failed save with `.serverRecordChanged` and a server record
        /// is resolved through `resolveConflict`: when the local edit wins, the server
        /// record becomes the base and the id is returned for the caller to re-queue
        /// (CKSyncEngine does not retry this error itself, so the edit would be lost);
        /// otherwise the base is dropped. Any other failure is left to CKSyncEngine.
        mutating func applySent(savedIDs: [CKRecord.ID], deletedIDs: [CKRecord.ID],
                                failedSaveErrors: [CKError], vaultKey: Data,
                                backend: VaultBackend?) -> [CKRecord.ID] {
            for recordID in savedIDs + deletedIDs {
                serverRecords[recordID] = nil
            }
            var requeue: [CKRecord.ID] = []
            for failure in failedSaveErrors {
                guard failure.code == .serverRecordChanged,
                      let serverRecord = failure.serverRecord else { continue }
                let recordID = serverRecord.recordID
                let resolution: ConflictResolution
                do {
                    resolution = try VaultSyncEngine.resolveConflict(
                        serverRecord: serverRecord, vaultKey: vaultKey, backend: backend)
                } catch {
                    VaultSyncEngine.logger.error("could not read local item for conflict \(recordID.recordName, privacy: .public) — \(error.localizedDescription, privacy: .public)")
                    continue
                }
                switch resolution {
                case .pushLocalEdit:
                    serverRecords[recordID] = serverRecord
                    requeue.append(recordID)
                case .keepServerCopy:
                    serverRecords[recordID] = nil
                }
            }
            return requeue
        }
    }

    /// Adopt the server copy through the backend's update-only, last-write-wins
    /// `applyRemoteUpdate` (a newer local edit survives it; a locally deleted item is
    /// not brought back), then decide with `VaultBlobCodec.localEditWinsConflict`
    /// whether the local edit must be pushed again. Throws when the local lookup failed.
    static func resolveConflict(serverRecord: CKRecord, vaultKey: Data,
                                backend: VaultBackend?) throws -> ConflictResolution {
        do {
            let decoded = try VaultBlobCodec.decode(serverRecord, vaultKey: vaultKey)
            backend?.applyRemoteUpdate(id: decoded.id, payloadJSON: decoded.plaintextJSON,
                                       updatedAt: decoded.updatedAt)
            backend?.syncDidApplyRemoteChanges()
        } catch {
            Self.logger.error("could not decode conflicting server record \(serverRecord.recordID.recordName, privacy: .public)")
        }
        guard let id = UUID(uuidString: serverRecord.recordID.recordName),
              let local = try backend?.localPayload(for: id),
              VaultBlobCodec.localEditWinsConflict(localUpdatedAt: local.updatedAt,
                                                   serverRecord: serverRecord) else {
            return .keepServerCopy
        }
        return .pushLocalEdit
    }

    // MARK: - Apply pulls

    private func applyFetched(_ changes: CKSyncEngine.Event.FetchedRecordZoneChanges) {
        var changed = false
        for modification in changes.modifications {
            let record = modification.record
            guard let decoded = try? VaultBlobCodec.decode(record, vaultKey: vaultKey) else {
                Self.logger.error("could not decode pulled record \(record.recordID.recordName, privacy: .public)")
                continue
            }
            backend?.applyRemoteUpsert(id: decoded.id, payloadJSON: decoded.plaintextJSON, updatedAt: decoded.updatedAt)
            changed = true
        }
        for deletion in changes.deletions {
            if let id = UUID(uuidString: deletion.recordID.recordName) {
                backend?.applyRemoteDelete(id: id)
                changed = true
            }
        }
        if changed { backend?.syncDidApplyRemoteChanges() }
    }
}
