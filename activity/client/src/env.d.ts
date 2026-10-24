/// <reference types="vite/client" />

/** Compile-time flag set in vite.config.ts: enables the INSECURE dev identity fallback. */
declare const __HOD1_DEV__: boolean;

interface ImportMetaEnv {
  readonly VITE_DISCORD_CLIENT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
