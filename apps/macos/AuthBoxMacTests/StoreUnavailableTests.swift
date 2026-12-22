//
//  StoreUnavailableTests.swift
//  When the persistent vault store cannot be opened, every WRITE path fails
//  loudly instead of writing into a throwaway in-memory container that reports
//  success and vanishes at quit: the vault list refuses to add, the provider hub
//  refuses to import, and Quick Connect throws before importing or issuing a token.
//

import XCTest
@testable import AuthBoxMac
import AuthBoxCrypto

@MainActor
final class StoreUnavailableTests: XCTestCase {
    private struct StoreOpenFailed: Error {}
    private let failingStore: () throws -> VaultStore = { throw StoreOpenFailed() }

    func test_vault_list_refuses_to_add_when_store_is_unavailable() {
        let vm = VaultViewModel(makeStore: failingStore)
        XCTAssertTrue(vm.storeUnavailable)
        XCTAssertNotNil(vm.error)

        vm.add(title: "Mail", username: "me", url: "", secret: VaultSecret(secret: "pw"),
               vaultKey: VaultCrypto.generateVaultKey())
        XCTAssertTrue(vm.items.isEmpty, "nothing is written into the throwaway store")
        XCTAssertEqual(vm.error, "Vault storage is unavailable. The item was not saved.")
    }

    func test_vault_list_adds_when_store_opens() {
        let vm = VaultViewModel(makeStore: { try VaultStore(inMemory: true) })
        XCTAssertFalse(vm.storeUnavailable)
        vm.add(title: "Mail", username: "me", url: "", secret: VaultSecret(secret: "pw"),
               vaultKey: VaultCrypto.generateVaultKey())
        XCTAssertEqual(vm.items.count, 1)
    }

    func test_provider_hub_refuses_to_import_when_store_is_unavailable() {
        let vm = ProviderHubViewModel(makeStore: failingStore)
        XCTAssertTrue(vm.storeUnavailable)
        XCTAssertNotNil(vm.error)

        vm.parse("OPENAI_API_KEY=sk-openai-xxxx")
        XCTAssertNotNil(vm.preview)
        vm.runImport(vaultKey: VaultCrypto.generateVaultKey())
        XCTAssertTrue(vm.items.isEmpty, "nothing is imported into the throwaway store")
        XCTAssertEqual(vm.error, "Vault storage is unavailable. Nothing was imported.")
    }

    func test_quick_connect_throws_without_granting_when_store_is_unavailable() {
        let center = AuthorizationCenter(engine: PolicyEngine(), audit: AuditLog(), capabilityStore: nil)
        XCTAssertThrowsError(try center.quickConnect(
            content: "OPENAI_API_KEY=sk-openai-xxxx", agentName: "Agent",
            vaultKey: VaultCrypto.generateVaultKey(), makeStore: failingStore)) { error in
            XCTAssertTrue(error is StoreOpenFailed)
        }
        XCTAssertTrue(center.capabilities.isEmpty, "no agent is registered and no token issued")
        XCTAssertFalse(center.brokerRunning)
    }
}
