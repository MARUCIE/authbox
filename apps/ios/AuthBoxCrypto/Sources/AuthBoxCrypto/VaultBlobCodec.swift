import Foundation
import CloudKit

/// The CloudKit wire layer for iCloud sync: a vault item ↔ a `CKRecord` that
/// carries **only ciphertext**.
///
/// `ICLOUD_SYNC_ARCHITECTURE.md` §1-2: iCloud is Apple-readable, so the record
/// must never hold a plaintext field. This codec encrypts the item's payload
/// with the vault key (`VaultCrypto`) before it ever becomes a `CKRecord`, and
/// decrypts on the way back. It is pure and container-free — `CKRecord`
/// instantiates offline — so the zero-knowledge-on-the-wire property is
/// unit-provable ahead of the entitlement, like `VaultSyncReconciler` and the
/// `VaultStore` codec.
///
/// The app layer supplies the item's payload as a JSON string (the same
/// `VaultItemPayload` JSON the on-device codec already uses) and the `id` /
/// `updatedAt`; this type stays free of the SwiftData model so it lives in the
/// crypto package.
public enum VaultBlobCodec {
    public static let recordType = "VaultItemBlob"

    public enum Field {
        public static let ciphertext = "ciphertext"
        public static let nonce = "nonce"
        public static let tag = "tag"
        public static let updatedAt = "updatedAt"
    }

    public enum CodecError: Error, Equatable {
        case missingField(String)
        case malformedBase64(String)
        case malformedRecordName(String)
    }

    /// A decoded blob: the item's plaintext payload JSON plus its sync metadata.
    public struct DecodedBlob: Equatable {
        public let id: UUID
        public let plaintextJSON: String
        public let updatedAt: Date?
    }

    /// Encrypt `plaintextJSON` and pack it into a `CKRecord` whose `recordName`
    /// is the item id (so the record is stable across edits — an update
    /// overwrites the same record).
    ///
    /// `baseRecord` is the server's copy from a `.serverRecordChanged` conflict:
    /// re-pushing must build on it so its change tag is carried, because a fresh
    /// `CKRecord` has no change tag and would conflict on every retry.
    public static func makeRecord(
        id: UUID,
        plaintextJSON: String,
        vaultKey: Data,
        updatedAt: Date,
        zoneID: CKRecordZone.ID,
        baseRecord: CKRecord? = nil
    ) throws -> CKRecord {
        let payload = try VaultCrypto.encryptVaultItem(vaultKey: vaultKey, plaintext: plaintextJSON)
        let recordID = CKRecord.ID(recordName: id.uuidString, zoneID: zoneID)
        let record = baseRecord ?? CKRecord(recordType: recordType, recordID: recordID)
        record[Field.ciphertext] = payload.ciphertext.base64EncodedString() as CKRecordValue
        record[Field.nonce] = payload.nonce.base64EncodedString() as CKRecordValue
        record[Field.tag] = payload.tag.base64EncodedString() as CKRecordValue
        record[Field.updatedAt] = updatedAt as CKRecordValue
        return record
    }

    /// Decrypt a fetched record back to its plaintext payload, restoring the id
    /// from the `recordName` (the on-device codec alone can't — it would mint a
    /// fresh UUID and orphan the record on the next push). Throws
    /// `CodecError.malformedRecordName` when the `recordName` is not a UUID.
    public static func decode(_ record: CKRecord, vaultKey: Data) throws -> DecodedBlob {
        let ciphertext = try base64Field(record, Field.ciphertext)
        let nonce = try base64Field(record, Field.nonce)
        let tag = try base64Field(record, Field.tag)

        let payload = EncryptedPayload(ciphertext: ciphertext, nonce: nonce, tag: tag)
        let json = try VaultCrypto.decryptVaultItem(vaultKey: vaultKey, payload: payload)

        // A non-UUID record name is rejected: minting a fresh UUID here would
        // decode one malformed record to a NEW id on every fetch and insert an
        // endless stream of duplicate items.
        guard let id = UUID(uuidString: record.recordID.recordName) else {
            throw CodecError.malformedRecordName(record.recordID.recordName)
        }
        return DecodedBlob(id: id, plaintextJSON: json, updatedAt: record[Field.updatedAt] as? Date)
    }

    /// After CloudKit rejects a push with `.serverRecordChanged` (and the backend
    /// has applied `serverRecord` through its last-write-wins upsert), whether the
    /// local edit made at `localUpdatedAt` still wins and must be pushed again on
    /// top of `serverRecord`. The decision is `VaultSyncReconciler`'s last-write-wins
    /// rule, not a copy of it: the local edit wins only when it is strictly newer, or
    /// when the server record carries no `updatedAt`; an exact tie keeps the server
    /// copy the backend just adopted. A non-UUID `recordName` never wins (the codec
    /// rejects such records).
    public static func localEditWinsConflict(localUpdatedAt: Date, serverRecord: CKRecord) -> Bool {
        guard let id = UUID(uuidString: serverRecord.recordID.recordName) else { return false }
        let serverState = (serverRecord[Field.updatedAt] as? Date).map { SyncState.live(updatedAt: $0) }
        let decisions = VaultSyncReconciler.reconcile(
            local: [id: .live(updatedAt: localUpdatedAt)],
            remote: serverState.map { [id: $0] } ?? [:]
        )
        return decisions.first?.action == .push
    }

    private static func base64Field(_ record: CKRecord, _ key: String) throws -> Data {
        guard let string = record[key] as? String else { throw CodecError.missingField(key) }
        guard let data = Data(base64Encoded: string) else { throw CodecError.malformedBase64(key) }
        return data
    }
}
