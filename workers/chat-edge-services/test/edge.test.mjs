import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeFolder,
  sanitizeSegment,
  timingSafeEqual,
  isRetryableWebhookStatus,
} from '../src/index.js';

test('sanitizeFolder elimina traversal y caracteres peligrosos', () => {
  assert.equal(sanitizeFolder('../../etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeFolder('ticket_chat/2026'), 'ticket_chat/2026');
  assert.equal(sanitizeFolder(''), 'ticket_chat');
});

test('sanitizeSegment limpia nombres de archivo', () => {
  assert.equal(sanitizeSegment('foto emergencia #1.jpg'), 'foto_emergencia__1.jpg');
  assert.equal(sanitizeSegment('...'), 'file');
});

test('timingSafeEqual compara exactamente', () => {
  assert.equal(timingSafeEqual('abc123', 'abc123'), true);
  assert.equal(timingSafeEqual('abc123', 'abc124'), false);
  assert.equal(timingSafeEqual('', ''), false);
});

test('isRetryableWebhookStatus distingue errores transitorios de 4xx definitivos', () => {
  assert.equal(isRetryableWebhookStatus(502), true);
  assert.equal(isRetryableWebhookStatus(429), true);
  assert.equal(isRetryableWebhookStatus(408), true);
  assert.equal(isRetryableWebhookStatus(404), false);
  assert.equal(isRetryableWebhookStatus(400), false);
});
