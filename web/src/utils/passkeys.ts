import { browserSupportsWebAuthn, WebAuthnError } from "@simplewebauthn/browser";

/** Why this page can't use passkeys, or null when it can. Browsers only offer them on HTTPS pages and on localhost. */
export function passkeyUnavailableReason(): string | null {
  if (!window.isSecureContext) return "Passkeys need a secure address: open AoNarr over HTTPS to use them.";
  if (!browserSupportsWebAuthn()) return "This browser does not support passkeys.";
  return null;
}

/** What to tell the user when the browser's passkey prompt, or the server's check of its answer, did not go through. */
export function passkeyErrorMessage(err: unknown): string {
  const error = err as Error;
  // The browser reports a prompt the user closed and one that timed out the same way.
  if (error?.name === "NotAllowedError" || error?.name === "AbortError") return "The passkey prompt was cancelled or timed out.";
  if (err instanceof WebAuthnError) {
    if (err.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") return "This device already holds a passkey for this account.";
    if (err.code === "ERROR_INVALID_DOMAIN" || err.code === "ERROR_INVALID_RP_ID") return "Passkeys can't be used at this address. Open AoNarr by its host name over HTTPS.";
    if (err.code === "ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT" || err.code === "ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT") {
      return "This device can't hold a passkey AoNarr accepts: it needs a screen lock, PIN or biometric.";
    }
  }
  return error?.message || "The passkey could not be used.";
}
