import {
  createUserChatConfig,
  toAiOrchestratorConfig,
  type AiRuntimeConfig,
  type UserChatConfig,
} from "./aiConfig";
import { AiOrchestrator } from "./aiOrchestrator";
import type { AiMetrics } from "./aiMetrics";
import { AiRunCancellationRegistry } from "./aiRunCancellationRegistry";
import { OpenAiCompatibleProvider } from "./openAiCompatibleProvider";
import type { AiQuotaStore } from "./postgresAiQuotaStore";
import type { AiRunStore } from "./postgresAiRunStore";
import type { UserAiSettingsStore } from "./postgresUserAiSettingsStore";
import type { AiAdmissionLimiter } from "./redisAiAdmissionLimiter";

export interface UserChatServices {
  config: UserChatConfig;
  orchestrator: AiOrchestrator;
  provider: OpenAiCompatibleProvider;
}

export interface UserChatServiceDependencies {
  admissionLimiter: AiAdmissionLimiter | null;
  cancellationRegistry: AiRunCancellationRegistry;
  metrics: AiMetrics;
  production: boolean;
  quotaStore: Pick<AiQuotaStore, "reserve" | "settle">;
  runStore: AiRunStore;
  runtimeConfig: AiRuntimeConfig;
  settingsStore: UserAiSettingsStore;
}

export async function createUserChatServices(
  dependencies: UserChatServiceDependencies,
  userId: string,
): Promise<UserChatServices | null> {
  if (!dependencies.runtimeConfig.enabled || !dependencies.admissionLimiter) {
    return null;
  }

  const settings = await dependencies.settingsStore.getDecrypted(userId);
  if (!settings) return null;
  const config = createUserChatConfig(settings, dependencies.runtimeConfig, dependencies.production);
  if (!config) return null;

  const provider = new OpenAiCompatibleProvider({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    chatModel: config.chatModel,
    requestTimeoutMs: config.requestTimeoutMs,
  });
  return {
    config,
    orchestrator: new AiOrchestrator({
      admission: dependencies.admissionLimiter,
      cancellationRegistry: dependencies.cancellationRegistry,
      config: toAiOrchestratorConfig(config),
      metrics: dependencies.metrics,
      provider,
      quota: dependencies.quotaStore,
      runStore: dependencies.runStore,
    }),
    provider,
  };
}
