export type MainEventRegister = (...args: any[]) => () => void;

export type TargetedMainEventRegister<Args extends unknown[] = unknown[]> = {
  readonly delivery: 'targeted';
  readonly register: (
    emit: (target: Electron.WebContents, ...args: Args) => void
  ) => () => void;
};

/**
 * Registers an event whose payload must only be delivered to one renderer.
 *
 * The explicit descriptor prevents sensitive events from entering the normal
 * broadcast path and relying on renderer-side filtering for isolation.
 */
export function targetedMainEvent<Args extends unknown[]>(
  register: TargetedMainEventRegister<Args>['register']
): TargetedMainEventRegister<Args> {
  return { delivery: 'targeted', register };
}

export function isTargetedMainEventRegister(
  value: unknown
): value is TargetedMainEventRegister {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as TargetedMainEventRegister).delivery === 'targeted' &&
    typeof (value as TargetedMainEventRegister).register === 'function'
  );
}

export type IsomorphicHandler = (
  e: Electron.IpcMainInvokeEvent,
  ...args: any[]
) => Promise<any>;

export type NamespaceHandlers = {
  [key: string]: IsomorphicHandler;
};
