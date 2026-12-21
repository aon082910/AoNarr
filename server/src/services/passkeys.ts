import crypto from "node:crypto";
import net from "node:net";
import type { Request } from "express";
import type { AuthenticatorTransportFuture } from "@simplewebauthn/server";
import { db } from "../db/index.js";
import { getSetting } from "./settingsStore.js";

export const PASSKEY_RP_NAME = "AoNarr";
export const MAX_PASSKEYS_PER_USER = 20;
export const MAX_PASSKEY_NAME_LENGTH = 64;

/** A passkey as its owner sees it. The credential id and the public key never leave the server. */
export interface PasskeySummary {
  id: number;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface PasskeyRow {
  id: number;
  user_id: number;
  credential_id: string;
  public_key: string;
  counter: number;
  transports: string | null;
  name: string;
  origin: string;
  rp_id: string;
  created_at: string;
  last_used_at: string | null;
}

export function toPasskeySummary(row: Pick<PasskeyRow, "id" | "name" | "created_at" | "last_used_at">): PasskeySummary {
  return { id: row.id, name: row.name, createdAt: row.created_at, lastUsedAt: row.last_used_at };
}

export async function listPasskeys(userId: number): Promise<PasskeyRow[]> {
  return (await db.prepare("SELECT * FROM passkeys WHERE user_id = ? ORDER BY id").all(userId)) as PasskeyRow[];
}

/** A name the user typed for a passkey, trimmed, or null when it is empty or too long. */
export function cleanPasskeyName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name && name.length <= MAX_PASSKEY_NAME_LENGTH ? name : null;
}

const KNOWN_TRANSPORTS = new Set(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]);

/** The transports an authenticator reported, as the stored JSON text; anything that is not a known transport name is left out. */
export function transportsToText(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const known = value.filter((item): item is string => typeof item === "string" && KNOWN_TRANSPORTS.has(item));
  return known.length > 0 ? JSON.stringify(known) : null;
}

export function transportsFromText(text: string | null): AuthenticatorTransportFuture[] | undefined {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed.filter((item) => KNOWN_TRANSPORTS.has(item)) as AuthenticatorTransportFuture[]) : undefined;
  } catch {
    return undefined;
  }
}

/** The address a passkey belongs to: the page's origin and the RP ID (its host name) the browser ties the passkey to. */
export interface PasskeySite {
  origin: string;
  rpId: string;
}

function originOfUrlSetting(value: string | null): string {
  if (!value) return "";
  try {
    const url = new URL(value.includes("://") ? value : `http://${value}`);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : "";
  } catch {
    return "";
  }
}

/**
 * The site a passkey ceremony started from this request runs on, or the reason there is none.
 *
 * The browser names the page in the Origin header. It only counts when it is this instance: the External URL setting, or
 * the very host the request was addressed to (Host, which the bundled nginx passes on unchanged). No forwarded header is
 * read: the bundled nginx passes X-Forwarded-Host through from whoever sent it. A proxy that rewrites Host needs the
 * External URL set.
 *
 * A program that is not a browser can send any Origin and Host it likes, so this is not what keeps a passkey safe. What
 * does: the browser writes the real origin into the data the authenticator signs, a passkey can only be added by someone
 * who is signed in and knows the password, and the origin it was added at is stored and is the only one its sign-ins are
 * accepted from (see the routes). This check keeps an address that is not this instance from being stored at all.
 */
export function passkeySiteOf(req: Request): { site: PasskeySite } | { problem: string } {
  const raw = (req.header("Origin") ?? "").trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { problem: "Passkeys can only be used from the AoNarr web page" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { problem: "Passkeys can only be used from the AoNarr web page" };
  const host = url.hostname.toLowerCase();
  // Browsers only run passkeys on HTTPS pages and on http://localhost, and never for a bare IP address.
  if (url.protocol === "http:" && host !== "localhost") return { problem: "Passkeys need an HTTPS address (or http://localhost)" };
  if (net.isIP(host.replace(/^\[|\]$/g, "")) !== 0) return { problem: "Passkeys need a host name, not an IP address" };

  const external = originOfUrlSetting(getSetting("externalUrl"));
  const addressedTo = (req.header("Host") ?? "").trim().toLowerCase();
  if (url.origin !== external && url.host.toLowerCase() !== addressedTo) {
    return { problem: "This address is not the one the server was reached at. Set it as the External URL in Settings to use passkeys here." };
  }
  return { site: { origin: url.origin, rpId: host } };
}

// In memory only, like the pending two-factor logins in auth.ts: a ceremony lasts a few minutes, and after a restart the
// user simply starts it again.
const CEREMONY_TTL_MS = 5 * 60 * 1000;
// The sign-in ceremony is started without a login, so the map is capped: past this the oldest are dropped.
const MAX_CEREMONIES = 5000;

export type PasskeyCeremony =
  | { kind: "registration"; challenge: string; site: PasskeySite; userId: number; name: string }
  | { kind: "authentication"; challenge: string };

const ceremonies = new Map<string, { ceremony: PasskeyCeremony; expires: number }>();

/** Remembers a started ceremony (its challenge and what it is for) and returns the token the finishing request must bring. */
export function createPasskeyCeremony(ceremony: PasskeyCeremony): string {
  const now = Date.now();
  for (const [token, entry] of ceremonies) {
    if (entry.expires < now) ceremonies.delete(token);
  }
  while (ceremonies.size >= MAX_CEREMONIES) ceremonies.delete(ceremonies.keys().next().value as string);
  const token = crypto.randomBytes(24).toString("hex");
  ceremonies.set(token, { ceremony, expires: now + CEREMONY_TTL_MS });
  return token;
}

/** The ceremony behind a token, once: it is forgotten whether or not it matches, so a challenge is never answered twice. */
export function consumePasskeyCeremony<K extends PasskeyCeremony["kind"]>(token: unknown, kind: K): Extract<PasskeyCeremony, { kind: K }> | null {
  if (typeof token !== "string") return null;
  const entry = ceremonies.get(token);
  ceremonies.delete(token);
  if (!entry || entry.expires < Date.now() || entry.ceremony.kind !== kind) return null;
  return entry.ceremony as Extract<PasskeyCeremony, { kind: K }>;
}
