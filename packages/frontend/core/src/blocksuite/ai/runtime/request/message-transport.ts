import type { AIToolsConfig } from '@affine/core/modules/ai-button';
import type {
  AIReasoningEffort,
  AIUpdateDocumentSafety,
} from '@affine/core/modules/ai-button/services/models';
import { partition } from 'lodash-es';

import { toTextStream } from '../../provider/event-source';
import { createWorkspaceByokLocalLease } from './byok-local-lease';
import { type CopilotClient, Endpoint } from './copilot-client';
import { createLocalAITextStream, isLocalAIModel } from './local-ai-transport';
import type { LocalWorkspaceToolExecutor } from './local-workspace-tools';

const TIMEOUT = 50000;
const MAX_LOCAL_IMAGE_COUNT = 9;
const MAX_LOCAL_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_LOCAL_SOURCE_IMAGE_TOTAL_BYTES = 60 * 1024 * 1024;
const MAX_LOCAL_IMAGE_DATA_URL_BYTES = 1536 * 1024;
const MAX_LOCAL_IMAGE_TOTAL_BYTES = 6 * 1024 * 1024;
const LOCAL_IMAGE_DATA_URL_PATTERN =
  /^data:image\/(?:jpeg|jpg|png|webp);base64,[a-zA-Z0-9+/]+={0,2}$/u;

export type TextToTextOptions = {
  client: CopilotClient;
  sessionId: string;
  workspaceId?: string;
  docId?: string;
  contextId?: string;
  content?: string;
  attachments?: (string | Blob | File)[];
  params?: Record<string, unknown>;
  timeout?: number;
  stream?: boolean;
  signal?: AbortSignal;
  retry?: boolean;
  localTurnId?: string;
  endpoint?: Endpoint;
  actionId?: string;
  actionVersion?: string;
  runId?: string;
  isRootSession?: boolean;
  reasoning?: boolean;
  reasoningEffort?: AIReasoningEffort;
  updateDocumentSafety?: AIUpdateDocumentSafety;
  modelId?: string;
  toolsConfig?: AIToolsConfig;
  promptName?: string;
  conversation?: Array<{
    role: 'user' | 'assistant';
    content: string;
  }>;
  localWorkspaceToolExecutor?: LocalWorkspaceToolExecutor;
};

export type ToImageOptions = TextToTextOptions & {
  seed?: string;
};

async function resizeImage(blob: Blob | File): Promise<Blob | null> {
  let src = '';
  try {
    src = URL.createObjectURL(blob);
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('The image took too long to decode.')),
        15_000
      );
      img.onload = () => {
        clearTimeout(timeout);
        resolve();
      };
      img.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('The image could not be decoded.'));
      };
      img.src = src;
    });
    if (!img.width || !img.height) return null;

    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1024 / img.width, 1024 / img.height);
    canvas.width = Math.max(1, Math.floor(img.width * scale));
    canvas.height = Math.max(1, Math.floor(img.height * scale));

    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return await new Promise(resolve =>
        canvas.toBlob(blob => resolve(blob), 'image/jpeg', 0.8)
      );
    }
  } catch (e) {
    console.error(e);
  } finally {
    if (src) URL.revokeObjectURL(src);
  }
  return null;
}

function readBlobAsDataURL(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('The image could not be encoded.'));
    };
    reader.onerror = () => reject(new Error('The image could not be read.'));
    reader.readAsDataURL(blob);
  });
}

function validateLocalImageDataURL(value: string) {
  if (!LOCAL_IMAGE_DATA_URL_PATTERN.test(value)) {
    throw new Error(
      'Custom local AI only accepts JPEG, PNG, or WebP image attachments.'
    );
  }
  if (value.length > MAX_LOCAL_IMAGE_DATA_URL_BYTES) {
    throw new Error(
      'An image is too large after compression for custom local AI.'
    );
  }
  return value;
}

async function normalizeLocalImageAttachment(attachment: string | Blob | File) {
  if (typeof attachment === 'string') {
    return validateLocalImageDataURL(attachment);
  }
  if (!attachment.type.startsWith('image/')) {
    throw new Error('Custom local AI only accepts image attachments.');
  }
  const resized = await resizeImage(attachment);
  if (!resized) {
    throw new Error('An attached image could not be decoded or compressed.');
  }
  return validateLocalImageDataURL(await readBlobAsDataURL(resized));
}

async function prepareLocalImageAttachments(
  attachments: (string | Blob | File)[] | undefined,
  normalize: (
    attachment: string | Blob | File
  ) => Promise<string> = normalizeLocalImageAttachment
) {
  if (!attachments?.length) return [];
  if (attachments.length > MAX_LOCAL_IMAGE_COUNT) {
    throw new Error(
      `Custom local AI accepts at most ${MAX_LOCAL_IMAGE_COUNT} images per message.`
    );
  }
  let totalSourceBytes = 0;
  for (const attachment of attachments) {
    if (typeof attachment === 'string') continue;
    if (attachment.size > MAX_LOCAL_SOURCE_IMAGE_BYTES) {
      throw new Error(
        'An image is too large to decode safely for custom local AI.'
      );
    }
    totalSourceBytes += attachment.size;
    if (totalSourceBytes > MAX_LOCAL_SOURCE_IMAGE_TOTAL_BYTES) {
      throw new Error(
        'The source images are too large in total for custom local AI.'
      );
    }
  }

  // Process sequentially to avoid decoding up to nine full-resolution images
  // into memory at the same time.
  const images: string[] = [];
  let totalBytes = 0;
  for (const attachment of attachments) {
    const image = await normalize(attachment);
    const validated = validateLocalImageDataURL(image);
    totalBytes += validated.length;
    if (totalBytes > MAX_LOCAL_IMAGE_TOTAL_BYTES) {
      throw new Error(
        'The attached images are too large in total for custom local AI.'
      );
    }
    images.push(validated);
  }
  return images;
}

export const messageTransportTestUtils = {
  prepareLocalImageAttachments,
};

interface CreateMessageOptions {
  client: CopilotClient;
  sessionId: string;
  content?: string;
  attachments?: (string | Blob | File)[];
  params?: Record<string, unknown>;
  timeout?: number;
  signal?: AbortSignal;
}

async function createMessage({
  client,
  sessionId,
  content,
  attachments,
  params,
  timeout,
  signal,
}: CreateMessageOptions): Promise<string> {
  const hasAttachments = attachments && attachments.length > 0;
  const options: Parameters<CopilotClient['createMessage']>[0] = {
    sessionId,
    content,
    params: params as Parameters<CopilotClient['createMessage']>[0]['params'],
  };

  if (hasAttachments) {
    const [stringAttachments, blobs] = partition(
      attachments,
      attachment => typeof attachment === 'string'
    ) as [string[], (Blob | File)[]];
    options.attachments = stringAttachments;
    options.blobs = (
      await Promise.all(
        blobs.map(resizeImage).map(async blob => {
          const file = await blob;
          if (!file) return null;
          return new File([file], sessionId, {
            type: file.type,
          });
        })
      )
    ).filter(Boolean) as File[];
  }

  return await client.createMessage(options, { timeout, signal });
}

export function textToText({
  client,
  sessionId,
  workspaceId,
  docId,
  contextId,
  content,
  attachments,
  params,
  stream,
  signal,
  timeout = TIMEOUT,
  retry = false,
  localTurnId,
  endpoint = Endpoint.StreamObject,
  actionId,
  actionVersion,
  runId,
  reasoning,
  reasoningEffort,
  updateDocumentSafety,
  modelId,
  toolsConfig,
  promptName,
  conversation,
  localWorkspaceToolExecutor,
}: TextToTextOptions) {
  let messageId: string | undefined;
  const localModelRequired =
    BUILD_CONFIG.isElectron &&
    (modelId === undefined || isLocalAIModel(modelId));

  const selectLocalStream = async () => {
    if (endpoint === Endpoint.Action) {
      if (localModelRequired) {
        throw new Error(
          'This AFFiNE action is not supported by the custom local AI transport.'
        );
      }
      return null;
    }
    if (attachments?.length && !localModelRequired) {
      return null;
    }
    const imageAttachments = localModelRequired
      ? await prepareLocalImageAttachments(attachments)
      : [];

    const localStream = await createLocalAITextStream({
      client,
      workspaceId,
      docId,
      sessionId,
      messageId,
      localTurnId,
      retry,
      contextId,
      content,
      conversation,
      imageAttachments,
      modelId,
      reasoningEffort,
      updateDocumentSafety,
      promptName,
      params,
      signal,
      toolsConfig,
      localWorkspaceToolExecutor,
    });
    if (!localStream && localModelRequired) {
      throw new Error(
        'The custom local AI transport is unavailable. Check the desktop env.sh configuration.'
      );
    }
    return localStream;
  };

  if (stream) {
    return {
      [Symbol.asyncIterator]: async function* () {
        if (signal?.aborted) {
          return;
        }
        const localStream = await selectLocalStream();
        if (localStream) {
          yield* localStream;
          return;
        }
        // A cloud message is part of AFFiNE AI's metered inference path. Only
        // create it after the desktop-local transport has explicitly declined
        // the request; otherwise a configured local model can be blocked by
        // the AFFiNE AI usage cap before it ever starts.
        if (!retry) {
          messageId = await createMessage({
            client,
            sessionId,
            content,
            attachments,
            params,
            timeout,
            signal,
          });
        }
        if (signal?.aborted) {
          return;
        }
        const byokLeaseId = await createWorkspaceByokLocalLease(
          client,
          workspaceId
        );
        if (signal?.aborted) {
          return;
        }
        const eventSource = client.chatTextStream(
          {
            sessionId,
            messageId,
            reasoning,
            modelId,
            toolsConfig,
            actionId,
            actionVersion,
            runId,
            retry,
            byokLeaseId,
          },
          endpoint
        );

        let onAbort: (() => void) | undefined;
        try {
          if (signal) {
            if (signal.aborted) {
              eventSource.close();
              return;
            }
            onAbort = () => {
              eventSource.close();
            };
            signal.addEventListener('abort', onAbort, { once: true });
          }

          for await (const event of toTextStream(eventSource, {
            timeout,
            signal,
          })) {
            if (event.type === 'message') {
              yield event.data;
            }
          }
        } finally {
          eventSource.close();
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
        }
      },
    };
  } else {
    return (async function () {
      if (signal?.aborted) {
        return '';
      }
      const localStream = await selectLocalStream();
      if (localStream) {
        const messages: string[] = [];
        for await (const event of localStream) {
          messages.push(event);
        }
        return messages.join('');
      }
      if (!retry) {
        messageId = await createMessage({
          client,
          sessionId,
          content,
          attachments,
          params,
          timeout,
          signal,
        });
      }
      if (signal?.aborted) {
        return '';
      }
      const byokLeaseId = await createWorkspaceByokLocalLease(
        client,
        workspaceId
      );
      if (signal?.aborted) {
        return '';
      }
      const eventSource = client.chatTextStream(
        {
          sessionId,
          messageId,
          reasoning,
          modelId,
          toolsConfig,
          actionId,
          actionVersion,
          runId,
          retry,
          byokLeaseId,
        },
        endpoint
      );

      let onAbort: (() => void) | undefined;
      try {
        if (signal) {
          if (signal.aborted) {
            eventSource.close();
            return '';
          }
          onAbort = () => {
            eventSource.close();
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const messages: string[] = [];
        for await (const event of toTextStream(eventSource, {
          timeout,
          signal,
        })) {
          if (event.type === 'message') {
            messages.push(event.data);
          }
        }

        return messages.join('');
      } finally {
        eventSource.close();
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      }
    })();
  }
}

export function toImage({
  content,
  sessionId,
  workspaceId,
  attachments,
  params,
  seed,
  signal,
  timeout = TIMEOUT,
  retry = false,
  endpoint,
  actionId,
  actionVersion,
  runId,
  client,
}: ToImageOptions) {
  let messageId: string | undefined;
  return {
    [Symbol.asyncIterator]: async function* () {
      if (!retry) {
        messageId = await createMessage({
          client,
          sessionId,
          content,
          attachments,
          params,
          timeout,
          signal,
        });
      }
      if (signal?.aborted) {
        return;
      }
      const byokLeaseId = await createWorkspaceByokLocalLease(
        client,
        workspaceId
      );
      if (signal?.aborted) {
        return;
      }
      const eventSource =
        endpoint === Endpoint.Action
          ? client.chatTextStream(
              {
                sessionId,
                messageId,
                actionId,
                actionVersion,
                runId,
                retry,
                byokLeaseId,
              },
              Endpoint.Action
            )
          : client.imagesStream(
              sessionId,
              messageId,
              seed,
              endpoint,
              byokLeaseId
            );

      for await (const event of toTextStream(eventSource, {
        timeout,
        signal,
      })) {
        if (event.type === 'attachment') {
          yield event.data;
        }
      }
    },
  };
}
