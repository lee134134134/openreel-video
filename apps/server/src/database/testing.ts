import { newDb } from "pg-mem";
import type { Pool } from "pg";
import { DatabaseService } from "./database.module";

/**
 * In-memory PostgreSQL (pg-mem) backed DatabaseService for unit tests.
 *
 * Every call returns an isolated database; the production schema is created
 * lazily on the first query, exactly like the real server. Tests exercise the
 * same SQL dialect as production (ON CONFLICT, BYTEA, BIGSERIAL, ILIKE, ...).
 */
export function createTestDatabase(dataDir = "/tmp/openreel-test"): DatabaseService {
  const mem = newDb();
  const adapter = mem.adapters.createPg();
  class TestDatabaseService extends DatabaseService {
    protected override createPool(): Pool {
      return new adapter.Pool() as unknown as Pool;
    }
  }
  return new TestDatabaseService({ settings: { databaseUrl: "pg-mem://", dataDir } } as never);
}
