'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { before, after, test } = require('node:test');
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { trace } = require('@opentelemetry/api');

const receivedLogs = [];
let server;
let sdk;
let logger;
let tracer;

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/v1/logs') {
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      for (const resource of payload.resourceLogs) {
        for (const scope of resource.scopeLogs) {
          receivedLogs.push(...scope.logRecords);
        }
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `${endpoint}/v1/logs`;
  process.env.OTEL_EXPORTER_OTLP_HEADERS = '';
  process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = '';
  process.env.OTEL_LOGS_EXPORTER = 'none';
  process.env.OTEL_METRICS_EXPORTER = 'none';
  process.env.OTEL_SERVICE_NAME = 'correlation-test';
  process.env.LOG_LEVEL = 'info';
  sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
  });
  sdk.start();
  tracer = trace.getTracer('correlation-test');
  logger = require('../logger');
  const winston = require('winston');
  for (const transport of [...logger.transports]) {
    if (transport instanceof winston.transports.Console) logger.remove(transport);
  }
});

after(async () => {
  if (logger) logger.close();
  if (sdk) await sdk.shutdown();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function waitForLogs(message, count) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const matches = receivedLogs.filter(record => record.body.stringValue === message);
    if (matches.length >= count) return matches;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${count} exported logs: ${message}`);
}

test('exports active span context in OTLP log record correlation fields', async () => {
  let expected;
  tracer.startActiveSpan('request', span => {
    expected = span.spanContext();
    logger.info('correlated request');
    span.end();
  });
  const [record] = await waitForLogs('correlated request', 1);
  assert.equal(record.traceId, expected.traceId);
  assert.equal(record.spanId, expected.spanId);
});

test('keeps concurrent async operations in their own trace contexts', async () => {
  const expected = new Map();
  const jobs = Array.from({ length: 8 }, (_, id) =>
    tracer.startActiveSpan(`operation-${id}`, async span => {
      expected.set(String(id), span.spanContext());
      try {
        logger.info('concurrent operation', { operation: String(id), phase: 'before' });
        await delay((8 - id) * 5);
        logger.info('concurrent operation', { operation: String(id), phase: 'after' });
      } finally {
        span.end();
      }
    })
  );
  await Promise.all(jobs);
  const records = await waitForLogs('concurrent operation', jobs.length * 2);
  const phases = new Map();
  for (const record of records) {
    const attributes = Object.fromEntries(
      record.attributes.map(({ key, value }) => [key, value.stringValue])
    );
    const spanContext = expected.get(attributes.operation);
    assert.ok(spanContext, 'exported log belongs to a known operation');
    assert.equal(record.traceId, spanContext.traceId);
    assert.equal(record.spanId, spanContext.spanId);
    const seen = phases.get(attributes.operation) || new Set();
    seen.add(attributes.phase);
    phases.set(attributes.operation, seen);
  }
  assert.equal(new Set([...expected.values()].map(value => value.traceId)).size, jobs.length);
  for (const id of expected.keys()) {
    assert.deepEqual(phases.get(id), new Set(['before', 'after']));
  }
});

test('does not invent correlation identifiers for logs outside a span', async () => {
  logger.info('outside any span');
  const [record] = await waitForLogs('outside any span', 1);
  assert.equal(record.traceId, undefined);
  assert.equal(record.spanId, undefined);
  assert.ok(!record.attributes.some(({ key }) => key === 'trace_id' || key === 'span_id'));
});

test('encodes nanosecond timestamps as decimal strings', async () => {
  logger.info('timestamp encoding');
  const [record] = await waitForLogs('timestamp encoding', 1);
  assert.equal(typeof record.timeUnixNano, 'string');
  assert.match(record.timeUnixNano, /^\d+$/);
  assert.ok(BigInt(record.timeUnixNano) > 0n);
});
