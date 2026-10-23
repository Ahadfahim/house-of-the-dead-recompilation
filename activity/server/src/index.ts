import fs from 'node:fs';
import { ConfigError, loadConfig } from './config';
import { consoleLogger } from './logger';
import { startServer } from './server';

// Optional .env support (never overrides variables already set in the environment).
for (const candidate of ['.env', '../.env']) {
  if (fs.existsSync(candidate)) {
    try {
      process.loadEnvFile(candidate);
      break;
    } catch (error) {
      consoleLogger.warn(`could not read ${candidate}: ${(error as Error).message}`);
    }
  }
}

let config;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    consoleLogger.error(error.message);
    process.exit(1);
  }
  throw error;
}

const server = await startServer(config);
consoleLogger.info(`listening on http://${config.host}:${server.port}${config.dev ? ' (INSECURE DEV MODE)' : ''}`);

const shutdown = (): void => {
  consoleLogger.info('shutting down');
  void server.close().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
