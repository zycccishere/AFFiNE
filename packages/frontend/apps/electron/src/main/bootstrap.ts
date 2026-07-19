import { createRequire } from 'node:module';
import path from 'node:path';

import { app } from 'electron';

import type * as ConfigModule from './config';
import { loadLocalEnv, LOCAL_ENV_FILENAME, LocalEnvError } from './local-env';

const require = createRequire(import.meta.url);

// `index.ts` imports auth/config stores that capture userData paths during
// module evaluation. Resolve the internal-build override before loading either
// env.sh or any application module so every persistent subsystem uses one
// directory.
// oxlint-disable-next-line @typescript-eslint/no-var-requires -- the config must load after the userData override is available
const runtimeConfig = require('./config') as typeof ConfigModule;
const { buildType, overrideSession } = runtimeConfig;
if (overrideSession) {
  const appName = buildType === 'stable' ? 'AFFiNE' : `AFFiNE-${buildType}`;
  const userDataPath = path.join(app.getPath('appData'), appName);
  app.setPath('userData', userDataPath);
  app.setPath('sessionData', userDataPath);
}

const localEnvPath = path.join(app.getPath('userData'), LOCAL_ENV_FILENAME);

try {
  loadLocalEnv(localEnvPath);
} catch (error) {
  const code = error instanceof LocalEnvError ? error.code : 'unknown';
  // Do not log the file contents, parsed values, or the original error.
  console.warn(`[local-env] Local environment was not loaded (${code}).`);
}

// Custom AI configuration must be initialized here, before importing the app.
// It should capture the allowlisted values it needs and remove secrets from
// process.env before Electron creates renderer or utility child processes.
// oxlint-disable-next-line @typescript-eslint/no-var-requires
require('./local-ai/config');

// Keep this as a runtime require: index.ts imports configuration modules that
// read process.env while their modules are being evaluated.
// oxlint-disable-next-line @typescript-eslint/no-var-requires
require('./index');
