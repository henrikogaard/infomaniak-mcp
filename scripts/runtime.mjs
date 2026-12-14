import { readFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";

const path = process.env.INFOMANIAK_ENV_FILE?.trim();
if (path) {
  const { error } = loadDotenv({ path, override: false });
  if (error) throw error;
}

export const packageVersion = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version;

export function selfMailRecipient(serverEnv, enabled = process.env.SMOKE_SEND_SELF) {
  if (enabled !== "1") return undefined;
  const address = serverEnv.MAIL_USER?.trim();
  if (!address || !/^[^@,;<>\s]+@[^@,;<>\s]+$/.test(address)) {
    throw new Error("SMOKE_SEND_SELF requires a single email address in MAIL_USER");
  }
  return address;
}
