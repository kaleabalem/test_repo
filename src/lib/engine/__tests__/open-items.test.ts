import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";

import { withDefaults } from "@/lib/db/defaults";
import type { Account, Client, Entity, HoldItem, OpenQuestion } from "@/lib/db/types";
import { QUESTION_CATEGORIES } from "@/lib/db/types";
import { buildWorkbook, readWorkbook, type ParsedSheet, type SheetSpec } from "@/lib/excel";
import { hasEmDash } from "@/lib/format";

import {
  answerCitation,
  buildExportSheets,
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  draftEmail,
  exportableQuestions,
  exportFileName,
  groupQuestions,
  isAnswerCitation,
  matchAnswers,
  parseAnswers,
  scrub,
  summarize,
  unansweredDays,
} from "../open-items";

// ---------------------------------------------------------------- fixtures

const client: Client = withDefaults("clients", {
  id: "c1",
  name: "Marlowe Vance",
  code: "MV",
  primary_contact_name: "Marlowe Vance",
  primary_contact_email: "marlowe@example.com",
});

const music: Entity = withDefaults("entities", { id: "e-music", client_id: "c1", name: "Vance Music LLC", short_name: "MV Music" });
const touring: Entity = withDefaults("entities", { id: "e-tour", client_id: "c1", name: "Vance Touring LLC", short_name: "MV Touring" });
const foundation: Entity = withDefaults("entities", {
  id: "e-fdn",
  client_id: "c1",
  name: "Vance Family Foundation",
  short_name: "Foundation",
  is_excluded: true,
});

const checking: Account = withDefaults("accounts", { id: "a-chk", entity_id: "e-music", name: "Operating Checking", account_mask: "4471" });
const card: Account = withDefaults("accounts", { id: "a-card", entity_id: "e-music", name: "Business Card", account_mask: "2055" });

const lookups = {
  entities: new Map([music, touring, foundation].map((e) => [e.id, e])),
  accounts: new Map([checking, card].map((a) => [a.id, a])),
};

const hold = (id: string, date: string, dollars: number, description: string, extra: Partial<HoldItem> = {}): HoldItem =>
  withDefaults("hold_items", {
    id,
    entity_id: "e-music",
    account_id: "a-card",
    period: date.slice(0, 7),
    txn_date: date,
    amount_cents: Math.round(dollars * 100),
    bank_description: description,
    status: "client_question",
    ...extra,
  });

const INTERNAL_TEXT = "Possible related party. Do not ask the client until the agreement is checked.";
const INTERNAL_NOTE_TEXT = "Confirm whether this is the owner's personal estimate paid from the LLC.";

const holds: HoldItem[] = [
  hold("h-coffee-1", "2026-11-03", -14.25, "SQ *LOW TIDE COFFEE ROASTERS"),
  hold("h-coffee-2", "2026-11-09", -18.4, "SQ *LOW TIDE COFFEE ROASTERS"),
  // A full card number glued to a reference, and an em dash in the bank text.
  hold("h-coffee-3", "2026-11-17", -11.75, "SQ *LOW TIDE COFFEE \u2014 CARD 4111111111111111 REF0012345678"),
  hold("h-wire", "2026-11-25", -32_500, "WIRE OUT MERIDIAN STAGECRAFT LTD ACCT 000123456789", { account_id: "a-chk" }),
  hold("h-other-entity", "2026-11-12", -99, "TOURING LINE THAT DOES NOT BELONG HERE", { entity_id: "e-tour" }),
  hold("h-internal", "2026-11-20", -4_500, "IRS USATAXPYMT", { account_id: "a-chk", status: "internal_question" }),
];
const holdsById = new Map(holds.map((h) => [h.id, h]));

const question = (no: number, row: Partial<OpenQuestion>): OpenQuestion =>
  withDefaults("open_questions", {
    id: `q${no}`,
    client_id: "c1",
    entity_id: "e-music",
    audience: "client",
    question_no: no,
    question_text: `Question ${no}?`,
    created_by: "Test CPA",
    ...row,
  });

const SENT = "2026-11-12T21:30:00.000Z";

const questions: OpenQuestion[] = [
  question(1, {
    category: "card_bank_charges",
    question_text: "Three charges at Low Tide Coffee Roasters on the Business Card total $44.40. Are these business meals?",
    internal_context: INTERNAL_TEXT,
    hold_item_ids: ["h-coffee-2", "h-coffee-1", "h-coffee-3", "h-other-entity"],
    amount_cents: -4440,
    period: "2026-11",
    status: "open",
    first_sent_at: SENT,
    last_sent_at: SENT,
    times_sent: 1,
  }),
  question(2, {
    category: "card_bank_charges",
    question_text: "What was the $32,500.00 wire to Meridian Stagecraft Ltd for \u2013 and can you send the invoice?",
    internal_context: "Over the stop threshold. Possibly paid from the wrong entity.",
    hold_item_ids: ["h-wire"],
    amount_cents: -3_250_000,
    period: "2026-11",
    status: "draft",
  }),
  question(3, {
    category: "bank_deposits",
    question_text: "What was the $5,000.00 deposit on Oct 14, 2026 for?",
    amount_cents: 500_000,
    period: "2026-10",
    status: "answered",
    first_sent_at: "2026-10-20T16:00:00.000Z",
    last_sent_at: "2026-10-20T16:00:00.000Z",
    times_sent: 1,
    client_answer: "Refund of the festival deposit.",
    answered_at: "2026-10-24T10:00:00.000Z",
    answer_source: "manual",
  }),
  question(4, {
    entity_id: "e-tour",
    category: "documents_needed",
    question_text: "Please send the signed settlement for the Nashville show.",
    amount_cents: 3_100_000,
    period: "2026-11",
    status: "draft",
  }),
  question(5, {
    audience: "internal",
    category: "tax_withholding",
    question_text: INTERNAL_NOTE_TEXT,
    internal_context: "If it is a personal 1040-ES payment it is a distribution.",
    hold_item_ids: ["h-internal"],
    amount_cents: -450_000,
    period: "2026-11",
    status: "open",
  }),
  question(6, {
    entity_id: "e-tour",
    category: "settlements",
    question_text: "The Minneapolis settlement is $500.00 short. Do you know why?",
    amount_cents: -50_000,
    period: "2026-11",
    status: "superseded",
    superseded_by: "q7",
    first_sent_at: SENT,
    last_sent_at: SENT,
    times_sent: 1,
  }),
  question(7, {
    entity_id: "e-tour",
    category: "settlements",
    question_text: "Can your agent ask the promoter for the missing $500.00 or a revised settlement?",
    amount_cents: -50_000,
    period: "2026-11",
    status: "open",
    first_sent_at: "2026-11-18T17:00:00.000Z",
    last_sent_at: "2026-11-18T17:00:00.000Z",
    times_sent: 1,
  }),
  question(8, {
    entity_id: "e-fdn",
    category: "bank_deposits",
    question_text: "Foundation deposit question.",
    period: "2026-11",
    status: "draft",
  }),
];

const sheets = (): SheetSpec[] =>
  buildExportSheets({ client, questions, holdsById, lookups, asOf: "2026-11-21", timezone: "America/New_York" });

function allText(specs: SheetSpec[]): string[] {
  const out: string[] = [];
  for (const s of specs) {
    out.push(s.name, ...(s.title ?? []), ...(s.footnotes ?? []));
    for (const c of s.columns) out.push(c.header);
    for (const r of s.rows) for (const v of Object.values(r.values)) if (typeof v === "string") out.push(v);
  }
  return out;
}

/** A returned workbook as `readWorkbook` would hand it over. */
function returned(rows: string[][], name = "Open Items"): ParsedSheet[] {
  return [{ name, rows }];
}

const HEADER = ["#", "Category", "Entity", "Date", "Description", "Amount", "Question", "First Asked", "Status", "Client Response"];

// ---------------------------------------------------------------- labels

describe("categories", () => {
  it("uses the labels and order of the spec, with Other last", () => {
    expect(CATEGORY_ORDER.map((c) => CATEGORY_LABEL[c])).toEqual([
      "Bank Deposits",
      "Card & Bank Charges",
      "Settlements",
      "Personal/Owner Payments",
      "Transfers & Intercompany",
      "Tax & Withholding",
      "Documents Still Needed",
      "Other",
    ]);
    expect([...CATEGORY_ORDER].sort()).toEqual([...QUESTION_CATEGORIES].sort());
  });
});

// ---------------------------------------------------------------- grouping

describe("groupQuestions", () => {
  const clientQuestions = questions.filter((q) => q.audience === "client");
  const groups = groupQuestions(clientQuestions, holdsById, lookups);

  it("groups by category in the house order, then by the stable question number", () => {
    expect(groups.map((g) => g.label)).toEqual(["Bank Deposits", "Card & Bank Charges", "Settlements", "Documents Still Needed"]);
    expect(groups.map((g) => g.questions.map((q) => q.no))).toEqual([[3, 8], [1, 2], [6, 7], [4]]);
  });

  it("rolls repetitive charges into a sub-table with a total under one numbered question", () => {
    const coffee = groups[1].questions[0];
    expect(coffee.rolled_up).toBe(true);
    expect(coffee.charges.map((c) => c.date)).toEqual(["2026-11-03", "2026-11-09", "2026-11-17"]);
    expect(coffee.charges.map((c) => c.amount_cents)).toEqual([-1425, -1840, -1175]);
    expect(coffee.amount_cents).toBe(-4440);
    expect(coffee.description).toBe("3 charges on Business Card ...2055, listed below");
    expect(coffee.date).toBeNull();
    expect(coffee.entity).toBe("MV Music");
  });

  it("never shows a line from another entity under a question", () => {
    const coffee = groups[1].questions[0];
    expect(coffee.charges.some((c) => c.hold_id === "h-other-entity")).toBe(false);
    expect(coffee.missing_holds).toBe(1);
  });

  it("puts a single held line on the question row, with the account masked to its last four digits", () => {
    const wire = groups[1].questions[1];
    expect(wire.rolled_up).toBe(false);
    expect(wire.date).toBe("2026-11-25");
    expect(wire.amount_cents).toBe(-3_250_000);
    expect(wire.description).toBe("WIRE OUT MERIDIAN STAGECRAFT LTD ACCT ...6789\nOperating Checking ...4471");
  });

  it("falls back to the amount stored on the question when no line is linked", () => {
    const deposit = groups[0].questions[0];
    expect(deposit.charges).toEqual([]);
    expect(deposit.amount_cents).toBe(500_000);
    expect(deposit.description).toBe("");
  });

  it("flags questions of an excluded entity", () => {
    expect(groups[0].questions[1].entity_excluded).toBe(true);
  });
});

// ---------------------------------------------------------------- export sheets

describe("buildExportSheets", () => {
  it("writes one Open Items sheet with the title lines and the columns of the spec", () => {
    const [sheet, ...rest] = sheets();
    expect(rest).toEqual([]);
    expect(sheet.name).toBe("Open Items");
    expect(sheet.title).toEqual([
      "Marlowe Vance",
      "Open items as of Nov 21, 2026",
      "Please type your answers in the Client Response column and send this file back to us.",
    ]);
    expect(sheet.columns.map((c) => c.header)).toEqual(HEADER);
    expect(sheet.columns.find((c) => c.header === "Amount")?.type).toBe("money");
    expect(sheet.columns.find((c) => c.header === "Client Response")?.input).toBe(true);
  });

  it("includes only client questions in draft or open status, and nothing from an excluded entity", () => {
    const numbered = sheets()[0].rows.filter((r) => r.kind === "data").map((r) => r.values.no);
    expect(numbered).toEqual([1, 2, 7, 4]);
    expect(exportableQuestions(questions, lookups.entities).map((q) => q.question_no)).toEqual([1, 2, 4, 7]);
  });

  it("writes a section row per category, sub rows for rolled-up charges and a total", () => {
    const rows = sheets()[0].rows;
    expect(rows.filter((r) => r.kind === "section").map((r) => r.values.category)).toEqual([
      "Card & Bank Charges",
      "Settlements",
      "Documents Still Needed",
    ]);
    const subs = rows.filter((r) => r.kind === "sub");
    expect(subs.map((r) => r.values.no)).toEqual(["1.1", "1.2", "1.3"]);
    expect(subs.map((r) => r.values.amount)).toEqual([-1425, -1840, -1175]);
    expect(subs.map((r) => r.values.date)).toEqual(["2026-11-03", "2026-11-09", "2026-11-17"]);
    const total = rows.find((r) => r.kind === "total");
    expect(total?.values).toMatchObject({ description: "Total, item 1", amount: -4440 });
    // The rolled-up question row leaves the amount to the total, so the column is not double counted.
    expect(rows.find((r) => r.values.no === 1)?.values.amount).toBeNull();
    expect(rows.find((r) => r.values.no === 2)?.values.amount).toBe(-3_250_000);
  });

  it("shows the already-asked memory: first asked date and New or Open", () => {
    const rows = sheets()[0].rows;
    expect(rows.find((r) => r.values.no === 1)?.values).toMatchObject({ first_asked: "2026-11-12", status: "Open" });
    expect(rows.find((r) => r.values.no === 2)?.values).toMatchObject({ first_asked: null, status: "New" });
  });

  it("leaves the Client Response column empty", () => {
    for (const row of sheets()[0].rows) expect(row.values.response ?? "").toBe("");
  });

  it("contains no em dash, no en dash, no run of eight or more digits and no internal text", () => {
    const text = allText(sheets());
    expect(text.length).toBeGreaterThan(20);
    for (const t of text) {
      expect(t).not.toMatch(/\u2014/);
      expect(t).not.toMatch(/\u2013/);
      expect(hasEmDash(t)).toBe(false);
      expect(t).not.toMatch(/\d{8,}/);
    }
    const joined = text.join("\n");
    for (const q of questions) if (q.internal_context) expect(joined).not.toContain(q.internal_context);
    expect(joined).not.toContain(INTERNAL_TEXT);
    expect(joined).not.toContain(INTERNAL_NOTE_TEXT);
    expect(joined).not.toContain("IRS USATAXPYMT");
    expect(joined).not.toContain("Foundation");
    // The masked forms are what the client sees.
    expect(joined).toContain("...1111");
    expect(joined).toContain("...5678");
    expect(joined).toContain("...6789");
  });

  it("names the file after the client code and the date", () => {
    expect(exportFileName(client, "2026-11-21")).toBe("MV_Open-Items_2026-11-21.xlsx");
    expect(exportFileName({ code: "", name: "Larkspur Design Co." }, "2026-11-21")).toBe("Larkspur-Design-Co_Open-Items_2026-11-21.xlsx");
  });
});

// ---------------------------------------------------------------- the workbook file

describe("exported workbook", () => {
  it("opens cleanly and reads back with readWorkbook", async () => {
    const bytes = await buildWorkbook(sheets(), { title: "Marlowe Vance open items" });
    const parsed = await readWorkbook(bytes);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe("Open Items");
    expect(parsed[0].rows[0][0]).toBe("Marlowe Vance");
    expect(parsed[0].rows[1][0]).toBe("Open items as of Nov 21, 2026");
    // Three title lines, a blank row, then the header.
    expect(parsed[0].rows[4]).toEqual(HEADER);
    const numbers = parsed[0].rows.slice(5).map((r) => r[0]).filter(Boolean);
    expect(numbers).toEqual(["1", "1.1", "1.2", "1.3", "2", "7", "4"]);

    // Nothing unsafe survives into the file either.
    for (const row of parsed[0].rows) {
      for (const cell of row) {
        expect(cell).not.toMatch(/[\u2013\u2014\u2015]/);
        expect(cell).not.toMatch(/\d{8,}/);
        expect(cell).not.toContain(INTERNAL_TEXT);
      }
    }

    // A fresh export has no answers in it.
    const back = parseAnswers(parsed);
    expect(back.found).toBe(true);
    expect(back.title).toBe("Marlowe Vance");
    expect(back.answers).toEqual([]);
    expect(back.warnings).toEqual([]);
  });

  it("uses Arial in every cell and shows negative money in parentheses", async () => {
    const bytes = await buildWorkbook(sheets(), { title: "Marlowe Vance open items" });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const ws = wb.getWorksheet("Open Items")!;
    expect(ws).toBeTruthy();

    let cells = 0;
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        cells += 1;
        expect(cell.font?.name).toBe("Arial");
      });
    });
    expect(cells).toBeGreaterThan(40);

    // Header row is frozen.
    expect(ws.views[0]).toMatchObject({ state: "frozen", ySplit: 5 });

    // Amount is column 6. Every money cell carries the accounting format.
    const money: { value: number; numFmt: string }[] = [];
    ws.eachRow((row, rowNo) => {
      if (rowNo <= 5) return;
      const cell = row.getCell(6);
      if (typeof cell.value === "number") money.push({ value: cell.value, numFmt: cell.numFmt });
    });
    expect(money.map((m) => m.value)).toEqual([-14.25, -18.4, -11.75, -44.4, -32500, -500, 31000]);
    for (const m of money) {
      expect(m.numFmt).toBe("#,##0.00_);(#,##0.00)");
      // The negative section of the format is wrapped in parentheses and has no minus sign.
      const negative = m.numFmt.split(";")[1];
      expect(negative).toMatch(/^\(.*\)$/);
      expect(negative).not.toContain("-");
    }
  });

  it("round trips a response typed by the client", async () => {
    const bytes = await buildWorkbook(sheets(), { title: "Marlowe Vance open items" });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const ws = wb.getWorksheet("Open Items")!;
    ws.eachRow((row) => {
      if (String(row.getCell(1).value) === "2") row.getCell(10).value = "Tour production deposit. Invoice attached.";
    });
    const out = new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
    const back = parseAnswers(await readWorkbook(out));
    expect(back.answers.map((a) => [a.question_no, a.answer])).toEqual([[2, "Tour production deposit. Invoice attached."]]);
    const { matches } = matchAnswers(back.answers, questions);
    expect(matches[0]).toMatchObject({ outcome: "new", question_id: "q2", note: null });
  });
});

// ---------------------------------------------------------------- parsing

describe("parseAnswers", () => {
  const row = (no: string, response: string, extra: Partial<Record<string, string>> = {}) => [
    no,
    extra.category ?? "",
    extra.entity ?? "",
    extra.date ?? "",
    extra.description ?? "",
    extra.amount ?? "",
    extra.question ?? "",
    "",
    "",
    response,
  ];

  it("returns the non-empty responses by question number", () => {
    const out = parseAnswers(
      returned([
        ["Marlowe Vance"],
        ["Open items as of Nov 21, 2026"],
        [],
        HEADER,
        row("", "", { category: "Card & Bank Charges" }),
        row("1", "  Yes, all business.  ", { category: "Card & Bank Charges", question: "Are these business meals?" }),
        row("2", "", { category: "Card & Bank Charges" }),
        row("", "", { category: "Settlements" }),
        row("7", "Agent is asking.\r\nWill confirm Friday.", { category: "Settlements" }),
      ]),
    );
    expect(out.found).toBe(true);
    expect(out.sheet).toBe("Open Items");
    expect(out.title).toBe("Marlowe Vance");
    expect(out.warnings).toEqual([]);
    expect(out.answers).toEqual([
      { question_no: 1, answer: "Yes, all business.", question_text: "Are these business meals?", rows: [6] },
      { question_no: 7, answer: "Agent is asking.\nWill confirm Friday.", question_text: null, rows: [9] },
    ]);
  });

  it("finds the header by its text when columns were moved or a sheet was added", () => {
    const out = parseAnswers([
      { name: "Notes", rows: [["call Marlowe on Friday"]] },
      {
        name: "Sheet1",
        rows: [
          ["Marlowe Vance"],
          [],
          [" client response ", "Question", " # "],
          ["Tour deposit", "What was the wire for?", "2.0"],
          ["Personal", "", "#3"],
        ],
      },
    ]);
    expect(out.sheet).toBe("Sheet1");
    expect(out.answers.map((a) => [a.question_no, a.answer])).toEqual([
      [2, "Tour deposit"],
      [3, "Personal"],
    ]);
  });

  it("warns when a number appears twice and keeps both responses", () => {
    const out = parseAnswers(returned([HEADER, row("4", "Sent by email."), row("4", "Attached here too."), row("5", "Same"), row("5", "Same")]));
    expect(out.answers).toEqual([
      { question_no: 4, answer: "Sent by email.\nAttached here too.", question_text: null, rows: [2, 3] },
      { question_no: 5, answer: "Same", question_text: null, rows: [4, 5] },
    ]);
    expect(out.warnings).toEqual([
      "Item 4 appears on 2 rows (2, 3). The responses differ, so both were kept, one per line.",
      "Item 5 appears on 2 rows (4, 5).",
    ]);
  });

  it("attaches a response typed on a sub row to its parent question", () => {
    const out = parseAnswers(
      returned([
        HEADER,
        row("1", "Mostly business.", { category: "Card & Bank Charges" }),
        row("1.1", "", { date: "11/3/2026", description: "SQ *LOW TIDE COFFEE ROASTERS" }),
        row("1.2", "This one was personal.", { date: "11/9/2026", description: "SQ *LOW TIDE COFFEE ROASTERS" }),
        row("", "See above.", { description: "Total, item 1" }),
      ]),
    );
    expect(out.answers).toEqual([
      {
        question_no: 1,
        answer: "Mostly business.\n11/9/2026 SQ *LOW TIDE COFFEE ROASTERS: This one was personal.\nSee above.",
        question_text: null,
        rows: [2, 4, 5],
      },
    ]);
    expect(out.warnings).toEqual([
      "Item 1: a response on row 4 was typed next to an individual line. It is attached to item 1.",
      "Item 1: a response on row 5 was typed next to a row without a number. It is attached to item 1.",
    ]);
  });

  it("keeps a sub row with its parent even after the client sorted the sheet", () => {
    const out = parseAnswers(returned([HEADER, row("2", ""), row("1.2", "Personal.", { description: "LOW TIDE" }), row("1", "")]));
    expect(out.answers.map((a) => [a.question_no, a.answer])).toEqual([[1, "LOW TIDE: Personal."]]);
  });

  it("skips a response that is not next to any item and says so", () => {
    const out = parseAnswers(
      returned([HEADER, row("", "Thanks!", { category: "Settlements" }), row("7", "Asked the agent."), [], row("", "Call me if unclear.")]),
    );
    expect(out.answers.map((a) => a.question_no)).toEqual([7]);
    expect(out.warnings).toEqual([
      'Row 2 has a response but no item number next to it, so it was skipped: "Thanks!"',
      'Row 5 has a response but no item number next to it, so it was skipped: "Call me if unclear."',
    ]);
  });

  it("reports a workbook that is not an open items export", () => {
    const out = parseAnswers(returned([["Date", "Amount"], ["11/3/2026", "14.25"]], "Statement"));
    expect(out.found).toBe(false);
    expect(out.answers).toEqual([]);
    expect(out.warnings[0]).toContain('"Client Response"');
  });
});

// ---------------------------------------------------------------- matching

describe("matchAnswers", () => {
  const parsed = [
    { question_no: 2, answer: "Tour production deposit.", question_text: null, rows: [7] },
    { question_no: 3, answer: "It was a refund from Tidewater Fest.", question_text: null, rows: [8] },
    { question_no: 3, answer: "  refund of the FESTIVAL deposit. ", question_text: null, rows: [9] },
    { question_no: 6, answer: "No idea.", question_text: null, rows: [10] },
    { question_no: 5, answer: "Personal estimate.", question_text: null, rows: [11] },
    { question_no: 42, answer: "Who knows.", question_text: null, rows: [12] },
  ];
  const { matches, counts } = matchAnswers(parsed, questions);

  it("applies an answer to an unanswered question", () => {
    expect(matches[0]).toMatchObject({ outcome: "new", question_id: "q2", status: "draft", previous_answer: null, hold_count: 1 });
  });

  it("shows old and new when the question already has a different answer", () => {
    expect(matches[1]).toMatchObject({
      outcome: "conflict",
      question_id: "q3",
      previous_answer: "Refund of the festival deposit.",
      answer: "It was a refund from Tidewater Fest.",
    });
    expect(matches[1].note).toContain("already has an answer");
  });

  it("marks an identical answer as unchanged", () => {
    expect(matches[2]).toMatchObject({ outcome: "unchanged", question_id: "q3" });
  });

  it("does not apply an answer to a superseded question and names its replacement", () => {
    expect(matches[3]).toMatchObject({ outcome: "inactive", question_id: "q6", status: "superseded" });
    expect(matches[3].note).toContain("replaced by item 7");
  });

  it("never maps a client answer onto an internal CPA note", () => {
    expect(matches[4]).toMatchObject({ outcome: "unknown", question_id: null, question_text: null });
  });

  it("reports unknown numbers", () => {
    expect(matches[5]).toMatchObject({ outcome: "unknown", question_id: null });
    expect(matches[5].note).toBe("No client item has the number 42. This response is not applied.");
    expect(counts).toEqual({ new: 1, conflict: 1, unchanged: 1, unknown: 2, inactive: 1 });
  });

  it("flags a file whose wording does not match the question, and masks identifiers in the answer", () => {
    const out = matchAnswers(
      [{ question_no: 2, answer: "Paid from account 000123456789 \u2014 invoice attached", question_text: "A different question entirely?", rows: [3] }],
      questions,
    );
    expect(out.matches[0].outcome).toBe("new");
    expect(out.matches[0].note).toContain("wording in the file differs");
    expect(out.matches[0].answer).toBe("Paid from account ...6789, invoice attached");
  });

  it("accepts the exported wording even though the stored text has an en dash", () => {
    const out = matchAnswers(
      [{ question_no: 2, answer: "Deposit.", question_text: scrub(questions[1].question_text), rows: [3] }],
      questions,
    );
    expect(out.matches[0].note).toBeNull();
  });
});

// ---------------------------------------------------------------- email draft

describe("draftEmail", () => {
  const draft = draftEmail(client, exportableQuestions(questions, lookups.entities), "ZEMA Finance");

  it("drafts a short, friendly email for the workbook", () => {
    expect(draft.subject).toBe("Marlowe Vance: open items for November 2026");
    expect(draft.body).toBe(
      [
        "Hi Marlowe,",
        "",
        "Attached are 4 open items we need your help with to finish November 2026.",
        "2 are new. 2 were sent before and are still open, so nothing is being asked twice.",
        "",
        "Please type your answers in the Client Response column and send the file back. If it is easier, reply to this email and refer to each item by its number.",
        "",
        "Item 4 asks for a document. You can attach it to your reply.",
        "",
        "Thank you,",
        "ZEMA Finance",
      ].join("\n"),
    );
  });

  it("has no em dash, no account number and no internal text", () => {
    for (const t of [draft.subject, draft.body]) {
      expect(hasEmDash(t)).toBe(false);
      // The only digits are the item counts and the year: no account identifier, masked or not.
      expect(t).not.toMatch(/\d{5,}/);
      expect(t).not.toMatch(/\.\.\.\d{4}/);
      expect(t).not.toContain(INTERNAL_TEXT);
      expect(t).not.toContain(INTERNAL_NOTE_TEXT);
    }
  });

  it("never counts internal notes, answered or superseded items", () => {
    const all = draftEmail(client, questions, "ZEMA Finance");
    // Without the entity lookup the excluded-entity draft is still a client draft: 5 items, never the internal note.
    expect(all.body).toContain("Attached are 5 open items");
  });

  it("handles a single carried-over item and a client without a contact name", () => {
    const one = draftEmail({ name: "Larkspur Design Co.", primary_contact_name: null }, [questions[6]], "");
    expect(one.subject).toBe("Larkspur Design Co.: open items for November 2026");
    expect(one.body.startsWith("Hello,\n\nAttached is 1 open item we need your help with to finish November 2026.\nIt was sent before and is still open.")).toBe(true);
    expect(one.body.endsWith("Thank you,\nZema Finance LLC")).toBe(true);
  });
});

// ---------------------------------------------------------------- memory and citations

describe("already-asked memory", () => {
  it("counts by status and ages the open items", () => {
    const clientQuestions = questions.filter((q) => q.audience === "client");
    expect(summarize(clientQuestions, "2026-11-21", 7, "America/New_York")).toEqual({
      total: 7,
      draft: 3,
      open: 2,
      answered: 1,
      superseded: 1,
      closed: 0,
      oldest_open_days: 9,
      overdue: 1,
    });
  });

  it("measures unanswered days from the last send, only for open client questions", () => {
    expect(unansweredDays(questions[0], "2026-11-21", "America/New_York")).toBe(9);
    expect(unansweredDays(questions[1], "2026-11-21")).toBeNull(); // draft
    expect(unansweredDays(questions[2], "2026-11-21")).toBeNull(); // answered
    expect(unansweredDays(questions[4], "2026-11-21")).toBeNull(); // internal
  });
});

describe("answerCitation", () => {
  it("writes the support line the Hold Queue shows", () => {
    const c = answerCitation(3, "2026-12-21", "Yes, all business.\nCoffee for the band \u2014 rehearsals.");
    expect(c).toBe('Client answer to item #3 on 12/21/2026: "Yes, all business. Coffee for the band, rehearsals."');
    expect(isAnswerCitation(c, 3)).toBe(true);
    expect(isAnswerCitation(c, 31)).toBe(false);
    expect(isAnswerCitation(null, 3)).toBe(false);
  });

  it("truncates a long answer and masks identifiers", () => {
    const c = answerCitation(12, "2026-12-01", `Wire from account 000123456789. ${"Long explanation. ".repeat(30)}`);
    expect(c.length).toBeLessThan(240);
    expect(c).toContain("...6789");
    expect(c).not.toMatch(/\d{8,}/);
    expect(c.endsWith('..."')).toBe(true);
  });
});
