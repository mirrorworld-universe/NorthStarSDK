export type ErAdmissionReason = "runtime-syncing" | "settlement-pending" | "checkpoint-error";

export class ErAdmissionError extends Error {
  readonly name = "ErAdmissionError";

  constructor(
    readonly reason: ErAdmissionReason,
    message: string,
    readonly signature?: string,
    /** Only for the original signed bytes, while valid in the same execution session. */
    readonly canResendUnchanged = false,
  ) {
    super(message);
  }
}
