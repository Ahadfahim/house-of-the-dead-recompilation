export type HostedAssetsErrorCode =
  | 'not-configured'
  | 'unavailable'
  | 'manifest-invalid'
  | 'network'
  | 'http'
  | 'stale-version'
  | 'unauthorized'
  | 'size-mismatch'
  | 'integrity'
  | 'unsupported'
  | 'aborted';

/** Every failure of the hosted-assets path, with a code the UI and tests can rely on. */
export class HostedAssetsError extends Error {
  constructor(
    readonly code: HostedAssetsErrorCode,
    message: string,
    /** Relative game-file path the failure concerns, when there is one. */
    readonly path?: string,
  ) {
    super(message);
    this.name = 'HostedAssetsError';
  }

  /** Worth another attempt: transient network or server trouble, or a corrupted transfer. */
  get retryable(): boolean {
    return this.code === 'network' || this.code === 'http' || this.code === 'size-mismatch' || this.code === 'integrity';
  }
}
