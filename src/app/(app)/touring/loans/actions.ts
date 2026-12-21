"use server";

import { runAction, type ActionResult } from "@/lib/action";
import type { ID, LoanPayment } from "@/lib/db/types";
import { formatUsd, periodLabel, plural } from "@/lib/format";
import { getScope } from "@/lib/scope";
import { createLoan, proposeLoanCorrection, validateLoanPayment, type LoanInput } from "@/lib/services/touring";

/** Store a loan with its level payment and amortization schedule. */
export async function createLoanAction(input: LoanInput): Promise<ActionResult<{ loanId: ID }>> {
  return runAction(async ({ store, user }) => {
    const { loan, payments } = await createLoan(store, user, input);
    return {
      message: `Added "${loan.name}": ${plural(payments.length, "payment")} of ${formatUsd(loan.payment_cents)} scheduled.`,
      data: { loanId: loan.id },
    };
  });
}

/** Check the payment due in the month in scope against the QBO row that matches the loan's bank text. */
export async function validateLoanAction(loanId: ID): Promise<ActionResult<{ status: LoanPayment["status"] }>> {
  return runAction(async ({ store, user }) => {
    const { period } = await getScope();
    const { payment, check } = await validateLoanPayment(store, user, loanId, period);
    const row = check.qbo_row_ref ? `QBO row ${check.qbo_row_ref}: ` : "";
    return { message: `Payment ${payment.seq}, ${periodLabel(period)}. ${row}${check.note}`, data: { status: check.status } };
  });
}

/** Propose the reclass that brings the QBO split back in line with the schedule. Nothing is posted. */
export async function proposeLoanCorrectionAction(loanId: ID): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const { period } = await getScope();
    const created = await proposeLoanCorrection(store, user, loanId, period);
    return {
      message: `Proposed: ${created.map((a) => `${formatUsd(a.amount_cents)} from ${a.from_account} to ${a.to_account}`).join("; ")}. Review it in Proposed Adjustments.`,
    };
  });
}
