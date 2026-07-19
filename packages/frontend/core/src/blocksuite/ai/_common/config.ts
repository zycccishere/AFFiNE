import { CommentIcon } from '@blocksuite/icons/lit';

import type { AIItemGroupConfig } from '../components/ai-item/types';
import { AIAppEvents } from '../provider';
import { getAIPanelWidget } from '../utils/ai-widgets';
import { getEdgelessCopilotWidget } from '../utils/get-edgeless-copilot-widget';

const continueInAIChatGroup: AIItemGroupConfig = {
  items: [
    {
      name: 'Continue in AI Chat',
      testId: 'action-continue-with-ai',
      icon: CommentIcon(),
      showWhen: () => true,
      handler: host => {
        AIAppEvents.requestOpenWithChat.next({
          host,
          autoSelect: true,
        });
        getEdgelessCopilotWidget(host).hideCopilotPanel();
        getAIPanelWidget(host).hide();
      },
    },
  ],
};

/**
 * AI presets intentionally expose a single operation: attach the current
 * selection to the agent chat. Editing and generation are handled by the
 * agent instead of separate one-shot action prompts.
 */
export const pageAIGroups: AIItemGroupConfig[] = [continueInAIChatGroup];

export function buildAIImageItemGroups(): AIItemGroupConfig[] {
  return pageAIGroups;
}

export function buildAICodeItemGroups(): AIItemGroupConfig[] {
  return pageAIGroups;
}
