import Redis from "ioredis";
import pg from "pg";
import type { AppConfig } from "./config";

const { Pool } = pg;

export interface AppClients {
  pool: pg.Pool;
  redis: Redis;
}

export function createClients(config: AppConfig): AppClients {
  return {
    pool: new Pool(
      config.databaseUrl
        ? {
            connectionString: config.databaseUrl,
            max: 10
          }
        : {
            host: config.databaseHost,
            port: config.databasePort,
            database: config.databaseName,
            user: config.databaseUser,
            password: config.databasePassword,
            max: 10
          }
    ),
    redis: config.redisUrl
      ? new Redis(config.redisUrl, {
          maxRetriesPerRequest: 3,
          enableReadyCheck: true
        })
      : new Redis({
          host: config.redisHost,
          port: config.redisPort,
          password: config.redisPassword,
          maxRetriesPerRequest: 3,
          enableReadyCheck: true
        })
  };
}

export async function closeClients(clients: AppClients): Promise<void> {
  await Promise.allSettled([clients.pool.end(), clients.redis.quit()]);
}
