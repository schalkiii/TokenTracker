#!/usr/bin/env node
/* eslint-disable no-console */

// Read the Doubao desktop's IndexedDB LevelDB write-ahead logs and print the
// context_window_usage records the client already persisted. This is a
// read-only audit helper: it never opens the database for writing and never
// touches the running app.
//
// Why this exists: the work-task agent's live context is only exposed through
// the SSE stream, but the launcher and general-agent-cot stores keep a copy of
// the same usage record in their LevelDB logs. Those records give exact
// system/messages/skills/tools numbers for the rounds they cover, which is a
// better calibration source than re-deriving tokens from trajectory text.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BLOCK_SIZE = 32768;
const DEFAULT_STORES = [
  "chrome_doubao-general-agent-cot_0.indexeddb.leveldb",
  "chrome_doubao-launcher_0.indexeddb.leveldb",
  "chrome_doubao-text-picker_0.indexeddb.leveldb",
];

function parseLevelDbLog(buffer) {
  const records = [];
  let pos = 0;
  let fragments = [];
  while (pos + 7 <= buffer.length) {
    const blockOffset = pos % BLOCK_SIZE;
    if (BLOCK_SIZE - blockOffset < 7) {
      pos += BLOCK_SIZE - blockOffset;
      continue;
    }
    const length = buffer.readUInt16LE(pos + 4);
    const type = buffer[pos + 6];
    if (length === 0 && type === 0) {
      pos += BLOCK_SIZE - blockOffset;
      continue;
    }
    const end = pos + 7 + length;
    if (end > buffer.length) break;
    const data = buffer.subarray(pos + 7, end);
    if (type === 1) {
      records.push(data);
      fragments = [];
    } else if (type === 2) {
      fragments = [data];
    } else if (type === 3) {
      fragments.push(data);
    } else if (type === 4) {
      fragments.push(data);
      records.push(Buffer.concat(fragments));
      fragments = [];
    }
    pos = end;
  }
  return records;
}

function unescapeJsonText(text) {
  return String(text || "")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function extractUsageRecords(buffer) {
  const records = [];
  const logRecords = parseLevelDbLog(buffer);
  for (const record of logRecords) {
    // latin1 is deliberate: it preserves every byte, so the ASCII
    // conversation_id / round fields stay searchable even when the surrounding
    // V8-serialized value contains binary length prefixes. The usage payload
    // itself is ASCII JSON.
    const text = record.toString("latin1");
    let from = 0;
    while (true) {
      const keyAt = text.indexOf("context_window_usage", from);
      if (keyAt === -1) break;
      from = keyAt + "context_window_usage".length;
      const window = text.slice(keyAt, keyAt + 1200);
      const match = window.match(/\{[^{}]*"system_prompt"[^{}]*\}/);
      if (!match) continue;
      let usage;
      try {
        usage = JSON.parse(unescapeJsonText(match[0]));
      } catch {
        continue;
      }
      if (
        !Number.isFinite(Number(usage.system_prompt)) ||
        !Number.isFinite(Number(usage.messages))
      ) {
        continue;
      }
      // The conversation id and round can sit far from the usage payload in
      // the same V8-serialized value, so search the whole record. A record is
      // one IndexedDB object-store value for one conversation.
      const convMatch = text.match(/conversation_id\\?"?\s*:\s*\\?"?(\d{10,25})/);
      const roundMatch = text.match(/round\\?"?\s*:\s*\\?"?(\d+)/);
      const total =
        Number(usage.system_prompt) +
        Number(usage.messages) +
        Number(usage.skills || 0) +
        Number(usage.tools || 0);
      records.push({
        conversation_id: convMatch ? convMatch[1] : "",
        round: roundMatch ? Number(roundMatch[1]) : null,
        system_prompt: Number(usage.system_prompt),
        messages: Number(usage.messages),
        skills: Number(usage.skills || 0),
        tools: Number(usage.tools || 0),
        total,
        total_window_size: Number(usage.total_window_size || 0),
      });
    }
  }
  return records;
}

function uniqueRecords(records) {
  const seen = new Set();
  const unique = [];
  for (const record of records) {
    const key = JSON.stringify(record);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(record);
  }
  return unique;
}

function defaultIndexedDbRoot() {
  if (process.platform !== "win32") return null;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  return path.join(localAppData, "Doubao", "User Data", "Default", "IndexedDB");
}

function findLogFiles(root, stores) {
  const files = [];
  for (const store of stores) {
    const dir = path.join(root, store);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
      files.push({ source: store.replace(/\.indexeddb\.leveldb$/, ""), file: path.join(dir, entry.name) });
    }
  }
  return files;
}

function audit(root, stores) {
  const rows = [];
  for (const { source, file } of findLogFiles(root, stores)) {
    let buffer;
    try {
      buffer = fs.readFileSync(file);
    } catch {
      continue;
    }
    for (const record of extractUsageRecords(buffer)) {
      rows.push({ source, file, ...record });
    }
  }
  return uniqueRecords(rows).sort(
    (a, b) =>
      a.source.localeCompare(b.source) ||
      a.conversation_id.localeCompare(b.conversation_id) ||
      (a.round ?? 0) - (b.round ?? 0) ||
      a.total - b.total,
  );
}

function printRows(rows) {
  if (rows.length === 0) {
    console.log("No persisted context_window_usage records found.");
    return;
  }
  console.log(
    "source                         conversation          round  system  messages  skills  tools   total   window",
  );
  for (const row of rows) {
    console.log(
      [
        row.source.padEnd(30),
        (row.conversation_id || "-").padEnd(21),
        String(row.round ?? "-").padStart(5),
        String(row.system_prompt).padStart(7),
        String(row.messages).padStart(9),
        String(row.skills).padStart(7),
        String(row.tools).padStart(7),
        String(row.total).padStart(7),
        String(row.total_window_size).padStart(7),
      ].join(" "),
    );
  }
}

function parseArgs(argv) {
  const args = { json: false, dir: "", stores: DEFAULT_STORES };
  for (const arg of argv) {
    if (arg === "--json") args.json = true;
    else if (arg.startsWith("--dir=")) args.dir = arg.slice("--dir=".length);
    else if (arg.startsWith("--store=")) args.stores = [arg.slice("--store=".length)];
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = args.dir || defaultIndexedDbRoot();
  if (!root) {
    console.error("Cannot locate the Doubao IndexedDB directory; pass --dir=<IndexedDB>.");
    process.exit(1);
  }
  const rows = audit(root, args.stores);
  if (args.json) console.log(JSON.stringify(rows, null, 2));
  else printRows(rows);
}

if (require.main === module) main();

module.exports = {
  parseLevelDbLog,
  extractUsageRecords,
  uniqueRecords,
  audit,
  findLogFiles,
  DEFAULT_STORES,
};
