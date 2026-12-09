const assert = require("node:assert/strict");
const test = require("node:test");

const {
  parseLevelDbLog,
  extractUsageRecords,
} = require("../scripts/doubao-usage-audit.cjs");

function makeLogRecord(payload) {
  const body = Buffer.from(payload, "latin1");
  const header = Buffer.alloc(7);
  header.writeUInt32LE(0, 0);
  header.writeUInt16LE(body.length, 4);
  header[6] = 1;
  return Buffer.concat([header, body]);
}

test("parseLevelDbLog returns one record for a type-1 block", () => {
  const log = makeLogRecord("hello");
  const records = parseLevelDbLog(log);
  assert.equal(records.length, 1);
  assert.equal(records[0].toString("latin1"), "hello");
});

test("extractUsageRecords reads conversation, round and usage fields", () => {
  const payload =
    'conversation_id":"123456789012345" round":"7" ' +
    'context_window_usage"{"system_prompt":100,"messages":200,"skills":10,"tools":300,"total_window_size":256000}"';
  const records = extractUsageRecords(makeLogRecord(payload));
  assert.equal(records.length, 1);
  assert.deepEqual(records[0], {
    conversation_id: "123456789012345",
    round: 7,
    system_prompt: 100,
    messages: 200,
    skills: 10,
    tools: 300,
    total: 610,
    total_window_size: 256000,
  });
});

test("extractUsageRecords ignores records without a usage payload", () => {
  const records = extractUsageRecords(makeLogRecord("no usage here"));
  assert.deepEqual(records, []);
});
