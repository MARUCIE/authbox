import { describe, it, expect } from "vitest";
import {
  totpCode,
  totpSecondsRemaining,
  formatCode,
  parseOtpauth,
  toOtpauthURI,
  base32Decode,
  base32Encode,
  type OTPAlgorithm,
} from "../totp.js";

const enc = (s: string) => new TextEncoder().encode(s);

// RFC 6238 Appendix B seeds (raw ASCII bytes, repeated to the hash block size).
const SEEDS: Record<OTPAlgorithm, Uint8Array> = {
  SHA1: enc("12345678901234567890"),
  SHA256: enc("12345678901234567890123456789012"),
  SHA512: enc("1234567890123456789012345678901234567890123456789012345678901234"),
};

describe("TOTP — RFC 6238 Appendix B vectors (cross-platform parity with TOTP.swift)", () => {
  // [unixTime, SHA1, SHA256, SHA512] — all 8-digit, per the RFC test table.
  const vectors: [number, string, string, string][] = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ];

  for (const [t, sha1, sha256, sha512] of vectors) {
    it(`t=${t} matches all three algorithms`, () => {
      const date = new Date(t * 1000);
      expect(totpCode({ secret: SEEDS.SHA1, digits: 8, algorithm: "SHA1" }, date)).toBe(sha1);
      expect(totpCode({ secret: SEEDS.SHA256, digits: 8, algorithm: "SHA256" }, date)).toBe(sha256);
      expect(totpCode({ secret: SEEDS.SHA512, digits: 8, algorithm: "SHA512" }, date)).toBe(sha512);
    });
  }
});

describe("TOTP — Google/Microsoft Authenticator default profile", () => {
  it("produces the canonical 6-digit code at t=59", () => {
    // Same secret + default profile (SHA1, 6 digits, 30s) the iOS test uses.
    const code = totpCode({ secret: SEEDS.SHA1 }, new Date(59 * 1000));
    expect(code).toBe("287082");
  });

  it("formats the code into two groups", () => {
    expect(formatCode("287082")).toBe("287 082");
    expect(formatCode("12345678")).toBe("1234 5678");
  });

  it("reports seconds remaining within the period", () => {
    const remaining = totpSecondsRemaining({ secret: SEEDS.SHA1 }, new Date(59 * 1000));
    expect(remaining).toBeGreaterThanOrEqual(1);
    expect(remaining).toBeLessThanOrEqual(30);
  });
});

describe("base32 (RFC 4648)", () => {
  it("decodes the 'foobar' vector", () => {
    expect(base32Decode("MZXW6YTBOI")).toEqual(enc("foobar"));
  });

  it("round-trips encode/decode", () => {
    const bytes = SEEDS.SHA1;
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
  });

  it("rejects invalid characters", () => {
    expect(base32Decode("!!!!")).toBeNull();
  });
});

describe("parseOtpauth", () => {
  it("parses an otpauth:// URI and extracts issuer/account", () => {
    const p = parseOtpauth(
      "otpauth://totp/GitHub:alice@acme.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=GitHub",
    );
    expect(p).not.toBeNull();
    expect(p!.issuer).toBe("GitHub");
    expect(p!.account).toBe("alice@acme.com");
  });

  it("parses a bare base32 secret", () => {
    const p = parseOtpauth("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(p).not.toBeNull();
    expect(p!.secret.length).toBeGreaterThan(0);
  });

  it("round-trips through toOtpauthURI preserving the code", () => {
    const original = parseOtpauth(
      "otpauth://totp/Example:alice@google.com?secret=" +
        base32Encode(SEEDS.SHA1) +
        "&issuer=Example",
    )!;
    const reparsed = parseOtpauth(toOtpauthURI(original))!;
    expect(reparsed.issuer).toBe("Example");
    expect(reparsed.account).toBe("alice@google.com");
    expect(totpCode(reparsed, new Date(59 * 1000))).toBe("287082");
  });

  it("returns null for a non-otpauth, non-base32 string", () => {
    expect(parseOtpauth("https://example.com")).toBeNull();
  });

  it("rejects digits/period values that break the code math", () => {
    const base = "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP";
    // No leading integer: parseInt gives NaN, which used to mint a literal
    // "NaN" code (digits) or throw in BigInt (period).
    expect(parseOtpauth(`${base}&digits=abc`)).toBeNull();
    expect(parseOtpauth(`${base}&period=abc`)).toBeNull();
    // digits outside 1...10: a 31-bit truncated value has at most 10 digits.
    expect(parseOtpauth(`${base}&digits=0`)).toBeNull();
    expect(parseOtpauth(`${base}&digits=-6`)).toBeNull();
    expect(parseOtpauth(`${base}&digits=11`)).toBeNull();
    // period < 1 divides by zero or counts backwards; above 2^53 - 1 the two
    // engines no longer hold the same integer.
    expect(parseOtpauth(`${base}&period=0`)).toBeNull();
    expect(parseOtpauth(`${base}&period=-30`)).toBeNull();
    expect(parseOtpauth(`${base}&period=9007199254740992`)).toBeNull();
    expect(parseOtpauth(`${base}&period=99999999999999999999`)).toBeNull();
  });

  it("keeps uncommon but working digits/period values (stored items re-parse every render)", () => {
    const base = "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP";
    const at = new Date(1111111109 * 1000);
    // Expected codes are what parseOtpauth produced before input validation
    // existed, cross-checked against an independent node:crypto HOTP.
    const cases: [string, string][] = [
      ["period=600", "337080"],
      ["period=3600", "173554"],
      ["digits=9", "733071271"],
      ["digits=10", "1733071271"],
      ["digits=5", "71271"],
      ["digits=1", "1"],
    ];
    for (const [q, code] of cases) {
      const p = parseOtpauth(`${base}&${q}`);
      expect(p, q).not.toBeNull();
      expect(totpCode(p!, at), q).toBe(code);
    }
    expect(parseOtpauth(`${base}&period=9007199254740991`)).not.toBeNull();
  });

  it("reads the leading integer of a digits/period value, as it always has", () => {
    // Saved URIs such as period=30s showed a code before; they must keep it.
    const base = "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP";
    expect(parseOtpauth(`${base}&digits=8abc`)!.digits).toBe(8);
    expect(parseOtpauth(`${base}&digits=6.5`)!.digits).toBe(6);
    expect(parseOtpauth(`${base}&digits=%2B8`)!.digits).toBe(8);
    expect(parseOtpauth(`${base}&period=30s`)!.period).toBe(30);
  });

  it("treats an empty digits/period value as absent (default)", () => {
    const p = parseOtpauth("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=&period=")!;
    expect(p).not.toBeNull();
    expect(p.digits).toBe(6);
    expect(p.period).toBe(30);
  });

  it("parsed URIs reproduce the RFC 6238 vectors (valid input unchanged)", () => {
    const secret = base32Encode(SEEDS.SHA1);
    const p = parseOtpauth(
      `otpauth://totp/Example:alice?secret=${secret}&digits=8&period=30&algorithm=SHA1`,
    )!;
    expect(p.digits).toBe(8);
    expect(p.period).toBe(30);
    expect(totpCode(p, new Date(59 * 1000))).toBe("94287082");
    expect(totpCode(p, new Date(1111111109 * 1000))).toBe("07081804");
  });

  it("survives malformed %-encoding in the label instead of throwing", () => {
    const p = parseOtpauth("otpauth://totp/%E0%A4%A?secret=JBSWY3DPEHPK3PXP");
    expect(p).not.toBeNull();
    expect(p!.secret).toEqual(base32Decode("JBSWY3DPEHPK3PXP"));
    expect(p!.account).toBe("%E0%A4%A");
  });
});

describe("base32Decode canonical-form checks", () => {
  it("rejects embedded padding", () => {
    expect(base32Decode("JB=SW")).toBeNull();
    expect(base32Decode("MZXW6YTB=OI")).toBeNull();
  });

  it("rejects input that is only padding", () => {
    expect(base32Decode("====")).toBeNull();
  });

  it("ignores non-zero leftover bits, as other authenticators do", () => {
    // Provider-random secrets whose length is not a multiple of 8 often end in
    // a character with low bits set. Servers decode them by dropping those
    // bits, and such secrets already sit in vaults and are re-parsed on every
    // render, so they must keep decoding to the same bytes.
    expect(base32Decode("MZXW7")).toEqual(enc("foo"));
    expect(base32Decode("MZXW7")).toEqual(base32Decode("MZXW6"));
    expect(base32Decode("JBSWY3DPEHPK3PXPABCD")).toEqual(
      base32Decode("JBSWY3DPEHPK3PXPABCA"),
    );
    expect(base32Decode("JBSWY3DPEHPK3PXPJBSWY3DPEH")).not.toBeNull();
  });

  it("a stored non-canonical 20-char secret still produces a code", () => {
    const stored = parseOtpauth(
      "otpauth://totp/Acme:alice?secret=JBSWY3DPEHPK3PXPABCD&issuer=Acme",
    );
    expect(stored).not.toBeNull();
    const canonical = parseOtpauth(
      "otpauth://totp/Acme:alice?secret=JBSWY3DPEHPK3PXPABCA&issuer=Acme",
    )!;
    const at = new Date(1111111109 * 1000);
    expect(totpCode(stored!, at)).toMatch(/^[0-9]{6}$/);
    expect(totpCode(stored!, at)).toBe(totpCode(canonical, at));
  });

  it("still accepts trailing padding, spaces, dashes, and lowercase", () => {
    expect(base32Decode("MZXW 6YTB-OI======")).toEqual(enc("foobar"));
    expect(base32Decode("mzxw6ytboi")).toEqual(enc("foobar"));
  });
});
