import { expect, test } from 'vitest';

import { WindowActivationGate } from '../../src/main/windows-manager/activation-gate';

test('initial activation leaves visibility to launch while explicit and later activations restore', () => {
  const gate = new WindowActivationGate();

  expect(gate.shouldRestoreWindow()).toBe(false);
  expect(gate.shouldRestoreWindow()).toBe(true);

  gate.markInitialStartupComplete();

  expect(gate.shouldRestoreWindow()).toBe(true);
  expect(gate.shouldRestoreWindow()).toBe(true);
});
