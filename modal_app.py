"""Modal deployment for the video-grid preview worker.

Reuses the Space Dockerfile (Node 22 + yt-dlp + Deno + ffmpeg) and exposes the
same HTTP surface as server.mjs:

    GET  /health      public
    POST /generate    Authorization: Bearer $WORKER_TOKEN   -> 202 / 400 / 401 / 429

Modal builds the Dockerfile with its own builder, so no local Docker daemon is
needed. Setup, from this directory:

    pip install modal
    modal token new                       # browser login, writes ~/.modal.toml
    modal secret create video-grid-preview-worker \
        WORKER_TOKEN=<same value the API sends as Bearer> \
        BLOB_READ_WRITE_TOKEN=<Vercel Blob read-write token>
    modal deploy modal_app.py             # prints the *.modal.run URL

Then point the API at the printed URL:

    HF_WORKER_URL=https://<workspace>--video-grid-preview-worker-serve.modal.run
    WORKER_TOKEN=<same value as the secret>
    PREVIEW_WORKER=hf

`modal serve modal_app.py` gives a temporary URL with live reload for testing.

Cost: CPU is $0.0000131 per core-second and memory $0.00000222 per GiB-second,
so a 90 s job on 2 cores / 2 GiB is roughly $0.0025 — inside the Starter plan's
$30/month credit. The container scales to zero, so idle time is free.
"""

import subprocess
from pathlib import Path

import modal

HERE = Path(__file__).parent

app = modal.App("video-grid-preview-worker")

# The Space image already is the whole environment: Node 22 for server.mjs,
# yt-dlp with Deno for YouTube, ffmpeg for the clip. Reuse it rather than
# keeping two definitions of the runtime in sync.
image = modal.Image.from_dockerfile(HERE / "Dockerfile", context_dir=HERE)

secrets = [modal.Secret.from_name("video-grid-preview-worker")]


@app.function(
    image=image,
    secrets=secrets,
    # One transcode at a time, like the free Space: server.mjs holds the rest in
    # its own FIFO queue and answers 202 before any work starts.
    cpu=2.0,
    memory=2048,
    max_containers=1,
    # Scale to zero between previews, but stay warm for 10 minutes after the
    # last job so a burst does not pay a cold start for every request.
    scaledown_window=600,
)
@modal.concurrent(max_inputs=100)
@modal.web_server(7860, startup_timeout=120)
def serve():
    # server.mjs binds 0.0.0.0:$PORT (7860 in the Dockerfile) and checks the
    # bearer token before it reads a body.
    subprocess.Popen(["node", "server.mjs"])
