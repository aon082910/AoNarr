import crypto from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/server";

/**
 * A WebAuthn authenticator and the browser around it, in software, for the passkey tests: it answers the options the
 * server hands out the way a real one does (an ES256 key pair per passkey, attestation format "none", the signed
 * authenticator data and client data built byte by byte), so the server's real verification runs against it.
 * Every part of an answer can be overridden to build the wrong answers a test needs.
 */

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const sha256 = (data: Uint8Array | string): Buffer => crypto.createHash("sha256").update(data).digest();

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL = 0x40;

interface StoredCredential {
  id: Buffer;
  privateKey: crypto.KeyObject;
  cosePublicKey: Uint8Array;
  rpId: string;
  userHandle: string;
  counter: number;
}

export interface CeremonyOverrides {
  /** The origin the "browser" writes into the client data (default: the authenticator's own). */
  origin?: string;
  /** The RP ID hashed into the authenticator data (default: the one in the options). */
  rpId?: string;
  /** The challenge written into the client data (default: the one in the options). */
  challenge?: string;
  /** False leaves the user-verified flag out, as an authenticator does that only saw a touch. */
  userVerified?: boolean;
  /** The signature counter to report (default: one more than the last). */
  counter?: number;
  /** Flips a byte of the signature after signing. */
  tamperSignature?: boolean;
}

export class SoftAuthenticator {
  private credentials = new Map<string, StoredCredential>();

  constructor(private origin: string) {}

  private authenticatorData(rpId: string, flags: number, counter: number, attested?: Buffer): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count, attested ?? Buffer.alloc(0)]);
  }

  private clientData(type: "webauthn.create" | "webauthn.get", challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  private flags(overrides: CeremonyOverrides): number {
    return FLAG_USER_PRESENT | (overrides.userVerified === false ? 0 : FLAG_USER_VERIFIED);
  }

  /** navigator.credentials.create(): makes a new discoverable passkey for the options' RP and user. `reuseCredentialId`
   * gives it an id that is already taken, which no honest authenticator does. */
  create(options: PublicKeyCredentialCreationOptionsJSON, overrides: CeremonyOverrides = {}, reuseCredentialId?: string): RegistrationResponseJSON {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    // COSE_Key for ES256: kty EC2, alg -7, crv P-256, x, y.
    const cosePublicKey = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
        [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
      ])
    );
    const id = reuseCredentialId ? Buffer.from(reuseCredentialId, "base64url") : crypto.randomBytes(32);
    const credential: StoredCredential = { id, privateKey, cosePublicKey, rpId: options.rp.id!, userHandle: options.user.id, counter: 0 };
    this.credentials.set(b64url(id), credential);

    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(id.length);
    const attested = Buffer.concat([Buffer.alloc(16), idLength, id, Buffer.from(cosePublicKey)]);
    const authData = this.authenticatorData(overrides.rpId ?? credential.rpId, this.flags(overrides) | FLAG_ATTESTED_CREDENTIAL, overrides.counter ?? 0, attested);
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, never>>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", new Uint8Array(authData)],
      ])
    );
    return {
      id: b64url(id),
      rawId: b64url(id),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(this.clientData("webauthn.create", overrides.challenge ?? options.challenge, overrides.origin ?? this.origin)),
        attestationObject: b64url(attestationObject),
        transports: ["internal"],
      },
    };
  }

  /** navigator.credentials.get() with no allow list: answers with the passkey named, or the only one held. */
  get(options: PublicKeyCredentialRequestOptionsJSON, overrides: CeremonyOverrides = {}, credentialId?: string): AuthenticationResponseJSON {
    const credential = credentialId ? this.credentials.get(credentialId) : [...this.credentials.values()][0];
    if (!credential) throw new Error("the software authenticator holds no such passkey");
    credential.counter = overrides.counter ?? credential.counter + 1;

    const authData = this.authenticatorData(overrides.rpId ?? options.rpId ?? credential.rpId, this.flags(overrides), credential.counter);
    const clientDataJSON = this.clientData("webauthn.get", overrides.challenge ?? options.challenge, overrides.origin ?? this.origin);
    const signature = crypto.sign("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), credential.privateKey);
    if (overrides.tamperSignature) signature[signature.length - 1] ^= 0xff;
    return {
      id: b64url(credential.id),
      rawId: b64url(credential.id),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
        userHandle: credential.userHandle,
      },
    };
  }

  /** A second authenticator that claims the same passkey id but holds a different private key. */
  forgeCopyOf(credentialId: string): SoftAuthenticator {
    const original = this.credentials.get(credentialId);
    if (!original) throw new Error("the software authenticator holds no such passkey");
    const forged = new SoftAuthenticator(this.origin);
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    forged.credentials.set(credentialId, { ...original, privateKey });
    return forged;
  }
}
