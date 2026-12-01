/**
 * HTTP entry point for the Hugging Face Space container.
 *
 * The Vercel API posts one job here and gets a 202 immediately: HF's router drops
 * idle connections, so a 60–90 s generation must never sit on the response. Jobs
 * run one at a time, FIFO, because the free Space has 2 vCPU.
 *
 * This surface is a proxy for yt-dlp, so auth is checked before the body is read
 * and the URL allowlist runs before the job is queued (worker.runJob re-checks it).
 */
import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { runJob, validateUrl } from './worker.mjs';

const PORT = Number(process.env.PORT || 7860);
const STARTED_AT = Date.now();
const MAX_BODY_BYTES = 8 * 1024;
const MAX_QUEUE_DEPTH = 16;
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** In-flight job ids, so a retried dispatch does not run twice. */
const inFlight = new Map();
const queue = [];
let activeJobId = null;
let draining = false;
let completed = 0;
let failed = 0;

function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

function send(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function tokenMatches(header) {
  const expected = process.env.WORKER_TOKEN?.trim();
  if (!expected) return false;
  const match = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!match) return false;
  const given = Buffer.from(match[1]);
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('Request body is too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return null;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const entry = queue.shift();
      activeJobId = entry.jobId;
      inFlight.set(entry.jobId, 'running');
      const startedAt = Date.now();
      try {
        await runJob(entry.jobId, entry.url);
        completed += 1;
        log('job-done', { jobId: entry.jobId, durationMs: Date.now() - startedAt });
      } catch (error) {
        failed += 1;
        log('job-failed', {
          jobId: entry.jobId,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message.slice(0, 300) : String(error),
        });
      } finally {
        inFlight.delete(entry.jobId);
        activeJobId = null;
      }
    }
  } finally {
    draining = false;
  }
}

function enqueue(jobId, url) {
  if (inFlight.has(jobId)) return 'duplicate';
  if (queue.length >= MAX_QUEUE_DEPTH) return 'full';
  inFlight.set(jobId, 'queued');
  queue.push({ jobId, url });
  void drain();
  return 'queued';
}

async function handleHealth(res) {
  send(res, 200, {
    ok: true,
    uptimeMs: Date.now() - STARTED_AT,
    queue: { depth: queue.length, active: activeJobId, limit: MAX_QUEUE_DEPTH },
    counts: { completed, failed },
  });
}

async function handleGenerate(req, res) {
  if (!process.env.WORKER_TOKEN?.trim()) {
    req.resume();
    log('generate-rejected', { reason: 'token-not-configured' });
    return send(res, 503, { error: 'Worker token is not configured.' });
  }
  if (!tokenMatches(req.headers.authorization)) {
    // Drain the body so the connection can be reused after the rejection.
    req.resume();
    log('generate-rejected', { reason: 'unauthorized' });
    return send(res, 401, { error: 'Unauthorized.' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    log('generate-rejected', { reason: 'bad-body', error: String(error.message).slice(0, 120) });
    return send(res, 400, { error: 'Send { jobId, url } as JSON.' });
  }

  const jobId = typeof body?.jobId === 'string' ? body.jobId.trim() : '';
  const url = typeof body?.url === 'string' ? body.url.trim() : '';
  if (!JOB_ID_PATTERN.test(jobId)) return send(res, 400, { error: 'Invalid job id.' });
  try {
    validateUrl(url);
  } catch (error) {
    log('generate-rejected', { reason: 'invalid-url', jobId, error: String(error.message).slice(0, 120) });
    return send(res, 400, { error: 'Send a supported URL.' });
  }

  const outcome = enqueue(jobId, url);
  if (outcome === 'full') {
    log('generate-rejected', { reason: 'queue-full', jobId });
    return send(res, 429, { error: 'Preview worker queue is full.' }, { 'Retry-After': '30' });
  }
  log(outcome === 'duplicate' ? 'job-duplicate' : 'job-queued', {
    jobId,
    host: safeHost(url),
    depth: queue.length,
  });
  return send(res, 202, { jobId, status: outcome === 'duplicate' ? 'known' : 'queued' });
}

function safeHost(rawUrl) {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return null;
  }
}

const server = createServer((req, res) => {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (pathname === '/health') return void handleHealth(res);
  if (pathname !== '/generate') return send(res, 404, { error: 'Not found' });
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  return void handleGenerate(req, res).catch(error => {
    log('generate-error', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    if (!res.headersSent) send(res, 500, { error: 'Could not queue the job.' });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  log('listening', { port: PORT, tokenConfigured: Boolean(process.env.WORKER_TOKEN?.trim()) });
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    log('shutdown', { signal, activeJobId, depth: queue.length });
    server.close(() => process.exit(0));
    // A running job holds an ffmpeg/yt-dlp child; do not wait on it forever.
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
