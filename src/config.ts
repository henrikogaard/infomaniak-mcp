import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { config as loadDotenv } from "dotenv";
import { assertHttpsUrlWithoutCredentials } from "./dav-url.js";

export interface Config {
  // Infomaniak REST API token (for kDrive, Calendar, AI, Chk, kMeet)
  infomaniakToken: string;
  // Infomaniak Mail API token. Defaults to INFOMANIAK_TOKEN if MAIL_TOKEN is not set.
  mailToken: string;
  // kDrive ID
  kdriveId: string;
  // AI Tools product ID
  aiProductId: string;
  // IMAP/SMTP credentials
  mailUser: string;
  mailPassword: string;
  // IMAP settings
  imapHost: string;
  imapPort: number;
  // SMTP settings
  smtpHost: string;
  smtpPort: number;
  // CardDAV/CalDAV credentials (separate from IMAP — uses short username e.g. AB12345)
  davUser: string;
  davPassword: string;
  // CardDAV settings
  cardDavUrl: string;
  // CalDAV settings
  calDavUrl: string;
  // Experimental SwissTransfer tools
  enableExperimentalSwissTransfer: boolean;
  // kChat credentials
  kchatToken: string;
  kchatTeamName: string;
  // Tool/service filtering and safety controls
  enabledServices: string;
  enabledTools: string;
  disabledTools: string;
  toolProfile: string;
  readOnly: boolean;
  davCacheTtlMs: number;
  strictExternalSend: boolean;
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);
const DEFAULT_DAV_URL = "https://sync.infomaniak.com";

function parseBooleanEnv(value: string | undefined, defaultValue = false): boolean {
  if (value === undefined || value.trim() === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  return defaultValue;
}

function loadEnvFiles(): void {
  const envFile = process.env.INFOMANIAK_ENV_FILE?.trim();
  if (!envFile) return;

  const envPath = resolve(envFile);
  if (!existsSync(envPath)) {
    throw new Error(`INFOMANIAK_ENV_FILE does not exist: ${envPath}`);
  }
  loadDotenv({ path: envPath, override: false });
}

function parsePositiveIntegerEnv(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseDavServerUrl(value: string | undefined, name: string): string {
  const url = (value?.trim() || DEFAULT_DAV_URL);
  return assertHttpsUrlWithoutCredentials(url, name).href.replace(/\/+$/, "");
}

export function loadConfig(): Config {
  loadEnvFiles();

  const mailUser = process.env.MAIL_USER ?? "";
  const mailPassword = process.env.MAIL_PASSWORD ?? "";

  return {
    infomaniakToken: process.env.INFOMANIAK_TOKEN ?? "",
    mailToken: process.env.MAIL_TOKEN ?? process.env.INFOMANIAK_TOKEN ?? "",
    kdriveId: process.env.KDRIVE_ID ?? "",
    aiProductId: process.env.AI_PRODUCT_ID ?? "",
    mailUser,
    mailPassword,
    imapHost: process.env.IMAP_HOST ?? "mail.infomaniak.com",
    imapPort: parseInt(process.env.IMAP_PORT ?? "993", 10),
    smtpHost: process.env.SMTP_HOST ?? "mail.infomaniak.com",
    smtpPort: parseInt(process.env.SMTP_PORT ?? "587", 10),
    // DAV credentials default to mail credentials if not set separately
    davUser: process.env.DAV_USER ?? mailUser,
    davPassword: process.env.DAV_PASSWORD ?? mailPassword,
    cardDavUrl: parseDavServerUrl(process.env.CARDDAV_URL, "CARDDAV_URL"),
    calDavUrl: parseDavServerUrl(process.env.CALDAV_URL, "CALDAV_URL"),
    enableExperimentalSwissTransfer: parseBooleanEnv(process.env.ENABLE_EXPERIMENTAL_SWISSTRANSFER),
    kchatToken: process.env.KCHAT_TOKEN ?? "",
    kchatTeamName: process.env.KCHAT_TEAM_NAME ?? "",
    enabledServices: process.env.INFOMANIAK_SERVICES ?? "",
    enabledTools: process.env.INFOMANIAK_TOOLS ?? "",
    disabledTools: process.env.INFOMANIAK_DISABLED_TOOLS ?? "",
    toolProfile: process.env.INFOMANIAK_PROFILE ?? "",
    readOnly: parseBooleanEnv(process.env.INFOMANIAK_READONLY ?? process.env.INFOMANIAK_READ_ONLY),
    davCacheTtlMs: parsePositiveIntegerEnv(process.env.INFOMANIAK_DAV_CACHE_TTL_MS, 30000),
    strictExternalSend: parseBooleanEnv(
      process.env.STRICT_CONFIRM_EXTERNAL_SEND ?? process.env.INFOMANIAK_STRICT_CONFIRM_EXTERNAL_SEND,
      true
    ),
  };
}
