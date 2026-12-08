import Foundation
import CryptoKit

/// RFC 6238 Time-based One-Time Password generator.
///
/// Produces the same rotating codes as Google Authenticator and Microsoft
/// Authenticator (default: HMAC-SHA1, 6 digits, 30-second period). The secret is
/// raw key bytes; use `base32Decode` / `parse(_:)` to ingest the base32 secrets
/// and `otpauth://` URIs those apps emit from their QR codes.
public struct TOTP: Equatable {

    public enum Algorithm: String, Equatable {
        case sha1   = "SHA1"
        case sha256 = "SHA256"
        case sha512 = "SHA512"
    }

    /// Raw HMAC key bytes (NOT base32). Use `base32Decode` to convert.
    public let secret: Data
    public let digits: Int
    public let period: Int
    public let algorithm: Algorithm
    public let issuer: String?
    public let account: String?

    public init(
        secret: Data,
        digits: Int = 6,
        period: Int = 30,
        algorithm: Algorithm = .sha1,
        issuer: String? = nil,
        account: String? = nil
    ) {
        self.secret = secret
        // Defensive clamps to the range `parse` accepts: a stored item with
        // hostile digits/period (e.g. saved before parse-side validation
        // existed) must never trap in code(at:) (10^digits overflow, division by
        // a zero period) every render.
        self.digits = min(max(digits, TOTP.digitsRange.lowerBound), TOTP.digitsRange.upperBound)
        self.period = min(max(period, TOTP.periodRange.lowerBound), TOTP.periodRange.upperBound)
        self.algorithm = algorithm
        self.issuer = issuer
        self.account = account
    }

    /// Accepted `digits`: RFC 4226 truncation yields a 31-bit value, which has
    /// at most 10 decimal digits. Same bounds as the TS engine.
    static let digitsRange = 1...10
    /// Accepted `period` (seconds): below 1 the counter divides by zero; the cap
    /// is 2^53 - 1, the largest integer the TS engine holds exactly.
    static let periodRange = 1...9_007_199_254_740_991

    // MARK: - Code generation

    /// The current TOTP code, zero-padded to `digits`.
    public func code(at date: Date = Date()) -> String {
        let counter = UInt64(floor(date.timeIntervalSince1970 / Double(period)))
        return hotp(counter: counter)
    }

    /// Seconds until the current code rolls over (1...period).
    public func secondsRemaining(at date: Date = Date()) -> Int {
        let elapsed = Int(date.timeIntervalSince1970) % period
        return period - elapsed
    }

    /// RFC 4226 HOTP for a given counter — the per-step primitive TOTP wraps.
    public func hotp(counter: UInt64) -> String {
        var bigEndian = counter.bigEndian
        let counterData = withUnsafeBytes(of: &bigEndian) { Data($0) }
        let key = SymmetricKey(data: secret)

        let mac: Data
        switch algorithm {
        case .sha1:
            mac = Data(HMAC<Insecure.SHA1>.authenticationCode(for: counterData, using: key))
        case .sha256:
            mac = Data(HMAC<SHA256>.authenticationCode(for: counterData, using: key))
        case .sha512:
            mac = Data(HMAC<SHA512>.authenticationCode(for: counterData, using: key))
        }

        // Dynamic truncation (RFC 4226 §5.3).
        let offset = Int(mac[mac.count - 1] & 0x0f)
        let binary =
            (UInt32(mac[offset] & 0x7f) << 24) |
            (UInt32(mac[offset + 1]) << 16) |
            (UInt32(mac[offset + 2]) << 8) |
            (UInt32(mac[offset + 3]))

        // UInt64: 10^10 does not fit in UInt32. Zero-pad to `digits`.
        let modulo = UInt64(pow(10, Double(digits)))
        let number = String(UInt64(binary) % modulo)
        return String(repeating: "0", count: max(0, digits - number.count)) + number
    }

    /// The code split into two groups for display, e.g. "123 456".
    public func formattedCode(at date: Date = Date()) -> String {
        let c = code(at: date)
        guard c.count == 6 || c.count == 8 else { return c }
        let mid = c.index(c.startIndex, offsetBy: c.count / 2)
        return "\(c[c.startIndex..<mid]) \(c[mid...])"
    }

    // MARK: - Parsing

    /// Parse an `otpauth://totp/...` URI (as encoded in an authenticator QR
    /// code) OR a bare base32 secret. Returns nil if no valid secret is found.
    public static func parse(_ raw: String) -> TOTP? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)

        // Bare base32 secret (no scheme).
        if !trimmed.lowercased().hasPrefix("otpauth://") {
            guard let secret = base32Decode(trimmed), !secret.isEmpty else { return nil }
            return TOTP(secret: secret)
        }

        guard let comps = URLComponents(string: trimmed),
              comps.host?.lowercased() == "totp" else { return nil }
        // uniquingKeysWith: a crafted URI with duplicate query keys must not
        // trap (Dictionary(uniqueKeysWithValues:) crashes on duplicates).
        let query = Dictionary(
            (comps.queryItems ?? []).map { ($0.name.lowercased(), $0.value ?? "") },
            uniquingKeysWith: { first, _ in first })

        guard let secretB32 = query["secret"],
              let secret = base32Decode(secretB32), !secret.isEmpty else { return nil }

        // Hostile QR input: digits outside 1...10 breaks hotp's 10^digits and a
        // period <= 0 divides by zero. Only values that break the code math are
        // rejected; the leading-integer read ("30s" -> 30) and every in-range
        // value keep working, because stored items re-parse on every render.
        // Same rule as the TS engine (parseOtpauth), so one stored URI behaves
        // the same on web and iOS.
        guard let digits = queryInt(query["digits"], default: 6),
              let period = queryInt(query["period"], default: 30),
              digitsRange.contains(digits), periodRange.contains(period) else { return nil }
        let algo = query["algorithm"].flatMap { Algorithm(rawValue: $0.uppercased()) } ?? .sha1

        // Label = "/Issuer:account"; issuer query param overrides the label prefix.
        var issuer = query["issuer"].flatMap { $0.isEmpty ? nil : $0 }
        var account: String?
        let label = comps.path.hasPrefix("/") ? String(comps.path.dropFirst()) : comps.path
        let decodedLabel = label.removingPercentEncoding ?? label
        if !decodedLabel.isEmpty {
            if let colon = decodedLabel.firstIndex(of: ":") {
                if issuer == nil { issuer = String(decodedLabel[..<colon]) }
                account = String(decodedLabel[decodedLabel.index(after: colon)...])
                    .trimmingCharacters(in: .whitespaces)
            } else {
                account = decodedLabel
            }
        }

        return TOTP(secret: secret, digits: digits, period: period,
                    algorithm: algo, issuer: issuer, account: account)
    }

    /// An otpauth integer query value, read as JavaScript's
    /// `Number.parseInt(raw, 10)` reads it so web and iOS agree: absent or empty
    /// takes `fallback`; otherwise leading whitespace, an optional sign, then the
    /// leading ASCII digits ("30s" -> 30, "6.5" -> 6). Nil when there is no
    /// leading digit or the value overflows Int (out of range either way).
    private static func queryInt(_ raw: String?, default fallback: Int) -> Int? {
        guard let raw, !raw.isEmpty else { return fallback }
        let bytes = Array(raw.drop(while: { $0.isWhitespace }).utf8)
        var index = 0
        var negative = false
        if index < bytes.count, bytes[index] == UInt8(ascii: "+") || bytes[index] == UInt8(ascii: "-") {
            negative = bytes[index] == UInt8(ascii: "-")
            index += 1
        }
        var value = 0
        var sawDigit = false
        while index < bytes.count,
              bytes[index] >= UInt8(ascii: "0"), bytes[index] <= UInt8(ascii: "9") {
            let (shifted, overflowA) = value.multipliedReportingOverflow(by: 10)
            let (next, overflowB) = shifted.addingReportingOverflow(Int(bytes[index] - UInt8(ascii: "0")))
            if overflowA || overflowB { return nil }
            value = next
            sawDigit = true
            index += 1
        }
        guard sawDigit else { return nil }
        return negative ? -value : value
    }

    /// Render this account back into a canonical `otpauth://totp/...` URI. Lets a
    /// scanned/migrated account (which may have no original URI string) be stored
    /// in `VaultItem.otpauth` and re-parsed for display — a clean round-trip.
    public func otpauthURI() -> String {
        let secretB32 = TOTP.base32Encode(secret)

        var label = ""
        if let issuer, !issuer.isEmpty, let account, !account.isEmpty {
            label = "\(issuer):\(account)"
        } else if let account, !account.isEmpty {
            label = account
        } else if let issuer, !issuer.isEmpty {
            label = issuer
        }

        var items = [URLQueryItem(name: "secret", value: secretB32)]
        if let issuer, !issuer.isEmpty { items.append(URLQueryItem(name: "issuer", value: issuer)) }
        items.append(URLQueryItem(name: "digits", value: String(digits)))
        items.append(URLQueryItem(name: "period", value: String(period)))
        items.append(URLQueryItem(name: "algorithm", value: algorithm.rawValue))

        var comps = URLComponents()
        comps.scheme = "otpauth"
        comps.host = "totp"
        comps.path = "/" + label
        comps.queryItems = items
        return comps.string ?? "otpauth://totp/?secret=\(secretB32)"
    }

    // MARK: - Base32 (RFC 4648, no padding required)

    private static let base32Alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")

    /// Encode raw bytes as an RFC 4648 base32 string (uppercase, no padding —
    /// `base32Decode` tolerates the missing `=`). Inverse of `base32Decode`.
    public static func base32Encode(_ data: Data) -> String {
        guard !data.isEmpty else { return "" }
        var output = ""
        var bits = 0
        var value = 0
        for byte in data {
            value = (value << 8) | Int(byte)
            bits += 8
            while bits >= 5 {
                bits -= 5
                output.append(base32Alphabet[(value >> bits) & 0x1f])
            }
        }
        if bits > 0 {
            output.append(base32Alphabet[(value << (5 - bits)) & 0x1f])
        }
        return output
    }

    /// Decode an RFC 4648 base32 string (case-insensitive; spaces, dashes and
    /// trailing `=` padding tolerated) into raw bytes. Returns nil on an
    /// invalid character or an embedded `=`. Leftover bits in the final
    /// character are dropped, as other authenticators do: provider-random
    /// secrets legitimately end in such a character, and stored items are
    /// re-parsed on every render. Matches the TS engine.
    public static func base32Decode(_ string: String) -> Data? {
        // Only trailing padding is legal; an embedded "=" is a corrupt secret.
        var cleaned = string
            .uppercased()
            .replacingOccurrences(of: " ", with: "")
            .replacingOccurrences(of: "-", with: "")
        while cleaned.hasSuffix("=") { cleaned.removeLast() }
        guard !cleaned.isEmpty else { return nil }

        var lookup = [Character: UInt8]()
        for (i, c) in base32Alphabet.enumerated() { lookup[c] = UInt8(i) }

        var bits = 0
        var value = 0
        var output = [UInt8]()
        for char in cleaned {
            guard let v = lookup[char] else { return nil }
            value = (value << 5) | Int(v)
            bits += 5
            if bits >= 8 {
                bits -= 8
                output.append(UInt8((value >> bits) & 0xff))
            }
        }
        return Data(output)
    }
}
