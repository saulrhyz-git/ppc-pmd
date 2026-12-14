import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { SessionUser } from "@pmd/shared";
import { ApiError, api } from "./api";

interface AuthCtx {
  user: SessionUser | null;
  loading: boolean;
  /** The server could not be reached when the app opened (no signal), so we don't know yet who is signed in. */
  offline: boolean;
  retry: () => void;
  /** Password accepted; the two-step code ("mfa") or its first set-up ("mfa-setup") is next. */
  pending: Pending;
  login: (email: string, password: string) => Promise<void>;
  /** Signs in with the code. Returns how many recovery codes are left when one was used. */
  submitCode: (code: string) => Promise<number | null>;
  /** Finishes sign-in after the person has seen their recovery codes. */
  accept: (u: SessionUser) => void;
  logout: () => Promise<void>;
}
export type Pending = "mfa" | "mfa-setup" | null;
type MeResponse = { user: SessionUser | null; pending?: Pending };

const Ctx = createContext<AuthCtx>(null as unknown as AuthCtx);
export const useAuth = () => useContext(Ctx);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<Pending>(null);
  const qc = useQueryClient();

  const [offline, setOffline] = useState(false);
  const check = () => {
    api.get<MeResponse>("/auth/me")
      .then((r) => { setOffline(false); setUser(r.user); setPending(r.pending ?? null); })
      .catch((e) => { setUser(null); setOffline(!(e instanceof ApiError)); })
      .finally(() => setLoading(false));
  };
  useEffect(check, []);
  useEffect(() => {
    if (!offline) return;
    window.addEventListener("online", check);
    return () => window.removeEventListener("online", check);
  }, [offline]); // eslint-disable-line react-hooks/exhaustive-deps

  const login = async (email: string, password: string) => {
    const r = await api.post<MeResponse>("/auth/login", { email, password });
    qc.clear();
    setPending(r.pending ?? null);
    setUser(r.user);
  };
  const accept = (u: SessionUser) => { qc.clear(); setPending(null); setUser(u); };
  const submitCode = async (code: string) => {
    try {
      const r = await api.post<{ user: SessionUser; recoveryCodesLeft?: number }>("/auth/mfa", { code });
      accept(r.user);
      return r.recoveryCodesLeft ?? null;
    } catch (e) {
      // Timed out or too many wrong codes: back to the password step.
      if (e instanceof ApiError && e.status === 401) setPending(null);
      throw e;
    }
  };
  const logout = async () => {
    await api.post("/auth/logout");
    qc.clear();
    setPending(null);
    setUser(null);
  };
  return <Ctx.Provider value={{ user, loading, offline, retry: check, pending, login, submitCode, accept, logout }}>{children}</Ctx.Provider>;
}
