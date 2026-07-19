import { AIStarIcon } from '@blocksuite/affine/components/icons';
import { SlashMenuConfigExtension } from '@blocksuite/affine/widgets/slash-menu';

import { AIAppEvents } from '../provider';

export function AiSlashMenuConfigExtension() {
  return SlashMenuConfigExtension('ai', {
    items: [
      {
        name: 'Continue in AI Chat',
        icon: AIStarIcon,
        searchAlias: ['ai', 'chat'],
        action: ({ std }) => {
          AIAppEvents.requestOpenWithChat.next({
            host: std.host,
            autoSelect: true,
          });
        },
      },
    ],
  });
}
