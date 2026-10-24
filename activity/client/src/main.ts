import { App } from './app';
import { hasOriginalRuntime, originalRuntimeFactory, registerOriginalRuntime } from './runtime';

if (!hasOriginalRuntime()) {
  registerOriginalRuntime(originalRuntimeFactory());
}

const app = new App();
void app.run();

// Expose the app for manual inspection in dev builds only.
if (__HOD1_DEV__) {
  (window as unknown as { __hod1: App }).__hod1 = app;
}
