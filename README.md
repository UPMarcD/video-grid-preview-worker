---
title: Video Grid Preview Worker
emoji: 🎬
colorFrom: indigo
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
---

# video-grid preview worker

Generates an 8-second muted MP4 clip (≤640 px, ≤10 MB) and a JPEG poster for one
video URL, then writes the job state, media and manifest entry through the storage
adapter (`lib/storage.mjs`).

Two entry points share `runJob()` in `worker.mjs`:

| Entry | Trigger | Dispatch |
|---|---|---|
| `node worker.mjs` | GitHub Actions `repository_dispatch` (`GITHUB_EVENT_PATH`) | Vercel API → `PREVIEW_WORKER=gha` |
| `node server.mjs` | `POST /generate` on this Space | Vercel API → `PREVIEW_WORKER=hf` |

## HTTP surface

```
GET  /health                 → public, for wake pings
POST /generate               → Authorization: Bearer $WORKER_TOKEN
     { "jobId": "…", "url": "https://…" }
     202 queued | 400 invalid | 401 unauthorized | 429 queue full
```

Auth is checked before the request body is read, and the host allowlist in
`validateUrl()` runs before the job is queued: this endpoint proxies `yt-dlp`, so
an unauthenticated one would be an open downloader.

Jobs run **one at a time, FIFO** (2 vCPU on a free Space). The response is a 202
before any work starts, because HF's router drops idle connections and a 60–90 s
generation would otherwise look like a hang to the API caller.

## Space secrets

| Name | Value |
|---|---|
| `WORKER_TOKEN` | random string, the same value the Vercel API sends as `Bearer` |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob read-write token (phase 1 storage backend) |

`/generate` answers 503 until `WORKER_TOKEN` is set. Free Spaces sleep after 48 h
idle and take tens of seconds to wake, so the first job after a sleep is slower;
`/health` carries `uptimeMs` so a cold start is measurable from the API side.

## Local run

```bash
npm install
WORKER_TOKEN=dev BLOB_READ_WRITE_TOKEN=… node server.mjs
curl -s localhost:7860/health
curl -s -X POST localhost:7860/generate -H 'Authorization: Bearer dev' \
  -H 'Content-Type: application/json' -d '{"jobId":"local-test-1","url":"https://youtu.be/ZbDFvNQrKBQ"}'
```
