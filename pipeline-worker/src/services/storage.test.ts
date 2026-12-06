import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { config } from '../config';
import { assertSafeKey, put } from './storage';

test('assertSafeKey rejects empty, absolute and parent-traversal keys', () => {
  assert.doesNotThrow(() => assertSafeKey('outputs/abc/redlined.docx'));
  for (const bad of ['', '/etc/passwd', 'outputs/../../secrets', '..']) {
    assert.throws(() => assertSafeKey(bad), /Invalid storage key/, bad);
  }
});

test('put writes the object path-style to the configured S3 endpoint (MinIO mode)', async () => {
  const received: { method?: string; url?: string; body: Buffer; type?: string } = { body: Buffer.alloc(0) };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      Object.assign(received, {
        method: req.method,
        url: req.url,
        body: Buffer.concat(chunks),
        type: req.headers['content-type'],
      });
      res.writeHead(200, { ETag: '"abc"' }).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));

  Object.assign(config, {
    s3Endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    s3Bucket: 'test-bucket',
    s3AccessKeyId: 'minio',
    s3SecretAccessKey: 'minio-secret',
  });
  try {
    await put(Buffer.from('hello'), 'outputs/c1/risk_report.pdf', 'application/pdf');
  } finally {
    server.close();
  }

  assert.equal(received.method, 'PUT');
  assert.match(received.url ?? '', /^\/test-bucket\/outputs\/c1\/risk_report\.pdf/);
  assert.equal(received.type, 'application/pdf');
  // The SDK may send aws-chunked framing; the payload must be in there either way.
  assert.ok(received.body.includes(Buffer.from('hello')));
});
