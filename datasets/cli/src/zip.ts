import path from 'node:path';
import type { Readable } from 'node:stream';
import { parse } from 'csv-parse';
import yauzl from 'yauzl';

function open(file: string): Promise<yauzl.ZipFile> {
  return new Promise((res, rej) => yauzl.open(file, { lazyEntries: true, autoClose: false }, (e, z) => (e ? rej(e) : res(z!))));
}

export async function listZipMembers(file: string): Promise<string[]> {
  const z = await open(file);
  const names: string[] = [];
  await new Promise<void>((res, rej) => {
    z.on('entry', (e: yauzl.Entry) => {
      names.push(e.fileName);
      z.readEntry();
    });
    z.on('end', () => res());
    z.on('error', rej);
    z.readEntry();
  });
  z.close();
  return names;
}

async function openMember(file: string, basename: string): Promise<{ stream: Readable; close: () => void } | null> {
  const z = await open(file);
  return new Promise((res, rej) => {
    z.on('entry', (e: yauzl.Entry) => {
      if (path.basename(e.fileName) === basename && !e.fileName.endsWith('/')) {
        z.openReadStream(e, (err, s) => (err ? rej(err) : res({ stream: s!, close: () => z.close() })));
      } else z.readEntry();
    });
    z.on('end', () => {
      z.close();
      res(null);
    });
    z.on('error', rej);
    z.readEntry();
  });
}

/** Stream a CSV member of the zip as header-keyed records. */
export async function* csvRows(file: string, member: string): AsyncGenerator<Record<string, string>> {
  const m = await openMember(file, member);
  if (!m) return;
  const parser = m.stream.pipe(parse({ columns: true, bom: true, relax_column_count: true, skip_empty_lines: true }));
  try {
    for await (const r of parser) yield r as Record<string, string>;
  } finally {
    m.close();
  }
}

export async function hasMember(file: string, member: string): Promise<boolean> {
  return (await listZipMembers(file)).some((n) => path.basename(n) === member);
}
