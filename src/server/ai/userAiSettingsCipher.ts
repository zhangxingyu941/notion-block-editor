import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const CIPHER_CONTEXT = "nexus-user-ai-settings-v1";
const IV_LENGTH = 12;
const KEY_LENGTH = 32;
const TAG_LENGTH = 16;

export interface EncryptedUserAiSettingsCredential {
  ciphertext: string;
  iv: string;
  tag: string;
  v: 1;
}

export class UserAiSettingsCipher {
  private readonly key: Buffer;

  constructor(secret: string) {
    if (Buffer.byteLength(secret, "utf8") < KEY_LENGTH) {
      throw new TypeError("User AI settings secret must be at least 32 UTF-8 bytes");
    }

    this.key = Buffer.from(hkdfSync(
      "sha256",
      Buffer.from(secret, "utf8"),
      Buffer.alloc(0),
      Buffer.from(CIPHER_CONTEXT, "utf8"),
      KEY_LENGTH,
    ));
  }

  encrypt(
    plaintext: string,
    userId: string,
  ): EncryptedUserAiSettingsCredential {
    if (!plaintext) throw new Error("User AI settings credential cannot be empty");

    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    cipher.setAAD(contextBytes(userId, 1));
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, "utf8"),
      cipher.final(),
    ]);

    return {
      ciphertext: ciphertext.toString("base64url"),
      iv: iv.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
      v: 1,
    };
  }

  decrypt(
    envelope: EncryptedUserAiSettingsCredential,
    userId: string,
  ): string {
    try {
      if (!isEnvelope(envelope)) throw new Error("Invalid envelope");

      const iv = decodeBase64url(envelope.iv);
      const tag = decodeBase64url(envelope.tag);
      const ciphertext = decodeBase64url(envelope.ciphertext);
      if (iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
        throw new Error("Invalid envelope lengths");
      }

      const decipher = createDecipheriv(ALGORITHM, this.key, iv);
      decipher.setAAD(contextBytes(userId, envelope.v));
      decipher.setAuthTag(tag);
      return Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      throw new Error("invalid_user_ai_settings_credential");
    }
  }
}

function contextBytes(userId: string, version: 1) {
  if (!userId) throw new Error("Invalid user AI settings context");
  return Buffer.from(userId + "\0" + version, "utf8");
}

function decodeBase64url(value: string) {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new Error("Invalid base64url");
  }

  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    throw new Error("Invalid base64url");
  }
  return decoded;
}

function isEnvelope(value: EncryptedUserAiSettingsCredential): boolean {
  return value.v === 1
    && typeof value.iv === "string"
    && typeof value.tag === "string"
    && typeof value.ciphertext === "string";
}
