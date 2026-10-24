import { FixtureRuntime, FIXTURE_LABEL } from './fixture';
import { originalRuntimeFactory } from './original';
import { RuntimeUnavailableError, type RuntimeAdapter } from './types';

export interface RuntimeOption {
  id: 'fixture' | 'original';
  label: string;
  description: string;
  /** True when the user must select a local game folder before load(). */
  needsFolder: boolean;
  isFixture: boolean;
  available: boolean;
  unavailableReason?: string;
  create(): RuntimeAdapter;
}

const fixtureOption: RuntimeOption = {
  id: 'fixture',
  label: FIXTURE_LABEL,
  description: 'Animated test pattern with a test tone. Proves capture, streaming, input and slots; not gameplay.',
  needsFolder: false,
  isFixture: true,
  available: true,
  create: () => new FixtureRuntime(),
};

const defaultOriginalFactory: () => RuntimeAdapter = originalRuntimeFactory();
let originalFactory: (() => RuntimeAdapter) | null = defaultOriginalFactory;

/**
 * Register the real game adapter (or pass `null` in tests to simulate an unbuilt/unregistered state).
 */
export function registerOriginalRuntime(factory: (() => RuntimeAdapter) | null): void {
  originalFactory = factory;
}

/** Restore the default `OriginalHod1RuntimeAdapter` factory. */
export function resetOriginalRuntime(): void {
  originalFactory = defaultOriginalFactory;
}

/** True when an original game runtime factory is currently registered. */
export function hasOriginalRuntime(): boolean {
  return originalFactory !== null;
}

export function runtimeOptions(): RuntimeOption[] {
  const original: RuntimeOption =
    originalFactory === null
      ? {
          id: 'original',
          label: 'Original The House of the Dead',
          description: 'Loads your own local game folder in this browser. Files are never uploaded.',
          needsFolder: true,
          isFixture: false,
          available: false,
          unavailableReason: new RuntimeUnavailableError().message,
          create: () => {
            throw new RuntimeUnavailableError();
          },
        }
      : {
          id: 'original',
          label: 'Original The House of the Dead',
          description: 'Loads your own local game folder in this browser. Files are never uploaded.',
          needsFolder: true,
          isFixture: false,
          available: true,
          create: originalFactory,
        };
  return [original, fixtureOption];
}
