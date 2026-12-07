//
//  KeychainAuditHeadAnchorTests.swift
//  The real Keychain head anchor must replace an existing anchor in place
//  (SecItemUpdate). The replaced save deleted the item and then added a new
//  one: a crash between the two calls leaves no anchor at all, and the next
//  launch re-adopts whatever chain is on disk by trust-on-first-use, which is
//  the truncation the anchor exists to catch.
//
//  Read-back alone cannot tell the two apart (both end with the new head), so
//  test_save_updates_the_existing_item_in_place tags the stored item with a
//  label: an in-place update keeps the item and its label, delete-then-add
//  creates a fresh item without it.
//
//  Uses a UUID-suffixed account so the developer's real anchor
//  ("com.authbox.mac.audit-head-anchor") is never read or overwritten.
//

import XCTest
import Security
@testable import AuthBoxMac

final class KeychainAuditHeadAnchorTests: XCTestCase {

    private static let service = "com.authbox.mac.audit"
    private var account: String!
    private var anchor: KeychainAuditHeadAnchor!

    override func setUp() {
        super.setUp()
        account = "com.authbox.mac.audit-head-anchor.test-\(UUID().uuidString)"
        anchor = KeychainAuditHeadAnchor(service: Self.service, account: account)
    }

    override func tearDown() {
        anchor.clear()
        anchor = nil
        account = nil
        super.tearDown()
    }

    private func itemQuery() -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: Self.service,
         kSecAttrAccount as String: account as String]
    }

    func test_save_replaces_an_existing_anchor() {
        let a = AuditHead(count: 1, headHash: String(repeating: "a", count: 64))
        let b = AuditHead(count: 2, headHash: String(repeating: "b", count: 64))

        XCTAssertNil(anchor.load(), "a fresh account starts with no anchor")
        anchor.save(a)
        XCTAssertEqual(anchor.load(), a, "first save adds the anchor")
        anchor.save(b)
        XCTAssertEqual(anchor.load(), b, "second save stores the new head")
    }

    func test_save_after_clear_adds_again() {
        let a = AuditHead(count: 1, headHash: String(repeating: "a", count: 64))
        let c = AuditHead(count: 3, headHash: String(repeating: "c", count: 64))

        anchor.save(a)
        anchor.clear()
        XCTAssertNil(anchor.load())
        anchor.save(c)
        XCTAssertEqual(anchor.load(), c)
    }

    func test_save_updates_the_existing_item_in_place() {
        let a = AuditHead(count: 1, headHash: String(repeating: "a", count: 64))
        let b = AuditHead(count: 2, headHash: String(repeating: "b", count: 64))
        let marker = "in-place-marker"

        anchor.save(a)
        let tag: [String: Any] = [kSecAttrLabel as String: marker]
        XCTAssertEqual(SecItemUpdate(itemQuery() as CFDictionary, tag as CFDictionary),
                       errSecSuccess, "tagging the stored anchor item")

        anchor.save(b)

        var q = itemQuery()
        q[kSecReturnAttributes as String] = true
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        XCTAssertEqual(SecItemCopyMatching(q as CFDictionary, &item), errSecSuccess)
        let attrs = item as? [String: Any]
        XCTAssertEqual(attrs?[kSecAttrLabel as String] as? String, marker,
                       "save must update the existing item, not delete it and add a new one")
        let data = attrs?[kSecValueData as String] as? Data
        XCTAssertEqual(data.flatMap { try? JSONDecoder().decode(AuditHead.self, from: $0) }, b,
                       "the updated item holds the new head")
    }
}
