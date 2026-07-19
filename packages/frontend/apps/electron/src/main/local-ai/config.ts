import {
  LOCAL_AI_MODELS,
  LOCAL_AI_REASONING_EFFORTS,
  type LocalAIConfig,
  type LocalAIModel,
  type LocalAIReasoningEffort,
} from '../../shared/local-ai';

export const DEFAULT_LOCAL_AI_MODEL: LocalAIModel = 'gpt-5.6-luna';
export const DEFAULT_LOCAL_AI_REASONING_EFFORT = 'high' as const;

type LocalAIRuntimeConfig = LocalAIConfig & {
  apiKey: string;
  responsesUrl: string;
};

function isEnabled(value: string | undefined) {
  return value === '1' || value?.toLowerCase() === 'true';
}

function normalizeResponsesUrl(baseUrl: string) {
  const url = new URL(baseUrl);
  const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && loopback.has(url.hostname))
  ) {
    throw new Error(
      'Custom AI base URL must use HTTPS (HTTP is loopback-only).'
    );
  }
  if (url.username || url.password) {
    throw new Error('Custom AI base URL must not contain credentials.');
  }

  const pathname = url.pathname.replace(/\/+$/u, '');
  url.pathname = pathname.endsWith('/responses')
    ? pathname
    : `${pathname}/responses`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function modelFromEnvironment(value: string | undefined): LocalAIModel {
  return LOCAL_AI_MODELS.includes(value as LocalAIModel)
    ? (value as LocalAIModel)
    : DEFAULT_LOCAL_AI_MODEL;
}

function reasoningEffortFromEnvironment(
  value: string | undefined
): LocalAIReasoningEffort {
  return LOCAL_AI_REASONING_EFFORTS.includes(value as LocalAIReasoningEffort)
    ? (value as LocalAIReasoningEffort)
    : DEFAULT_LOCAL_AI_REASONING_EFFORT;
}

function captureRuntimeConfig(
  environment: NodeJS.ProcessEnv
): LocalAIRuntimeConfig {
  const apiKey = environment.AFFINE_CUSTOM_AI_API_KEY?.trim() ?? '';
  const baseUrl = environment.AFFINE_CUSTOM_AI_BASE_URL?.trim() ?? '';

  // Keep the provider secret out of Electron renderer/utility child process
  // environments. The main-process closure below is its only owner.
  delete environment.AFFINE_CUSTOM_AI_API_KEY;

  let responsesUrl = '';
  if (baseUrl) {
    try {
      responsesUrl = normalizeResponsesUrl(baseUrl);
    } catch {
      // Report an unconfigured provider to the renderer without exposing the
      // malformed environment value.
    }
  }

  return {
    enabled: isEnabled(environment.AFFINE_CUSTOM_AI_ENABLED),
    configured: !!apiKey && !!responsesUrl,
    apiKey,
    responsesUrl,
    defaultModel: modelFromEnvironment(environment.AFFINE_CUSTOM_AI_MODEL),
    defaultReasoningEffort: reasoningEffortFromEnvironment(
      environment.AFFINE_CUSTOM_AI_REASONING_EFFORT
    ),
    models: LOCAL_AI_MODELS,
    reasoningEfforts: LOCAL_AI_REASONING_EFFORTS,
  };
}

const runtimeConfig = captureRuntimeConfig(process.env);

export function getLocalAIConfig(): LocalAIConfig {
  const {
    apiKey: _apiKey,
    responsesUrl: _responsesUrl,
    ...publicConfig
  } = runtimeConfig;
  return publicConfig;
}

export function getLocalAIRuntimeConfig(): LocalAIRuntimeConfig {
  return runtimeConfig;
}

export const localAIConfigTestUtils = {
  captureRuntimeConfig,
  normalizeResponsesUrl,
};
