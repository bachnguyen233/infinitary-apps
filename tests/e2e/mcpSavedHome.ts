/**
 * MCP connections saved before the app starts, in the file the MCP store
 * reads (`src/core/integrations/providers/mcp/store.ts`).
 * @journey-area src/core/integrations/providers/mcp/
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchDir } from "../helpers/scratchDirs";

/** A connection the app saved earlier whose sign-in is gone, so the app reaches nothing. */
export function savedMcpServer(id: string, name: string, runs: string) {
  return {
    id,
    name,
    runs,
    network: "public",
    health: "needs_reauth",
    tools: [],
    resources: [],
    subscribe: false,
  };
}

/** A fresh data folder holding these saved connections. */
export function savedMcpHome(prefix: string, servers: ReturnType<typeof savedMcpServer>[]): string {
  const userDataDir = scratchDir(prefix);
  mkdirSync(join(userDataDir, "integrations"), { recursive: true });
  writeFileSync(join(userDataDir, "integrations", "mcp.json"), JSON.stringify({ servers }));
  return userDataDir;
}
