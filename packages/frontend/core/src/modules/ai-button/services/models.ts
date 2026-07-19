import { getPromptModelsQuery, SubscriptionStatus } from '@affine/graphql';
import {
  createSignalFromObservable,
  type Signal,
} from '@blocksuite/affine/shared/utils';
import { signal } from '@preact/signals-core';
import { LiveData, Service } from '@toeverything/infra';
import { map } from 'rxjs';

import type { GraphQLService, SubscriptionService } from '../../cloud';
import type { GlobalStateService } from '../../storage';

const AI_MODEL_ID_KEY = 'AIModelId';
const AI_REASONING_EFFORT_KEY = 'AIReasoningEffort';
const AI_UPDATE_DOCUMENT_SAFETY_KEY = 'AIUpdateDocumentSafety';

export const LOCAL_AI_MODEL_IDS = [
  'gpt-5.6-luna',
  'gpt-5.6-terra',
  'gpt-5.6-sol',
] as const;

export const AI_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export const AI_UPDATE_DOCUMENT_SAFETY_LEVELS = [
  'strict',
  'compatible',
  'unrestricted',
] as const;

export type LocalAIModelId = (typeof LOCAL_AI_MODEL_IDS)[number];
export type AIReasoningEffort = (typeof AI_REASONING_EFFORTS)[number];
export type AIUpdateDocumentSafety =
  (typeof AI_UPDATE_DOCUMENT_SAFETY_LEVELS)[number];

export const DEFAULT_LOCAL_AI_MODEL_ID: LocalAIModelId = 'gpt-5.6-luna';
export const DEFAULT_AI_REASONING_EFFORT: AIReasoningEffort = 'high';
export const DEFAULT_AI_UPDATE_DOCUMENT_SAFETY: AIUpdateDocumentSafety =
  'strict';

function isElectronBuild() {
  // BUILD_CONFIG is replaced at compile time per property; it is not a real
  // runtime global. Guarding it with `typeof BUILD_CONFIG` therefore makes
  // packaged Electron builds incorrectly take the web path.
  return BUILD_CONFIG.isElectron;
}

function isLocalAIModelId(
  modelId: string | undefined
): modelId is LocalAIModelId {
  return LOCAL_AI_MODEL_IDS.some(id => id === modelId);
}

function normalizeModelId(modelId: string | undefined) {
  if (!isElectronBuild()) {
    return modelId;
  }
  return isLocalAIModelId(modelId) ? modelId : DEFAULT_LOCAL_AI_MODEL_ID;
}

function normalizeReasoningEffort(
  effort: AIReasoningEffort | 'light' | 'extrahigh' | undefined
): AIReasoningEffort | undefined {
  if (!isElectronBuild()) {
    return undefined;
  }
  if (effort === undefined) {
    return DEFAULT_AI_REASONING_EFFORT;
  }
  if (effort === 'light') return 'low';
  if (effort === 'extrahigh') return 'xhigh';
  return AI_REASONING_EFFORTS.some(value => value === effort)
    ? effort
    : DEFAULT_AI_REASONING_EFFORT;
}

function normalizeUpdateDocumentSafety(
  safety: AIUpdateDocumentSafety | undefined
): AIUpdateDocumentSafety | undefined {
  if (!isElectronBuild()) {
    return undefined;
  }
  return AI_UPDATE_DOCUMENT_SAFETY_LEVELS.some(value => value === safety)
    ? safety
    : DEFAULT_AI_UPDATE_DOCUMENT_SAFETY;
}

const LOCAL_AI_MODELS: AIModel[] = [
  {
    name: 'GPT-5.6 Luna',
    id: 'gpt-5.6-luna',
    version: 'GPT-5.6',
    category: 'Luna',
    isPro: false,
    isDefault: true,
    isLocal: true,
  },
  {
    name: 'GPT-5.6 Terra',
    id: 'gpt-5.6-terra',
    version: 'GPT-5.6',
    category: 'Terra',
    isPro: false,
    isDefault: false,
    isLocal: true,
  },
  {
    name: 'GPT-5.6 Sol',
    id: 'gpt-5.6-sol',
    version: 'GPT-5.6',
    category: 'Sol',
    isPro: false,
    isDefault: false,
    isLocal: true,
  },
];

export interface AIModel {
  name: string;
  id: string;
  version: string;
  category: string;
  isPro: boolean;
  isDefault: boolean;
  isLocal?: boolean;
}

export class AIModelService extends Service {
  modelId: Signal<string | undefined>;

  reasoningEffort: Signal<AIReasoningEffort | undefined>;

  updateDocumentSafety: Signal<AIUpdateDocumentSafety | undefined>;

  models: Signal<AIModel[]> = signal([]);

  private readonly modelId$ = LiveData.from(
    this.globalStateService.globalState
      .watch<string>(AI_MODEL_ID_KEY)
      .pipe(map(normalizeModelId)),
    normalizeModelId(
      this.globalStateService.globalState.get<string>(AI_MODEL_ID_KEY)
    )
  );

  private readonly reasoningEffort$ = LiveData.from(
    this.globalStateService.globalState
      .watch<AIReasoningEffort>(AI_REASONING_EFFORT_KEY)
      .pipe(map(normalizeReasoningEffort)),
    normalizeReasoningEffort(
      this.globalStateService.globalState.get<AIReasoningEffort>(
        AI_REASONING_EFFORT_KEY
      )
    )
  );

  private readonly updateDocumentSafety$ = LiveData.from(
    this.globalStateService.globalState
      .watch<AIUpdateDocumentSafety>(AI_UPDATE_DOCUMENT_SAFETY_KEY)
      .pipe(map(normalizeUpdateDocumentSafety)),
    normalizeUpdateDocumentSafety(
      this.globalStateService.globalState.get<AIUpdateDocumentSafety>(
        AI_UPDATE_DOCUMENT_SAFETY_KEY
      )
    )
  );

  constructor(
    private readonly globalStateService: GlobalStateService,
    private readonly gqlService: GraphQLService,
    private readonly subscriptionService: SubscriptionService
  ) {
    super();

    const { signal: modelId, cleanup } = createSignalFromObservable<
      string | undefined
    >(this.modelId$, undefined);
    this.modelId = modelId;
    this.disposables.push(cleanup);

    const { signal: reasoningEffort, cleanup: reasoningEffortCleanup } =
      createSignalFromObservable<AIReasoningEffort | undefined>(
        this.reasoningEffort$,
        normalizeReasoningEffort(
          this.globalStateService.globalState.get<AIReasoningEffort>(
            AI_REASONING_EFFORT_KEY
          )
        )
      );
    this.reasoningEffort = reasoningEffort;
    this.disposables.push(reasoningEffortCleanup);

    const {
      signal: updateDocumentSafety,
      cleanup: updateDocumentSafetyCleanup,
    } = createSignalFromObservable<AIUpdateDocumentSafety | undefined>(
      this.updateDocumentSafety$,
      normalizeUpdateDocumentSafety(
        this.globalStateService.globalState.get<AIUpdateDocumentSafety>(
          AI_UPDATE_DOCUMENT_SAFETY_KEY
        )
      )
    );
    this.updateDocumentSafety = updateDocumentSafety;
    this.disposables.push(updateDocumentSafetyCleanup);

    this.init().catch(err => {
      console.error(err);
    });
  }

  resetModel = () => {
    this.globalStateService.globalState.set(
      AI_MODEL_ID_KEY,
      isElectronBuild() ? DEFAULT_LOCAL_AI_MODEL_ID : undefined
    );
  };

  setModel = (modelId: string) => {
    if (isElectronBuild() && !isLocalAIModelId(modelId)) {
      return;
    }
    const isSubscribed =
      this.subscriptionService.subscription.ai$.value?.status ===
      SubscriptionStatus.Active;
    const model = this.models.value.find(model => model.id === modelId);
    if (!isSubscribed && model?.isPro) {
      return;
    }
    this.globalStateService.globalState.set(AI_MODEL_ID_KEY, modelId);
  };

  setReasoningEffort = (reasoningEffort: AIReasoningEffort) => {
    if (
      !isElectronBuild() ||
      !AI_REASONING_EFFORTS.some(value => value === reasoningEffort)
    ) {
      return;
    }
    this.globalStateService.globalState.set(
      AI_REASONING_EFFORT_KEY,
      reasoningEffort
    );
  };

  setUpdateDocumentSafety = (safety: AIUpdateDocumentSafety) => {
    if (
      !isElectronBuild() ||
      !AI_UPDATE_DOCUMENT_SAFETY_LEVELS.some(value => value === safety)
    ) {
      return;
    }
    this.globalStateService.globalState.set(
      AI_UPDATE_DOCUMENT_SAFETY_KEY,
      safety
    );
  };

  private readonly init = async () => {
    await this.initModels();

    // subscribe to ai purchase status
    const sub = this.subscriptionService.subscription.ai$.subscribe(
      subscription => {
        const isSubscribed = subscription?.status === SubscriptionStatus.Active;
        const model = this.models.value.find(
          model => model.id === this.modelId.value
        );
        if (!isSubscribed && model?.isPro) {
          this.resetModel();
        }
      }
    );
    this.disposables.push(() => sub.unsubscribe());
  };

  private readonly initModels = async (prompt?: string) => {
    if (isElectronBuild()) {
      this.models.value = LOCAL_AI_MODELS;
      return;
    }

    const promptName = prompt || 'Chat With AFFiNE AI';
    const models = await this.getModelsByPrompt(promptName);
    if (models) {
      const { defaultModel, optionalModels, proModels } = models;
      this.models.value = optionalModels.map(model => {
        const [category] = model.name.split(' ');
        const version = model.name.slice(category.length + 1);
        return {
          name: model.name,
          id: model.id,
          version,
          category,
          isPro: proModels.some(proModel => proModel.id === model.id),
          isDefault: model.id === defaultModel,
        };
      });
    }
  };

  private readonly getModelsByPrompt = async (promptName: string) => {
    return this.gqlService
      .gql({
        query: getPromptModelsQuery,
        variables: { promptName },
      })
      .then(res => res.currentUser?.copilot?.models);
  };
}
