//
//  SecretPasteboardTests.swift
//  Secret clipboard writes are marked concealed + transient and are cleared
//  after the expiry only when nothing else was copied in the meantime. Uses a
//  private named pasteboard and a captured scheduler: never touches the user's
//  real clipboard and never sleeps.
//

import XCTest
#if canImport(AppKit)
import AppKit
@testable import AuthBoxMac

final class SecretPasteboardTests: XCTestCase {
    private var pasteboard: NSPasteboard!
    private var scheduled: [(TimeInterval, () -> Void)] = []

    override func setUp() {
        super.setUp()
        pasteboard = NSPasteboard(name: NSPasteboard.Name("authbox-test-\(UUID().uuidString)"))
        scheduled = []
    }

    override func tearDown() {
        pasteboard.releaseGlobally()
        pasteboard = nil
        super.tearDown()
    }

    private func copy(_ secret: String) {
        SecretPasteboard.copy(secret, expiry: 45, to: pasteboard) { delay, work in
            self.scheduled.append((delay, work))
        }
    }

    func test_secret_is_marked_concealed_and_transient() {
        copy("hunter2")
        XCTAssertEqual(pasteboard.string(forType: .string), "hunter2")
        let types = pasteboard.types ?? []
        XCTAssertTrue(types.contains(SecretPasteboard.concealedType))
        XCTAssertTrue(types.contains(SecretPasteboard.transientType))
        XCTAssertEqual(scheduled.count, 1)
        XCTAssertEqual(scheduled.first?.0, 45)
    }

    func test_scheduled_clear_empties_an_untouched_pasteboard() {
        copy("hunter2")
        scheduled[0].1()
        XCTAssertNil(pasteboard.string(forType: .string))
    }

    func test_scheduled_clear_leaves_a_later_copy_alone() {
        copy("hunter2")
        pasteboard.clearContents()
        pasteboard.setString("something the user copied later", forType: .string)
        scheduled[0].1()
        XCTAssertEqual(pasteboard.string(forType: .string), "something the user copied later")
    }
}
#endif
