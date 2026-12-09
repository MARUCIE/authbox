//
//  SecretPasteboard.swift
//  Clipboard writes for secrets (vault passwords, generated passwords, agent
//  bearer tokens).
//
//  A plain `.string` write leaves the secret readable by every app, recorded by
//  clipboard-history tools, and synced to the user's other devices through
//  Universal Clipboard, indefinitely. This helper:
//    - marks the entry concealed (org.nspasteboard.ConcealedType, the password
//      managers' convention honored by well-behaved clipboard-history tools),
//    - marks it transient (org.nspasteboard.TransientType: do not record or
//      sync),
//    - clears it after `expiry` seconds, but only if nothing else was copied in
//      the meantime (guarded by the pasteboard's changeCount).
//

import Foundation
#if canImport(AppKit)
import AppKit
#endif

enum SecretPasteboard {
    static let defaultExpiry: TimeInterval = 45

    #if canImport(AppKit)
    static let concealedType = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
    static let transientType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")

    /// `pasteboard` and `schedule` are seams for tests (a private named
    /// pasteboard, a captured clear); the app always uses the defaults.
    static func copy(_ secret: String,
                     expiry: TimeInterval = defaultExpiry,
                     to pasteboard: NSPasteboard = .general,
                     schedule: (TimeInterval, @escaping () -> Void) -> Void = { delay, work in
                         DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
                     }) {
        pasteboard.clearContents()
        pasteboard.setString("", forType: concealedType)
        pasteboard.setString("", forType: transientType)
        pasteboard.setString(secret, forType: .string)

        let stamped = pasteboard.changeCount
        schedule(expiry) {
            // Only clear our own entry: a later copy bumps changeCount.
            if pasteboard.changeCount == stamped {
                pasteboard.clearContents()
            }
        }
    }
    #else
    static func copy(_ secret: String, expiry: TimeInterval = defaultExpiry) {}
    #endif
}
