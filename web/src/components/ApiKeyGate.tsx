import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { hasCredentials, setApiKey, setSessionToken, UI_REQUEST_HEADERS } from "../api/client.js";
import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { withBase } from "../utils/urlBase.js";
import { passkeyErrorMessage, passkeyUnavailableReason } from "../utils/passkeys.js";
import { AuthProvider } from "../context/AuthContext.js";
import { MediaAnalysisProvider } from "../context/MediaAnalysisContext.js";
import { BackgroundJobsProvider } from "../context/BackgroundJobsContext.js";

type Mode = "login" | "apikey";

/** The login routes answer a wrong password/code with 401, which api.post() treats as an expired
 * session (clear credentials + full page reload) — that would wipe this form and never show the
 * server's error, so they go through a plain fetch instead. */
async function postLogin<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(withBase(`/api${path}`), {
    method: "POST",
    headers: { ...UI_REQUEST_HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Login failed: ${res.status}`);
  return data as T;
}

export default function ApiKeyGate({ children }: { children: ReactNode }) {
  const [hasCreds, setHasCreds] = useState(hasCredentials());
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [mode, setMode] = useState<Mode>("login");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [pendingTotpKey, setPendingTotpKey] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [pendingSessionTotp, setPendingSessionTotp] = useState<string | null>(null);
  const [sessionTotpCode, setSessionTotpCode] = useState("");

  useEffect(() => {
    if (hasCreds) return;
    fetch(withBase("/api/auth/setup-status"))
      .then((res) => res.json())
      .then((body) => setNeedsSetup(!!body.needsSetup))
      .catch(() => setNeedsSetup(false));
  }, [hasCreds]);

  async function submitSetup(e: FormEvent) {
    e.preventDefault();
    if (!username.trim() || !password) return;
    if (password.length < 8) {
      setError("Password must be at least 8 characters");
      return;
    }
    if (password !== confirmPassword) {
      setError("Passwords don't match");
      return;
    }
    setChecking(true);
    setError(null);
    try {
      const res = await fetch(withBase("/api/auth/setup"), {
        method: "POST",
        headers: { ...UI_REQUEST_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ username: username.trim(), password }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Setup failed");
      setSessionToken(body.token);
      setHasCreds(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setChecking(false);
    }
  }

  async function submitApiKey(e: FormEvent) {
    e.preventDefault();
    const trimmed = apiKeyInput.trim();
    if (!trimmed) return;
    setChecking(true);
    setError(null);
    try {
      const res = await fetch(withBase("/api/settings"), { headers: { ...UI_REQUEST_HEADERS, "X-Api-Key": trimmed } });
      if (res.status === 429) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? "Too many failed attempts. Try again later.");
      }
      if (!res.ok) throw new Error("Invalid API key");
      const settings = await res.json();
      if (settings.totpEnabled === "1") {
        setPendingTotpKey(trimmed);
      } else {
        setApiKey(trimmed);
        setHasCreds(true);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setChecking(false);
    }
  }

  async function submitTotp(e: FormEvent) {
    e.preventDefault();
    if (!pendingTotpKey || totpCode.length !== 6) return;
    setChecking(true);
    setError(null);
    try {
      const res = await fetch(withBase("/api/settings/totp/check-login"), {
        method: "POST",
        headers: { ...UI_REQUEST_HEADERS, "X-Api-Key": pendingTotpKey, "Content-Type": "application/json" },
        body: JSON.stringify({ code: totpCode }),
      });
      const body = await res.json();
      if (res.status === 429) throw new Error(body.error ?? "Too many failed attempts. Try again later.");
      if (!res.ok || !body.ok) throw new Error("Invalid code");
      setApiKey(pendingTotpKey);
      setHasCreds(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setChecking(false);
    }
  }

  async function submitLogin(e: FormEvent) {
    e.preventDefault();
    if (!username.trim() || !password) return;
    setChecking(true);
    setError(null);
    try {
      const result = await postLogin<{ token?: string; totpRequired?: boolean; pendingToken?: string }>(
        "/auth/login",
        { username: username.trim(), password }
      );
      if (result.totpRequired && result.pendingToken) {
        setPendingSessionTotp(result.pendingToken);
      } else if (result.token) {
        setSessionToken(result.token);
        setHasCreds(true);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setChecking(false);
    }
  }

  async function signInWithPasskey() {
    setChecking(true);
    setError(null);
    try {
      const begin = await postLogin<{ token: string; options: PublicKeyCredentialRequestOptionsJSON }>("/auth/passkeys/login/options", {});
      const response = await startAuthentication({ optionsJSON: begin.options });
      const result = await postLogin<{ token: string }>("/auth/passkeys/login", { token: begin.token, response });
      setSessionToken(result.token);
      setHasCreds(true);
    } catch (err) {
      setError(passkeyErrorMessage(err));
    } finally {
      setChecking(false);
    }
  }

  async function submitSessionTotp(e: FormEvent) {
    e.preventDefault();
    if (!pendingSessionTotp || sessionTotpCode.length !== 6) return;
    setChecking(true);
    setError(null);
    try {
      const result = await postLogin<{ token: string }>("/auth/login/totp", {
        pendingToken: pendingSessionTotp,
        code: sessionTotpCode,
      });
      setSessionToken(result.token);
      setHasCreds(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setChecking(false);
    }
  }

  if (hasCreds)
    return (
      <AuthProvider>
        <MediaAnalysisProvider>
          <BackgroundJobsProvider>{children}</BackgroundJobsProvider>
        </MediaAnalysisProvider>
      </AuthProvider>
    );

  if (pendingSessionTotp) {
    return (
      <div className="gate">
        <form className="form-panel" onSubmit={submitSessionTotp} style={{ margin: "80px auto", maxWidth: 400 }}>
          <h1 style={{ color: "var(--accent)" }}>AoNarr</h1>
          <p style={{ color: "var(--muted)", fontSize: "0.85rem" }}>
            Enter the 6-digit code from your authenticator app.
          </p>
          <label htmlFor="apikeygate-code-1">Code</label>
          <input id="apikeygate-code-1" autoComplete="one-time-code" value={sessionTotpCode} onChange={(e) => setSessionTotpCode(e.target.value)} maxLength={6} autoFocus />
          {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" disabled={checking}>
              {checking ? "Checking..." : "Continue"}
            </button>
            <button type="button" className="secondary" onClick={() => setPendingSessionTotp(null)}>
              Back
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (needsSetup === null) {
    return <div className="gate" />;
  }

  if (needsSetup) {
    return (
      <div className="gate">
        <form className="form-panel" onSubmit={submitSetup} style={{ margin: "80px auto", maxWidth: 400 }}>
          <h1 style={{ color: "var(--accent)" }}>AoNarr</h1>
          <p style={{ color: "var(--muted)", fontSize: "0.85rem" }}>
            Create your admin account to finish setting up this instance.
          </p>
          <label htmlFor="apikeygate-username-2">Username</label>
          <input id="apikeygate-username-2" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
          <label htmlFor="apikeygate-password-3">Password</label>
          <input id="apikeygate-password-3" autoComplete="new-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <label htmlFor="apikeygate-confirm-password-4">Confirm password</label>
          <input id="apikeygate-confirm-password-4" autoComplete="new-password" type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} />
          {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
          <button type="submit" disabled={checking}>
            {checking ? "Creating..." : "Create admin account"}
          </button>
        </form>
      </div>
    );
  }

  if (pendingTotpKey) {
    return (
      <div className="gate">
        <form className="form-panel" onSubmit={submitTotp} style={{ margin: "80px auto", maxWidth: 400 }}>
          <h1 style={{ color: "var(--accent)" }}>AoNarr</h1>
          <p style={{ color: "var(--muted)", fontSize: "0.85rem" }}>
            Enter the 6-digit code from your authenticator app.
          </p>
          <label htmlFor="apikeygate-code-5">Code</label>
          <input id="apikeygate-code-5" autoComplete="one-time-code" value={totpCode} onChange={(e) => setTotpCode(e.target.value)} maxLength={6} autoFocus />
          {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" disabled={checking}>
              {checking ? "Checking..." : "Continue"}
            </button>
            <button type="button" className="secondary" onClick={() => setPendingTotpKey(null)}>
              Back
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="gate">
      <form
        className="form-panel"
        onSubmit={mode === "login" ? submitLogin : submitApiKey}
        style={{ margin: "80px auto", maxWidth: 400 }}
      >
        <h1 style={{ color: "var(--accent)" }}>AoNarr</h1>

        <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
          <button type="button" className={mode === "login" ? "" : "secondary"} onClick={() => setMode("login")}>
            Sign in
          </button>
          <button type="button" className={mode === "apikey" ? "" : "secondary"} onClick={() => setMode("apikey")}>
            API key
          </button>
        </div>

        {mode === "login" && (
          <>
            <p style={{ color: "var(--muted)", fontSize: "0.85rem" }}>
              Sign in with your admin account, or the household account an admin created for you in Settings → Users.
            </p>
            <label htmlFor="apikeygate-username-6">Username</label>
            <input id="apikeygate-username-6" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
            <label htmlFor="apikeygate-password-7">Password</label>
            <input id="apikeygate-password-7" autoComplete="current-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </>
        )}

        {mode === "apikey" && (
          <>
            <p style={{ color: "var(--muted)", fontSize: "0.85rem" }}>
              Legacy sign-in using the instance API key (Settings → General), for scripts/automation
              or accounts created before admin login existed. An instance with no admin account yet
              can create one from the Account page after signing in here.
            </p>
            <label htmlFor="apikeygate-api-key-10">API key</label>
            <input id="apikeygate-api-key-10" value={apiKeyInput} onChange={(e) => setApiKeyInput(e.target.value)} autoFocus />
          </>
        )}

        {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="submit" disabled={checking}>
            {checking ? "Checking..." : "Continue"}
          </button>
          {/* Only where the browser can do it: on a plain-HTTP address there is nothing the button could start. */}
          {mode === "login" && !passkeyUnavailableReason() && (
            <button type="button" className="secondary" onClick={signInWithPasskey} disabled={checking}>
              Sign in with a passkey
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
