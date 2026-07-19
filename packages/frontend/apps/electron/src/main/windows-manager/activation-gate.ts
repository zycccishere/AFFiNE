/**
 * macOS emits `activate` as part of the initial application launch as well as
 * for later Dock activations. The initial event must not override
 * `startMinimized`; visibility for that launch belongs to launch().
 */
export class WindowActivationGate {
  #initialStartupComplete = false;
  #sawInitialActivation = false;

  markInitialStartupComplete() {
    this.#initialStartupComplete = true;
  }

  shouldRestoreWindow() {
    if (this.#initialStartupComplete) return true;
    if (!this.#sawInitialActivation) {
      this.#sawInitialActivation = true;
      return false;
    }
    // A later activation while startup is still running represents an
    // explicit user request. The caller waits on the startup barrier before
    // restoring, so it cannot race renderer initialization.
    return true;
  }
}
