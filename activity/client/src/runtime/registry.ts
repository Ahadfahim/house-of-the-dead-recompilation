import { FixtureRuntime, FIXTURE_LABEL } from './fixture';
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

let originalFactory: (() => RuntimeAdapter) | null = null;

/**
 * Register the real game adapter (built separately). Until then the original runtime reports
 * `runtimeUnavailable` and only the labeled fixture can host.
 */
export function registerOriginalRuntime(factory: () => RuntimeAdapter): void {
  originalFactory = factory;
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
