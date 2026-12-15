import type { Dashboard, SessionUser, Thresholds } from "@pmd/shared";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Methods some proxies and firewalls in front of the app refuse. They travel as POST and the server restores them. */
const TUNNELED = new Set(["PUT", "PATCH", "DELETE"]);

/** A readable message for a reply that is not the API's JSON, e.g. an error page from nginx in front of the app. */
export function proxyErrorMessage(status: number, text: string) {
  const title = /<title>([^<]{1,120})<\/title>/i.exec(text)?.[1]?.trim();
  const what = title || (status ? `HTTP ${status}` : "an unreadable reply");
  const hint =
    status === 502 || status === 503 || status === 504 ? "The app server may be restarting or stopped. Try again in a minute."
    : status === 413 ? "The request is larger than the web server allows (nginx client_max_body_size)."
    : status === 401 || status === 403 || status === 405 ? "The web server in front of the app (e.g. nginx) blocked the request."
    : "The request did not reach the app normally.";
  return `The server sent a web page instead of data (${what}). ${hint}`;
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  const headers: Record<string, string> = {};
  if (body && !isForm) headers["Content-Type"] = "application/json";
  if (TUNNELED.has(method)) headers["X-HTTP-Method-Override"] = method;
  let res: Response;
  try {
    res = await fetch("/api" + url, {
      method: TUNNELED.has(method) ? "POST" : method,
      credentials: "same-origin",
      headers,
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
    });
  } catch {
    throw new ApiError(0, "Cannot reach the server. Check the connection and try again.");
  }
  const text = await res.text();
  let data: { error?: string } | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiError(res.status, proxyErrorMessage(res.status, text));
  }
  if (!res.ok) throw new ApiError(res.status, data?.error || res.statusText || `HTTP ${res.status}`);
  return data as T;
}

export const api = {
  get: <T,>(u: string) => req<T>("GET", u),
  post: <T,>(u: string, b?: unknown) => req<T>("POST", u, b ?? {}),
  put: <T,>(u: string, b: unknown) => req<T>("PUT", u, b),
  patch: <T,>(u: string, b: unknown) => req<T>("PATCH", u, b),
  del: <T,>(u: string) => req<T>("DELETE", u),
};

export type DashboardResponse = Dashboard & { thresholds: Thresholds };

export interface Meta {
  properties: { id: string; name: string; section: string | null; scoreRed: number; scoreAmber: number }[];
  sections: string[];
  asOf: string;
  thresholds: Thresholds;
  roles: string[];
  tabs: [string, string][];
}

export type AdminUser = SessionUser & { active: boolean; lastLoginAt: string | null; mfaRequired: boolean; mfaEnabled: boolean };

export interface DataRow {
  id: string;
  property: string;
  data: Record<string, string>;
  updatedAt: string;
}
