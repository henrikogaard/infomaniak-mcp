import type { Config } from "../config.js";
import { apiPathSegment, InfomaniakAPI } from "./infomaniak-api.js";

interface ApiResponse {
  data?: unknown;
}

interface RawShortUrl {
  code: string;
  url: string;
  created_at?: number | string | null;
  expiration_date?: number | string | null;
  [key: string]: unknown;
}

interface ShortUrl {
  id: string;
  short_url: string;
  long_url: string;
  clicks?: number;
  created_at?: string;
  expires_at?: string;
  qr_code_url?: string;
  [key: string]: unknown;
}

export class ChkService {
  private api: InfomaniakAPI;

  constructor(config: Config) {
    this.api = new InfomaniakAPI(config);
  }

  /**
   * Chk takes only the address and an optional expiry. A custom name is not part of the API: sent anyway, it is
   * ignored and a random code is made (checked live), so the tool refuses one before this point.
   * On an account where Chk was never opened in the web app, Infomaniak answers 404 method_not_found; that is
   * translated into a message saying what to do.
   */
  async createShortUrl(params: { url: string; expiresAt?: string }): Promise<ShortUrl> {
    const body: Record<string, unknown> = {
      url: params.url,
    };
    if (params.expiresAt) body.expiration_date = toEpochSeconds(params.expiresAt);

    // Live, the answer is a bare { code, url, created_at, expiration_date } with HTTP 201; the docs show it wrapped
    // in { result, data }. Both are accepted.
    let res: RawShortUrl | ApiResponse;
    try {
      res = (await this.api.post("/1/url-shortener", body)) as RawShortUrl | ApiResponse;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/method_not_found|Method not found/i.test(message)) {
        throw new Error(
          "Infomaniak refused to create the short link (method_not_found). This happens until Chk has been opened once in the web app (chk.infomaniak.com) and its terms accepted. Open it once, then try again.",
          { cause: error },
        );
      }
      throw error;
    }
    const raw = ("data" in res && res.data ? res.data : res) as RawShortUrl;
    return normalizeShortUrl(raw);
  }

  async listShortUrls(): Promise<ShortUrl[]> {
    const res = (await this.api.get("/1/url-shortener")) as ApiResponse;
    return ((res.data ?? []) as RawShortUrl[]).map(normalizeShortUrl);
  }

  async deleteShortUrl(id: string): Promise<void> {
    const path = `/1/url-shortener/${apiPathSegment(id)}`;
    try {
      await this.api.delete(path);
      return;
    } catch (error) {
      if (!isMissingDeleteMethod(error)) {
        throw error;
      }
    }

    // Some deployments advertise DELETE but reject it with 404/405 for valid codes.
    // Expiring the link in the past disables it when DELETE is unavailable.
    await this.api.put(path, {
      expiration_date: Math.floor(Date.now() / 1000) - 60,
    });
  }
}

function normalizeShortUrl(raw: RawShortUrl): ShortUrl {
  return {
    ...raw,
    id: raw.code,
    short_url: `https://chk.me/${raw.code}`,
    long_url: raw.url,
    created_at: normalizeTimestamp(raw.created_at),
    expires_at: normalizeTimestamp(raw.expiration_date),
  };
}

function normalizeTimestamp(value: number | string | null | undefined): string | undefined {
  if (value === null || value === undefined || value === "") {
    return undefined;
  }

  if (typeof value === "number") {
    return new Date(value * 1000).toISOString();
  }

  if (/^\d+$/.test(value)) {
    return new Date(Number(value) * 1000).toISOString();
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function isMissingDeleteMethod(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Infomaniak API DELETE \/1\/url-shortener\/.+ → (404|405):/.test(message);
}

function toEpochSeconds(value: string): number | string {
  if (/^\d+$/.test(value)) {
    return Number(value);
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : Math.floor(parsed.getTime() / 1000);
}
