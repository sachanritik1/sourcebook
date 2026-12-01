import pg from "pg";

export function createPool(
  databaseUrl: string,
  options: pg.PoolConfig = {},
): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl, max: 10, ...options });
}

// Background processes have no caller to abandon a stuck query, so PostgreSQL
// cancels long statements and ends sessions left idle inside a transaction;
// ending a session also releases its advisory locks. TCP keepalive eventually
// surfaces a connection that died without closing.
export function createBackgroundPool(databaseUrl: string): pg.Pool {
  return createPool(databaseUrl, {
    statement_timeout: 30_000,
    idle_in_transaction_session_timeout: 60_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
}
