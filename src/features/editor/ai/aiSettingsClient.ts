export interface PersonalAiSettings {
  chatBaseUrl: string;
  chatModel: string;
  credentialConfigured: boolean;
  credentialHint: string | null;
  embeddingAvailable: boolean;
  enabled: boolean;
  limits: {
    dailyTokensPerUser: number;
    dailyTokensPerWorkspace: number;
    maxInputChars: number;
    maxOutputTokens: number;
  };
}

export interface SavePersonalAiSettingsInput {
  apiKey?: string;
  chatBaseUrl: string;
  chatModel: string;
  enabled: boolean;
}

export async function loadPersonalAiSettings() {
  const response = await fetch("/api/ai/settings", {
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  return parseResponse<PersonalAiSettings>(response);
}

export async function savePersonalAiSettings(input: SavePersonalAiSettingsInput) {
  const response = await fetch("/api/ai/settings", {
    body: JSON.stringify(input),
    headers: { "Content-Type": "application/json" },
    method: "PUT",
  });
  return parseResponse<PersonalAiSettings>(response);
}

export async function clearPersonalAiSettings() {
  const response = await fetch("/api/ai/settings", { method: "DELETE" });
  if (!response.ok) throw await requestError(response);
}

export async function discoverPersonalAiModels(input: {
  apiKey?: string;
  chatBaseUrl: string;
}) {
  const response = await fetch("/api/ai/settings/models", {
    body: JSON.stringify(input),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  return parseResponse<{ models: string[] }>(response);
}

async function parseResponse<T>(response: Response): Promise<T> {
  if (!response.ok) throw await requestError(response);
  return response.json() as Promise<T>;
}

async function requestError(response: Response) {
  const payload = await response.json().catch(() => null) as { error?: unknown } | null;
  return new Error(typeof payload?.error === "string" ? payload.error : "Request failed");
}
