import type { Pool, QueryResultRow } from "pg";
import {
  type EncryptedUserAiSettingsCredential,
  UserAiSettingsCipher,
} from "./userAiSettingsCipher";

export interface UserAiSettings {
  chatBaseUrl: string;
  chatModel: string;
  createdAt: number;
  credentialConfigured: boolean;
  credentialHint: string | null;
  enabled: boolean;
  updatedAt: number;
}

export interface DecryptedUserAiSettings extends UserAiSettings {
  apiKey: string;
}

export interface SaveUserAiSettingsInput {
  apiKey?: string;
  chatBaseUrl: string;
  chatModel: string;
  enabled: boolean;
  now?: number;
  userId: string;
}

export interface UserAiSettingsStore {
  clear(userId: string): Promise<void>;
  get(userId: string): Promise<UserAiSettings | null>;
  getDecrypted(userId: string): Promise<DecryptedUserAiSettings | null>;
  save(input: SaveUserAiSettingsInput): Promise<UserAiSettings>;
}

export class PostgresUserAiSettingsStore implements UserAiSettingsStore {
  constructor(
    private readonly pool: Pool,
    private readonly cipher: UserAiSettingsCipher,
    private readonly now: () => number = Date.now,
  ) {}

  async get(userId: string) {
    const result = await this.pool.query(
      `SELECT user_id, enabled, chat_base_url, chat_model, api_key_ciphertext,
              api_key_last_four, created_at, updated_at
       FROM user_ai_settings
       WHERE user_id = $1`,
      [userId],
    );
    return result.rows[0] ? mapSettings(result.rows[0]) : null;
  }

  async getDecrypted(userId: string) {
    const result = await this.pool.query(
      `SELECT user_id, enabled, chat_base_url, chat_model, api_key_ciphertext,
              api_key_iv, api_key_tag, encryption_version, api_key_last_four,
              created_at, updated_at
       FROM user_ai_settings
       WHERE user_id = $1`,
      [userId],
    );
    const row = result.rows[0];
    if (!row || row.api_key_ciphertext === null) return null;

    const settings = mapSettings(row);
    if (!settings.credentialConfigured) {
      throw new Error("invalid_user_ai_settings_credential");
    }

    return {
      ...settings,
      apiKey: this.cipher.decrypt(envelopeFromRow(row), userId),
    };
  }

  async save(input: SaveUserAiSettingsInput) {
    assertSaveInput(input);
    const encryptedCredential = input.apiKey === undefined
      ? null
      : this.cipher.encrypt(input.apiKey, input.userId);
    const lastFour = input.apiKey === undefined ? null : input.apiKey.slice(-4);
    const now = input.now ?? this.now();
    const result = await this.pool.query(
      `INSERT INTO user_ai_settings (
         user_id, enabled, chat_base_url, chat_model,
         api_key_ciphertext, api_key_iv, api_key_tag, encryption_version,
         api_key_last_four, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
       ON CONFLICT (user_id) DO UPDATE
       SET enabled = EXCLUDED.enabled,
           chat_base_url = EXCLUDED.chat_base_url,
           chat_model = EXCLUDED.chat_model,
           api_key_ciphertext = COALESCE(
             EXCLUDED.api_key_ciphertext, user_ai_settings.api_key_ciphertext
           ),
           api_key_iv = COALESCE(EXCLUDED.api_key_iv, user_ai_settings.api_key_iv),
           api_key_tag = COALESCE(EXCLUDED.api_key_tag, user_ai_settings.api_key_tag),
           encryption_version = COALESCE(
             EXCLUDED.encryption_version, user_ai_settings.encryption_version
           ),
           api_key_last_four = COALESCE(
             EXCLUDED.api_key_last_four, user_ai_settings.api_key_last_four
           ),
           updated_at = EXCLUDED.updated_at
       RETURNING user_id, enabled, chat_base_url, chat_model, api_key_ciphertext,
                 api_key_last_four, created_at, updated_at`,
      [
        input.userId,
        input.enabled,
        input.chatBaseUrl,
        input.chatModel,
        encryptedCredential?.ciphertext ?? null,
        encryptedCredential?.iv ?? null,
        encryptedCredential?.tag ?? null,
        encryptedCredential?.v ?? null,
        lastFour,
        now,
      ],
    );
    if (!result.rows[0]) throw new Error("Unable to save user AI settings");
    return mapSettings(result.rows[0]);
  }

  async clear(userId: string) {
    await this.pool.query("DELETE FROM user_ai_settings WHERE user_id = $1", [userId]);
  }
}

function assertSaveInput(input: SaveUserAiSettingsInput) {
  if (!input.userId) throw new Error("User AI settings user ID is required");
  if (typeof input.enabled !== "boolean") {
    throw new TypeError("User AI settings enabled must be a boolean");
  }
  if (typeof input.chatBaseUrl !== "string" || typeof input.chatModel !== "string") {
    throw new TypeError("User AI settings fields must be strings");
  }
  if (input.apiKey !== undefined && !input.apiKey) {
    throw new Error("User AI settings credential cannot be empty");
  }
}

function mapSettings(row: QueryResultRow): UserAiSettings {
  const credentialConfigured = row.api_key_ciphertext !== null;
  return {
    chatBaseUrl: String(row.chat_base_url),
    chatModel: String(row.chat_model),
    createdAt: Number(row.created_at),
    credentialConfigured,
    credentialHint: credentialConfigured ? String(row.api_key_last_four) : null,
    enabled: Boolean(row.enabled),
    updatedAt: Number(row.updated_at),
  };
}

function envelopeFromRow(row: QueryResultRow): EncryptedUserAiSettingsCredential {
  if (
    row.api_key_ciphertext === null
    || row.api_key_iv === null
    || row.api_key_tag === null
    || Number(row.encryption_version) !== 1
  ) {
    throw new Error("invalid_user_ai_settings_credential");
  }
  return {
    ciphertext: String(row.api_key_ciphertext),
    iv: String(row.api_key_iv),
    tag: String(row.api_key_tag),
    v: 1,
  };
}
