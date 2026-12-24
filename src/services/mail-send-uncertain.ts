/**
 * The send request failed in a way that leaves open whether the mail went out (a server error, a timeout, a lost or
 * unreadable answer). Nothing may send it again by itself: not a retry, not the SMTP fallback.
 */
export class MailSendUncertain extends Error {
  constructor(cause: unknown) {
    super(
      "The mail may or may not have been sent: the send request failed without a clear answer. " +
        "Check the Sent folder before sending it again. " +
        `Cause: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    );
    this.name = "MailSendUncertain";
  }
}
