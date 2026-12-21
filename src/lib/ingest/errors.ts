/**
 * An upload the pipeline refused, with a message written for the CPA and an
 * HTTP status for the route. Pure, so routes, actions and tests can share it.
 */

export type IngestErrorCode =
  /** Missing or mismatched form fields (entity not in client, account not in entity, no month). */
  | "invalid"
  | "too_large"
  /** The same bytes are already in the vault for this entity. */
  | "duplicate"
  /** A statement is already on file for the account and month, and the re-upload was not confirmed. */
  | "statement_exists"
  /** The month is verified, or lines that carry decisions would be dropped. */
  | "locked"
  /** The file could not be read as the chosen type. */
  | "unreadable";

const STATUS: Record<IngestErrorCode, number> = {
  invalid: 400,
  too_large: 413,
  duplicate: 409,
  statement_exists: 409,
  locked: 409,
  unreadable: 422,
};

export class IngestError extends Error {
  readonly status: number;
  constructor(
    message: string,
    readonly code: IngestErrorCode,
    readonly detail: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "IngestError";
    this.status = STATUS[code];
  }
}
