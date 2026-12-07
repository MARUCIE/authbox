import XCTest
@testable import AuthBoxCrypto

/// Hostile-input regressions for `TOTP` and the migration `ProtobufReader`.
/// Mirrors packages/crypto/src/__tests__/totp.test.ts so web and iOS keep one
/// rule for the same stored `otpauth://` string. Hostile cases used to trap or
/// recurse without bound; uncommon but working values must keep their codes.
final class TOTPHardeningTests: XCTestCase {

    private let base = "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP"
    private let seedSHA1 = Data("12345678901234567890".utf8)

    // MARK: - parse: query values

    func testDuplicateQueryKeysDoNotTrapAndKeepTheFirstValue() {
        let t = TOTP.parse("\(base)&secret=AAAA&digits=8&digits=6")
        XCTAssertNotNil(t)
        XCTAssertEqual(t?.secret, TOTP.base32Decode("JBSWY3DPEHPK3PXP"))
        XCTAssertEqual(t?.digits, 8)
    }

    func testDigitsAndPeriodThatBreakTheCodeMathAreRejected() {
        let hostile = [
            "digits=abc", "digits=0", "digits=-6", "digits=11",
            "period=abc", "period=0", "period=-30",
            "period=9007199254740992", "period=99999999999999999999",
        ]
        for q in hostile {
            XCTAssertNil(TOTP.parse("\(base)&\(q)"), q)
        }
    }

    func testUncommonButWorkingDigitsAndPeriodKeepTheirCodes() {
        // Same cases and codes as totp.test.ts; the codes are what the engines
        // produced before input validation existed (digits=10 used to trap
        // here in UInt32(pow(10, 10)), so iOS now matches web).
        let at = Date(timeIntervalSince1970: 1111111109)
        let cases: [(String, String)] = [
            ("period=600", "337080"),
            ("period=3600", "173554"),
            ("digits=9", "733071271"),
            ("digits=10", "1733071271"),
            ("digits=5", "71271"),
            ("digits=1", "1"),
        ]
        for (q, code) in cases {
            let t = TOTP.parse("\(base)&\(q)")
            XCTAssertNotNil(t, q)
            XCTAssertEqual(t?.code(at: at), code, q)
        }
        XCTAssertNotNil(TOTP.parse("\(base)&period=9007199254740991"))
    }

    func testLeadingIntegerIsReadLikeTheTSEngine() {
        // Number.parseInt semantics, so a saved period=30s keeps its code and
        // web and iOS read one stored URI the same way.
        XCTAssertEqual(TOTP.parse("\(base)&digits=8abc")?.digits, 8)
        XCTAssertEqual(TOTP.parse("\(base)&digits=6.5")?.digits, 6)
        XCTAssertEqual(TOTP.parse("\(base)&digits=%2B8")?.digits, 8)
        XCTAssertEqual(TOTP.parse("\(base)&period=30s")?.period, 30)
    }

    func testBoundaryAndEmptyValuesStillParse() {
        XCTAssertNotNil(TOTP.parse("\(base)&digits=1&period=1"))
        XCTAssertNotNil(TOTP.parse("\(base)&digits=10&period=300"))
        XCTAssertNotNil(TOTP.parse("\(base)&digits=8&period=60"))
        // An empty value means "absent": the default applies, as in TS.
        let t = TOTP.parse("\(base)&digits=&period=")
        XCTAssertEqual(t?.digits, 6)
        XCTAssertEqual(t?.period, 30)
    }

    func testParsedURIStillReproducesRFC6238Vectors() {
        let secret = TOTP.base32Encode(seedSHA1)
        let t = TOTP.parse(
            "otpauth://totp/Example:alice?secret=\(secret)&digits=8&period=30&algorithm=SHA1")
        XCTAssertEqual(t?.digits, 8)
        XCTAssertEqual(t?.code(at: Date(timeIntervalSince1970: 59)), "94287082")
        XCTAssertEqual(t?.code(at: Date(timeIntervalSince1970: 1111111109)), "07081804")
    }

    // MARK: - init clamps

    func testInitClampsOutOfRangeDigitsAndPeriodInsteadOfTrapping() {
        let high = TOTP(secret: seedSHA1, digits: 12, period: 0)
        XCTAssertEqual(high.digits, 10)
        XCTAssertEqual(high.period, 1)
        XCTAssertEqual(high.code(at: Date(timeIntervalSince1970: 59)).count, 10)
        XCTAssertEqual(high.secondsRemaining(at: Date(timeIntervalSince1970: 59)), 1)

        let low = TOTP(secret: seedSHA1, digits: 0, period: -30)
        XCTAssertEqual(low.digits, 1)
        XCTAssertEqual(low.period, 1)
        XCTAssertEqual(low.code(at: Date(timeIntervalSince1970: 59)).count, 1)

        let longPeriod = TOTP(secret: seedSHA1, period: 100_000)
        XCTAssertEqual(longPeriod.period, 100_000)
        let hugePeriod = TOTP(secret: seedSHA1, period: Int.max)
        XCTAssertEqual(hugePeriod.period, 9_007_199_254_740_991)
    }

    func testEightDigitCodesAreUnchangedByThe64BitModulo() {
        // RFC 6238 Appendix B (SHA1, 8 digits): hotp now pads by hand instead of
        // String(format:), and the codes must not move.
        let t = TOTP(secret: seedSHA1, digits: 8)
        XCTAssertEqual(t.code(at: Date(timeIntervalSince1970: 59)), "94287082")
        XCTAssertEqual(t.code(at: Date(timeIntervalSince1970: 1111111109)), "07081804")
        XCTAssertEqual(t.code(at: Date(timeIntervalSince1970: 20000000000)), "65353130")
    }

    // MARK: - base32Decode canonical form

    func testBase32RejectsEmbeddedPaddingAndPaddingOnly() {
        XCTAssertNil(TOTP.base32Decode("JB=SW"))
        XCTAssertNil(TOTP.base32Decode("MZXW6YTB=OI"))
        XCTAssertNil(TOTP.base32Decode("===="))
    }

    func testBase32IgnoresNonZeroLeftoverBitsAsOtherAuthenticatorsDo() {
        // Provider-random secrets whose length is not a multiple of 8 often end
        // in a character with low bits set; stored items are re-parsed on every
        // render, so they must keep decoding to the same bytes.
        XCTAssertEqual(TOTP.base32Decode("MZXW7"), Data("foo".utf8))
        XCTAssertEqual(TOTP.base32Decode("MZXW6"), Data("foo".utf8))
        XCTAssertEqual(TOTP.base32Decode("JBSWY3DPEHPK3PXPABCD"),
                       TOTP.base32Decode("JBSWY3DPEHPK3PXPABCA"))
        XCTAssertNotNil(TOTP.base32Decode("JBSWY3DPEHPK3PXPJBSWY3DPEH"))
    }

    func testStoredNonCanonical20CharSecretStillProducesACode() {
        let stored = TOTP.parse(
            "otpauth://totp/Acme:alice?secret=JBSWY3DPEHPK3PXPABCD&issuer=Acme")
        let canonical = TOTP.parse(
            "otpauth://totp/Acme:alice?secret=JBSWY3DPEHPK3PXPABCA&issuer=Acme")
        XCTAssertNotNil(stored)
        let at = Date(timeIntervalSince1970: 1111111109)
        XCTAssertEqual(stored?.code(at: at).count, 6)
        XCTAssertEqual(stored?.code(at: at), canonical?.code(at: at))
    }

    func testBase32StillAcceptsTrailingPaddingSpacesDashesAndLowercase() {
        XCTAssertEqual(TOTP.base32Decode("MZXW 6YTB-OI======"), Data("foobar".utf8))
        XCTAssertEqual(TOTP.base32Decode("mzxw6ytboi"), Data("foobar".utf8))
    }

    // MARK: - ProtobufReader

    private func varint(_ value: UInt64) -> [UInt8] {
        var v = value
        var out = [UInt8]()
        repeat {
            var byte = UInt8(v & 0x7f)
            v >>= 7
            if v != 0 { byte |= 0x80 }
            out.append(byte)
        } while v != 0
        return out
    }

    func testLengthVarintAboveIntMaxDoesNotTrap() {
        // Field 1, wire type 2, length 2^64 - 1 (does not fit in Int).
        let payload = Data([0x0A] + varint(UInt64.max) + [0x00, 0x01])
        XCTAssertEqual(OTPImport.decodeMigrationPayload(payload), [])
    }

    func testLengthNearIntMaxDoesNotOverflowTheBoundCheck() {
        // Fits in Int, so it reaches read(_:); `index + n` would overflow there.
        let payload = Data([0x0A] + varint(UInt64(Int.max)) + [0x00, 0x01])
        XCTAssertEqual(OTPImport.decodeMigrationPayload(payload), [])
        var reader = ProtobufReader(payload)
        XCTAssertNil(reader.nextField())
    }

    func testManySkippedFixedFieldsDoNotGrowTheStack() {
        // 100k fixed32 fields (tag 0x0D) then one fixed64 field (tag 0x09),
        // then a real account: the reader must skip them all in a loop and
        // still reach the account.
        var bytes = [UInt8]()
        bytes.reserveCapacity(100_000 * 5 + 64)
        for _ in 0..<100_000 { bytes += [0x0D, 0x00, 0x00, 0x00, 0x00] }
        bytes += [0x09] + [UInt8](repeating: 0, count: 8)
        let secret = [UInt8](seedSHA1)
        var otpParams: [UInt8] = [0x0A]           // field 1 (secret), wire type 2
        otpParams += varint(UInt64(secret.count))
        otpParams += secret
        otpParams += [0x30, 0x02]                 // field 6 (type) = 2, TOTP
        bytes += [0x0A]                           // MigrationPayload field 1
        bytes += varint(UInt64(otpParams.count))
        bytes += otpParams

        let totps = OTPImport.decodeMigrationPayload(Data(bytes))
        XCTAssertEqual(totps.count, 1)
        XCTAssertEqual(totps.first?.code(at: Date(timeIntervalSince1970: 59)), "287082")
    }
}
