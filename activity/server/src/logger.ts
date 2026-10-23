export interface Logger {
  info(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
  error(message: string, ...rest: unknown[]): void;
}

/**
 * Never pass access tokens, OAuth codes, session tickets, client secrets or bot
 * tokens to a logger. Log user IDs and instance IDs only.
 */
export const consoleLogger: Logger = {
  info: (message, ...rest) => console.log(`[hod1] ${message}`, ...rest),
  warn: (message, ...rest) => console.warn(`[hod1] WARN ${message}`, ...rest),
  error: (message, ...rest) => console.error(`[hod1] ERROR ${message}`, ...rest),
};

export const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
