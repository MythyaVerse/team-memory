import "dotenv/config";
import { getConfig, startRefusal } from "./config";
import { closeClients, createClients } from "./db";
import { migrate } from "./migrations";
import { MemoryRepository } from "./repository";
import { configureHttpServer, createApp } from "./server";
import { ConsolidationWorker } from "./worker";

async function main(): Promise<void> {
  const config = getConfig();
  const refusal = startRefusal(config);
  if (refusal) throw new Error(refusal);
  if (!config.apiKey && !config.userApiKeys.length && !config.projectApiKeys.length) {
    console.warn("MEMORY_ALLOW_UNAUTHENTICATED is set and no API key is configured: every caller is trusted");
  }
  const clients = createClients(config);

  await migrate(clients.pool, config.embeddingDim, config.projectBackfill, { embeddingModel: config.embedding?.model });

  const app = createApp(config, clients);
  const worker = new ConsolidationWorker(new MemoryRepository(clients.pool, clients.redis, config), config);
  worker.start();

  const server = app.listen(config.port, () => {
    console.log(`Agent memory service listening on ${config.port}`);
  });
  configureHttpServer(server, config);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    await worker.stop();
    await closeClients(clients);
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
