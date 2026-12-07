import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type pg from "pg";
import { from as copyFrom } from "pg-copy-streams";
import { withMember } from "./archive.js";

export function stagingSchema(releaseName: string): string {
  return "staging_" + releaseName.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 50);
}

function ident(s: string): string {
  return '"' + s.replace(/"/g, '""') + '"';
}

/** Parse the CSV header line (FDC quotes every field; names never contain commas). */
export function parseHeader(line: string): string[] {
  return line.split(",").map((c) => c.trim().replace(/^"|"$/g, "").replace(/""/g, '"'));
}

/**
 * COPY one CSV member of the archive into staging_<release>.<table> with text columns.
 * Returns the number of rows, or null if the member is absent.
 */
export async function stageCsv(client: pg.ClientBase, schema: string, archive: string, member: string): Promise<number | null> {
  const table = member.replace(/\.csv$/, "").toLowerCase().replace(/[^a-z0-9_]+/g, "_");
  const header = await withMember(archive, member, (stream) => firstLine(stream));
  if (header === undefined) return null;
  const cols = parseHeader(header).map((c) => c.toLowerCase().replace(/[^a-z0-9_]+/g, "_"));
  await client.query(`DROP TABLE IF EXISTS ${ident(schema)}.${ident(table)}`);
  await client.query(
    `CREATE UNLOGGED TABLE ${ident(schema)}.${ident(table)} (${cols.map((c) => `${ident(c)} text`).join(", ")})`,
  );
  await withMember(archive, member, async (stream) => {
    const copy = client.query(copyFrom(`COPY ${ident(schema)}.${ident(table)} FROM STDIN WITH (FORMAT csv, HEADER true)`));
    await pipeline(stream, copy);
  });
  const { rows } = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${ident(schema)}.${ident(table)}`);
  return Number(rows[0]!.n);
}

async function firstLine(stream: Readable): Promise<string> {
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) return line.replace(/^\uFEFF/, "");
    return "";
  } finally {
    rl.close();
    stream.destroy();
  }
}

export async function createStagingSchema(client: pg.ClientBase, schema: string): Promise<void> {
  await client.query(`DROP SCHEMA IF EXISTS ${ident(schema)} CASCADE`);
  await client.query(`CREATE SCHEMA ${ident(schema)}`);
}

export async function dropStagingSchema(client: pg.ClientBase, schema: string): Promise<void> {
  await client.query(`DROP SCHEMA IF EXISTS ${ident(schema)} CASCADE`);
}

export { ident };
