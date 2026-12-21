import type { ID, ISODate, IntercompanyPair, Period } from "@/lib/db/types";

/** One side of a pair: always labelled with its entity and its masked account. */
export interface PairSide {
  entity_short: string;
  entity_name: string;
  account_name: string;
  /** Last four digits only. */
  account_mask: string;
  /** The statement line cited for this side, when there is one. */
  line: { line_no: number; posted_date: ISODate; description: string; amount_cents: number } | null;
}

export interface PairView {
  id: ID;
  period: Period;
  txn_date: ISODate;
  amount_cents: number;
  kind: IntercompanyPair["kind"];
  status: IntercompanyPair["status"];
  detected_by: IntercompanyPair["detected_by"];
  note: string | null;
  from: PairSide;
  to: PairSide;
}

export interface PairGroup {
  period: Period;
  label: string;
  rows: PairView[];
}

/** Accounts of one entity, for the manual pair form. */
export interface PairEntityOption {
  id: ID;
  label: string;
  accounts: { id: ID; label: string }[];
}

/** A statement line of the month in scope that is not part of a pair yet. */
export interface PairLineOption {
  id: ID;
  account_id: ID;
  line_no: number;
  posted_date: ISODate;
  amount_cents: number;
  description: string;
}
