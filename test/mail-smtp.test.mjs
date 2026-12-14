import test from "node:test";
import assert from "node:assert/strict";

import { smtpTransportOptions } from "../dist/services/mail.js";

test("SMTP submission on port 587 requires STARTTLS and verifies certificates", () => {
  const options = smtpTransportOptions({
    smtpHost: "mail.example.test",
    smtpPort: 587,
    mailUser: "ada@example.test",
    mailPassword: "secret",
  });

  assert.equal(options.secure, false);
  assert.equal(options.requireTLS, true);
  assert.equal(options.tls.rejectUnauthorized, true);
  assert.equal(options.tls.minVersion, "TLSv1.2");
});

test("SMTP implicit TLS on port 465 still verifies certificates", () => {
  const options = smtpTransportOptions({
    smtpHost: "mail.example.test",
    smtpPort: 465,
    mailUser: "ada@example.test",
    mailPassword: "secret",
  });

  assert.equal(options.secure, true);
  assert.equal(options.requireTLS, false);
  assert.equal(options.tls.rejectUnauthorized, true);
});
