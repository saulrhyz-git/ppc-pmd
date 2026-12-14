import { useState, type FormEvent } from "react";
import type { SessionUser } from "@pmd/shared";
import { useAuth } from "../auth";
import { api } from "../api";
import { ThemeButton } from "../Layout";

const codeInput = { letterSpacing: ".3em", fontSize: 20, maxWidth: 240 } as const;

/** Second step: the 6-digit code from the authenticator app, or a recovery code. */
function CodeStep() {
  const { submitCode, logout } = useAuth();
  const [code, setCode] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [recovery, setRecovery] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const left = await submitCode(code);
      if (left != null && left <= 3) alert(`You have ${left} recovery code${left === 1 ? "" : "s"} left. Ask the Department Head to reset your two-step sign-in so you get new ones.`);
    } catch (x) {
      setErr(x instanceof Error ? x.message : "Sign-in failed");
      setCode("");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card" style={{ maxWidth: 420, margin: "30px auto" }} onSubmit={submit}>
      <h2>Two-step sign-in</h2>
      <p className="mu">{recovery ? "Type one of the recovery codes you saved when you set up two-step sign-in. Each works once." : "Open the authenticator app on your phone and type the 6-digit code it shows for PPC PMD."}</p>
      <label className="ff"><span className="mu">{recovery ? "Recovery code" : "6-digit code"}</span>
        <input autoFocus inputMode={recovery ? "text" : "numeric"} autoComplete="one-time-code" maxLength={recovery ? 20 : 6} value={code} onChange={(e) => setCode(e.target.value.trim())} required style={recovery ? undefined : codeInput} /></label>
      <button className="cta" disabled={busy || (!recovery && code.length !== 6)} style={{ width: "100%", marginTop: 6 }}>{busy ? "Checking…" : "Continue"}</button>
      {err && <p className="err">{err}</p>}
      <p className="mu" style={{ marginTop: 14 }}>
        <a href="#" onClick={(e) => { e.preventDefault(); setRecovery(!recovery); setCode(""); setErr(""); }}>{recovery ? "Use the app code instead" : "Lost your phone? Use a recovery code"}</a>
        {" · "}<a href="#" onClick={(e) => { e.preventDefault(); logout(); }}>Cancel</a>
      </p>
    </form>
  );
}

/** First sign-in after the Department Head required two-step sign-in: add the account to an authenticator app. */
function SetupStep() {
  const { accept, logout } = useAuth();
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState("");
  const [done, setDone] = useState<{ user: SessionUser; recoveryCodes: string[] } | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (f: () => Promise<void>) => {
    setErr("");
    setBusy(true);
    try { await f(); } catch (x) { setErr(x instanceof Error ? x.message : "Something went wrong"); } finally { setBusy(false); }
  };
  const start = () => run(async () => setSetup(await api.post("/auth/mfa/setup")));
  const confirm = (e: FormEvent) => { e.preventDefault(); run(async () => setDone(await api.post("/auth/mfa/enable", { code }))); };

  if (done) {
    return (
      <div className="card" style={{ maxWidth: 460, margin: "30px auto" }}>
        <h2>Save your recovery codes</h2>
        <p className="mu">Two-step sign-in is on. If you lose your phone, each of these codes lets you sign in once. Keep them somewhere safe, away from your phone. They are not shown again.</p>
        <pre style={{ fontSize: 15, lineHeight: 1.7, columns: 2, background: "var(--bg)", padding: 12, borderRadius: 8 }}>{done.recoveryCodes.join("\n")}</pre>
        <div className="row" style={{ gap: 8 }}>
          <button className="pill" onClick={() => navigator.clipboard?.writeText(done.recoveryCodes.join("\n"))}>Copy</button>
          <span className="spacer" />
          <button className="cta" onClick={() => accept(done.user)}>I have saved them</button>
        </div>
      </div>
    );
  }
  return (
    <div className="card" style={{ maxWidth: 460, margin: "30px auto" }}>
      <h2>Set up two-step sign-in</h2>
      <p className="mu">The Department Head asks you to use two-step sign-in. Besides your password, you will type a code from an app on your phone, such as Google Authenticator, Microsoft Authenticator or Authy. It takes about a minute.</p>
      {!setup ? (
        <button className="cta" disabled={busy} style={{ width: "100%" }} onClick={start}>{busy ? "Starting…" : "Start set-up"}</button>
      ) : (
        <form onSubmit={confirm}>
          <ol style={{ paddingLeft: 20, lineHeight: 1.6 }}>
            <li>Open your authenticator app and add a new account. On this phone you can <a href={setup.otpauthUrl}>tap here to add it</a>. Otherwise choose "enter a setup key" and type:
              <div style={{ fontFamily: "ui-monospace,Menlo,monospace", fontSize: 16, margin: "6px 0", wordBreak: "break-all" }}>{setup.secret.match(/.{1,4}/g)!.join(" ")}</div></li>
            <li>Type the 6-digit code the app shows.</li>
          </ol>
          <label className="ff"><span className="mu">6-digit code</span><input autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.trim())} required style={codeInput} /></label>
          <button className="cta" disabled={busy || code.length !== 6} style={{ width: "100%", marginTop: 6 }}>{busy ? "Checking…" : "Turn on and sign in"}</button>
        </form>
      )}
      {err && <p className="err">{err}</p>}
      <p className="mu" style={{ marginTop: 14 }}><a href="#" onClick={(e) => { e.preventDefault(); logout(); }}>Cancel</a></p>
    </div>
  );
}

export default function Login() {
  const { login, pending } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      await login(email, password);
    } catch (x) {
      setErr(x instanceof Error ? x.message : "Sign-in failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <header>
        <div className="top">
          <div>
            <h1>PPC <b>Property Management</b> System</h1>
            <small>PMD</small>
          </div>
          <ThemeButton />
        </div>
      </header>
      <main>
        {pending === "mfa" ? <CodeStep /> : pending === "mfa-setup" ? <SetupStep /> : <form className="card" style={{ maxWidth: 420, margin: "30px auto" }} onSubmit={submit}>
          <h2>Sign in</h2>
          <p className="mu">For property management staff. Sign in with the email and password given by the Department Head.</p>
          <label className="ff"><span className="mu">Email</span><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
          <label className="ff"><span className="mu">Password</span><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
          <button className="cta" disabled={busy} style={{ width: "100%", marginTop: 6 }}>{busy ? "Signing in…" : "Sign in"}</button>
          {err && <p className="err">{err}</p>}
          <p className="mu" style={{ marginTop: 14 }}>Unit owner or tenant? Use <a href="/myportal">My Portal</a> instead.</p>
        </form>}
      </main>
    </>
  );
}
