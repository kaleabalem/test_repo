import { describe, expect, it } from "vitest";

import { clientSafe, formatMoney, formatUsd, hasEmDash, maskAccount, noEmDash, plural, redactSensitive, toCents } from "./format";

describe("masking (guardrail 5)", () => {
  it("shows an account as its last four digits", () => {
    expect(maskAccount("2055")).toBe("...2055");
  });

  it("masks social security and employer numbers", () => {
    expect(redactSensitive("SSN 123-45-6789 on file")).toBe("SSN ...6789 on file");
    expect(redactSensitive("EIN 12-3456789")).toBe("EIN ...6789");
  });

  it("masks long account, routing and card numbers", () => {
    expect(redactSensitive("ACH to acct 000123456789")).toBe("ACH to acct ...6789");
    expect(redactSensitive("card 4111 1111 1111 1111")).toBe("card ...1111");
    expect(redactSensitive("card 4111-1111-1111-1111")).toBe("card ...1111");
    expect(redactSensitive("routing 021000021")).toBe("routing ...0021");
  });

  it("masks digit runs that are glued to letters", () => {
    expect(redactSensitive("WIRE REF0012345678 OUT")).toBe("WIRE REF...5678 OUT");
    expect(redactSensitive("TRACE#A123456789")).toBe("TRACE#A...6789");
    // Whatever the surrounding text, no run of eight or more digits survives.
    for (const text of ["ID123456789X", "PMT*0098765432101", "x1234567890123456y"]) {
      expect(redactSensitive(text)).not.toMatch(/\d{8,}/);
    }
  });

  it("masks IBANs and numbers that arrive partly masked", () => {
    expect(redactSensitive("IBAN GB29 NWBK 6016 1331 9268 19")).toBe("IBAN ...6819");
    expect(redactSensitive("Card XXXXXXXX1476")).toBe("Card ...1476");
    expect(redactSensitive("Acct ******2055")).toBe("Acct ...2055");
  });

  it("leaves amounts, dates, check numbers and short references alone", () => {
    const text = "Check 1045 on 11/13/2026 for $1,420.00, invoice 20417";
    expect(redactSensitive(text)).toBe(text);
  });

  it("handles empty input", () => {
    expect(redactSensitive(null)).toBe("");
    expect(redactSensitive(undefined)).toBe("");
  });
});

describe("no em dashes (guardrail 6)", () => {
  it("replaces em and en dashes in generated text", () => {
    const out = noEmDash("Rent \u2014 November. Pages 3\u20135.");
    expect(hasEmDash(out)).toBe(false);
    expect(out).not.toContain("\u2014");
    expect(out).not.toContain("\u2013");
  });

  it("clientSafe both redacts and removes dashes", () => {
    const out = clientSafe("Wire 000123456789 \u2014 confirm");
    expect(out).toContain("...6789");
    expect(hasEmDash(out)).toBe(false);
  });
});

describe("money", () => {
  it("shows negatives in parentheses", () => {
    expect(formatMoney(-123456)).toBe("(1,234.56)");
    expect(formatMoney(123456)).toBe("1,234.56");
    expect(formatUsd(-25000)).toBe("($250.00)");
    expect(formatUsd(0)).toBe("$0.00");
  });

  it("parses typed amounts into integer cents", () => {
    expect(toCents("1,234.56")).toBe(123456);
    expect(toCents("(1,234.56)")).toBe(-123456);
    expect(toCents("$25,000")).toBe(2500000);
    expect(toCents("-0.10")).toBe(-10);
    expect(toCents("abc")).toBeNull();
  });

  it("plural includes the number", () => {
    expect(plural(1, "item")).toBe("1 item");
    expect(plural(3, "item")).toBe("3 items");
  });
});
