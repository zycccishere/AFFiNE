import type { LocalAIEvent } from '../../shared/local-ai';
import { targetedMainEvent } from '../type';
import { onLocalAIEvent } from './runtime';

export const localAIEvents = {
  onEvent: targetedMainEvent<[LocalAIEvent]>(fn => onLocalAIEvent(fn)),
};
