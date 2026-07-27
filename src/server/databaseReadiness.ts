interface DatabaseQueryable {
  query(sql: string): Promise<unknown>;
}

interface DatabaseReadinessOptions {
  configured: boolean;
  pool?: DatabaseQueryable;
  production: boolean;
}

export async function checkDatabaseReadiness(options: DatabaseReadinessOptions) {
  if (!options.configured) {
    return options.production
      ? { database: "not_configured" as const, ready: false }
      : { database: "not_configured" as const, mode: "local" as const, ready: true };
  }

  if (!options.pool) {
    return { database: "unavailable" as const, ready: false };
  }

  try {
    await options.pool.query("SELECT 1");
    return { database: "ready" as const, ready: true };
  } catch {
    return { database: "unavailable" as const, ready: false };
  }
}
