import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { exampleWorkflows } from './examples.js';

/** Process entry point: boot the API, then wait for a termination signal. */
async function main(): Promise<void> {
  const config = loadConfig();
  const app = await buildApp({ config, workflows: exampleWorkflows });

  const shutdown = async (signal: string): Promise<void> => {
    app.server.log.info({ signal }, 'shutting down');
    await app.shutdown();
    process.exit(0);
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void shutdown(signal));
  }

  await app.server.listen({ host: config.host, port: config.port });
  app.server.log.info(
    { embeddedWorker: config.embeddedWorker, database: config.databaseUrl },
    'flowforge api listening',
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
