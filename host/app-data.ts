// app_files and app_sql (#60) over Kotlin's appData.* host.calls: a Mini App's own files and databases.
import type { AppData, AppDataList, AppDataRead, AppSqlResult, HostCall, Json } from "@morph0/contracts";

type Reply<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string; path?: string } };

/**
 * [AppData] over the host channel. Kotlin's refusals (`{ok: false}`) throw their message, written for the Agent.
 * The calls queue on Kotlin's storage thread behind the Mini Apps' own: give them no host.call timeout ([call]).
 */
export function createAppData(call: HostCall): AppData {
  async function request<T>(name: string, data: Record<string, unknown>): Promise<T> {
    const reply = (await call(name, data as Json)) as Reply<T>;
    if (!reply.ok) throw new Error(reply.error.message);
    return reply.value;
  }
  return {
    list: (app, version, path) => request<AppDataList>("appData.list", { app, version, ...(path !== undefined ? { path } : {}) }),
    read: (app, version, path, { encoding, offset }) => request<AppDataRead>("appData.read", { app, version, path, encoding, ...(offset !== undefined ? { offset } : {}) }),
    write: async (app, version, path, content, { encoding, append = false }) => void (await request<null>("appData.write", { app, version, path, content, encoding, append })),
    delete: (app, version, path, recursive = false) => request<boolean>("appData.delete", { app, version, path, recursive }),
    sql: (app, version, db, sql, params) => request<AppSqlResult>("appData.sql", { app, version, db, sql, ...(params !== undefined ? { params } : {}) }),
  };
}
