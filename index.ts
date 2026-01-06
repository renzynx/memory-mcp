#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createClient, type Client } from "@libsql/client";
import { encode } from "@toon-format/toon";
import { homedir } from "node:os";
import { mkdir, copyFile, access, constants } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const MCP_MEMORY_DIR = join(homedir(), ".mcp-memory");
const DB_PATH = join(MCP_MEMORY_DIR, "memory.db");
const BACKUP_PATH = join(MCP_MEMORY_DIR, "memory.db.bak");
const PRUNE_DAYS = 30;

async function ensureDirectory(): Promise<void> {
  try {
    await access(MCP_MEMORY_DIR, constants.F_OK);
  } catch {
    await mkdir(MCP_MEMORY_DIR, { recursive: true });
  }
}

async function initDatabase(client: Client): Promise<void> {
  await client.execute("PRAGMA journal_mode = WAL");
  await client.execute("PRAGMA auto_vacuum = INCREMENTAL");
  await client.execute("PRAGMA synchronous = NORMAL");

  await client.execute(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      content,
      category UNINDEXED,
      timestamp UNINDEXED,
      tokenize = 'trigram'
    )
  `);
}

function formatDateISO(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function autoPrune(client: Client): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - PRUNE_DAYS);
  const cutoffISO = formatDateISO(cutoffDate);

  const result = await client.execute({
    sql: "DELETE FROM memories_fts WHERE timestamp < ?",
    args: [cutoffISO],
  });

  return Number(result.rowsAffected);
}

async function performBackup(): Promise<boolean> {
  try {
    await access(DB_PATH, constants.F_OK);
    await copyFile(DB_PATH, BACKUP_PATH);
    return true;
  } catch {
    return false;
  }
}

async function saveMemory(
  client: Client,
  content: string,
  category: string
): Promise<string> {
  const timestamp = formatDateISO(new Date());

  await client.execute({
    sql: "INSERT INTO memories_fts (content, category, timestamp) VALUES (?, ?, ?)",
    args: [content, category, timestamp],
  });

  return `Memory saved in category "${category}"`;
}

interface MemoryResult {
  category: string;
  date: string;
  content: string;
}

async function searchMemories(client: Client, query: string): Promise<string> {
  const result = await client.execute({
    sql: `
      SELECT content, category, timestamp, rank
      FROM memories_fts
      WHERE memories_fts MATCH ?
      ORDER BY rank
      LIMIT 50
    `,
    args: [query],
  });

  if (result.rows.length === 0) {
    return "Ø";
  }

  const memories: MemoryResult[] = result.rows.map((row) => ({
    category: String(row.category),
    date: String(row.timestamp),
    content: String(row.content),
  }));

  return encode({ memories });
}

async function listCategories(client: Client): Promise<string> {
  const result = await client.execute(
    "SELECT DISTINCT category FROM memories_fts ORDER BY category"
  );

  if (result.rows.length === 0) {
    return "Ø";
  }

  const categories = result.rows.map((row) => String(row.category));
  return encode({ categories });
}

async function main(): Promise<void> {
  await ensureDirectory();
  await performBackup();

  const client = createClient({
    url: `file:${DB_PATH}`,
  });

  await initDatabase(client);

  const prunedCount = await autoPrune(client);
  if (prunedCount > 0) {
    console.error(
      `[mcp-memory] Pruned ${prunedCount} entries older than ${PRUNE_DAYS} days`
    );
  }

  const server = new McpServer({
    name: "mcp-memory",
    version: "1.0.0",
  });

  server.registerTool(
    "save_memory",
    {
      description:
        "Persist a memory with categorization. Use for storing facts, preferences, context, or any information that should be recalled later.",
      inputSchema: {
        content: z.string().describe("The memory content to store"),
        category: z
          .string()
          .describe(
            "Category for organization (e.g., 'preferences', 'facts', 'context', 'projects')"
          ),
      },
    },
    async ({ content, category }) => {
      const result = await saveMemory(client, content, category);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.registerTool(
    "search_memories",
    {
      description:
        "Search stored memories using fuzzy substring matching. Supports partial words and phrases. Returns results in TOON format for token efficiency. Returns 'Ø' if no matches.",
      inputSchema: {
        query: z
          .string()
          .describe(
            "Search query - supports substring matching (e.g., 'pyth' matches 'python')"
          ),
      },
    },
    async ({ query }) => {
      const result = await searchMemories(client, query);
      return { content: [{ type: "text", text: result }] };
    }
  );

  server.registerTool(
    "list_categories",
    {
      description:
        "List all unique memory categories. Returns TOON-formatted list or 'Ø' if empty.",
      inputSchema: {},
    },
    async () => {
      const result = await listCategories(client);
      return { content: [{ type: "text", text: result }] };
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.on("SIGINT", async () => {
    client.close();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    client.close();
    process.exit(0);
  });
}

main().catch((error) => {
  console.error("[mcp-memory] Fatal error:", error);
  process.exit(1);
});
