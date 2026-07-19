/**
 * @vitest-environment happy-dom
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { CopilotClient } from './copilot-client';
import { messageTransportTestUtils, textToText } from './message-transport';

const transportMocks = vi.hoisted(() => ({
  createLocalAITextStream: vi.fn(),
  createWorkspaceByokLocalLease: vi.fn(),
}));

vi.mock('./local-ai-transport', () => ({
  createLocalAITextStream: transportMocks.createLocalAITextStream,
  isLocalAIModel: (modelId: string | undefined) =>
    ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'].includes(modelId ?? ''),
}));

vi.mock('./byok-local-lease', () => ({
  createWorkspaceByokLocalLease: transportMocks.createWorkspaceByokLocalLease,
}));

function localStream(...chunks: string[]): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      yield* chunks;
    },
  };
}

function createClient() {
  return {
    createMessage: vi.fn().mockResolvedValue('cloud-message'),
    chatTextStream: vi.fn(),
  } as unknown as CopilotClient;
}

async function collect(stream: AsyncIterable<string>) {
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('BUILD_CONFIG', { isElectron: true });
});

describe('desktop-local transport metering isolation', () => {
  test('does not create a metered cloud message before a local stream', async () => {
    const client = createClient();
    transportMocks.createLocalAITextStream.mockResolvedValue(
      localStream('local-one', 'local-two')
    );

    const result = await collect(
      textToText({
        client,
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        content: 'hello',
        stream: true,
      }) as AsyncIterable<string>
    );

    expect(result).toEqual(['local-one', 'local-two']);
    expect(client.createMessage).not.toHaveBeenCalled();
    expect(client.chatTextStream).not.toHaveBeenCalled();
    expect(transportMocks.createWorkspaceByokLocalLease).not.toHaveBeenCalled();
  });

  test('does not create a metered cloud message for non-streaming local text', async () => {
    const client = createClient();
    transportMocks.createLocalAITextStream.mockResolvedValue(
      localStream('local-response')
    );

    const result = await textToText({
      client,
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      content: 'hello',
    });

    expect(result).toBe('local-response');
    expect(client.createMessage).not.toHaveBeenCalled();
    expect(client.chatTextStream).not.toHaveBeenCalled();
  });

  test('fails closed when selecting the local transport throws', async () => {
    const client = createClient();
    transportMocks.createLocalAITextStream.mockRejectedValue(
      new Error('local configuration failed')
    );

    await expect(
      collect(
        textToText({
          client,
          sessionId: 'session-1',
          workspaceId: 'workspace-1',
          content: 'hello',
          stream: true,
        }) as AsyncIterable<string>
      )
    ).rejects.toThrow('local configuration failed');
    expect(client.createMessage).not.toHaveBeenCalled();
    expect(client.chatTextStream).not.toHaveBeenCalled();
  });

  test('fails closed when a packaged local model has no local bridge', async () => {
    const client = createClient();
    transportMocks.createLocalAITextStream.mockResolvedValue(null);

    await expect(
      collect(
        textToText({
          client,
          sessionId: 'session-1',
          workspaceId: 'workspace-1',
          content: 'hello',
          modelId: 'gpt-5.6-luna',
          stream: true,
        }) as AsyncIterable<string>
      )
    ).rejects.toThrow('custom local AI transport is unavailable');
    expect(client.createMessage).not.toHaveBeenCalled();
    expect(client.chatTextStream).not.toHaveBeenCalled();
  });

  test('normalizes and sends direct image attachments to local AI only', async () => {
    const client = createClient();
    const image = 'data:image/png;base64,aGVsbG8=';
    transportMocks.createLocalAITextStream.mockResolvedValue(
      localStream('vision-response')
    );

    await expect(
      collect(
        textToText({
          client,
          sessionId: 'session-1',
          workspaceId: 'workspace-1',
          content: 'describe this',
          attachments: [image],
          modelId: 'gpt-5.6-luna',
          stream: true,
        }) as AsyncIterable<string>
      )
    ).resolves.toEqual(['vision-response']);
    expect(transportMocks.createLocalAITextStream).toHaveBeenCalledWith(
      expect.objectContaining({ imageAttachments: [image] })
    );
    expect(client.createMessage).not.toHaveBeenCalled();
    expect(client.chatTextStream).not.toHaveBeenCalled();
  });

  test('routes Blob and File attachments through the local image normalizer', async () => {
    const image = new File(['image-bytes'], 'photo.png', {
      type: 'image/png',
    });
    const normalized = 'data:image/jpeg;base64,aGVsbG8=';
    const normalize = vi.fn().mockResolvedValue(normalized);

    await expect(
      messageTransportTestUtils.prepareLocalImageAttachments([image], normalize)
    ).resolves.toEqual([normalized]);
    expect(normalize).toHaveBeenCalledWith(image);
  });

  test('rejects unsupported and oversized local image payloads', async () => {
    const image = 'data:image/png;base64,aGVsbG8=';
    await expect(
      messageTransportTestUtils.prepareLocalImageAttachments(
        Array.from({ length: 10 }, () => image)
      )
    ).rejects.toThrow('at most 9 images');
    await expect(
      messageTransportTestUtils.prepareLocalImageAttachments([
        'https://example.test/image.png',
      ])
    ).rejects.toThrow('only accepts JPEG, PNG, or WebP');

    const largeButIndividuallyValid = `data:image/jpeg;base64,${'a'.repeat(
      800_000
    )}`;
    await expect(
      messageTransportTestUtils.prepareLocalImageAttachments(
        Array.from({ length: 8 }, () => largeButIndividuallyValid)
      )
    ).rejects.toThrow('too large in total');
  });
});
