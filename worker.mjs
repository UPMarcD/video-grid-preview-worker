import { putObject, readJson } from './lib/storage.mjs';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLIP_SECONDS = 8;
const MAX_WIDTH = 640;
const MAX_URL_LENGTH = 2000;
const MAX_FILE_BYTES = 150 * 1024 * 1024;
const MAX_CLIP_BYTES = 10 * 1024 * 1024;
const MAX_POSTER_BYTES = 1 * 1024 * 1024;
const COMMAND_TIMEOUT = 150_000;
const METADATA_TIMEOUT = 45_000;
const JOB_PREFIX = 'preview-jobs/';
const PREVIEW_PREFIX = 'previews/generated/';
const MANIFEST_KEY = 'preview-manifest.json';
const MANIFEST_VERSION = 1;
const INVIDIOUS_LIST_URL = 'https://api.invidious.io/instances.json?sort_by=health';
const INVIDIOUS_INSTANCES = [
  'https://yt.chocolatemoo53.com',
  'https://yewtu.be',
  'https://invidious.snopyta.org',
  'https://invidious.kavin.rocks',
  'https://inv.riverside.rocks',
  'https://invidious.nerdvpn.de',
  'https://invidious.projectsegfau.lt',
  'https://invidious.privacy.com.de',
  'https://yewtu.be',
  'https://invidious.ocx.cc',
];

const ALLOWED_HOSTS = new Set([
  'youtube.com', 'youtu.be', 'tiktok.com', 'instagram.com', 'x.com', 'twitter.com',
  'facebook.com', 'fb.com', 'vimeo.com', 'dailymotion.com', 'reddit.com', 'redd.it',
  'archive.org', 'commons.wikimedia.org', 'upload.wikimedia.org', 'streamable.com',
  'linkedin.com', 'drive.google.com', 'docs.google.com', 'drive.usercontent.google.com',
]);

/**
 * Run one preview job to completion: queued → running → done|failed in storage.
 * Shared by the GitHub Actions entry (event payload) and the Space entry (HTTP).
 */
export async function runJob(id, rawUrl, options = {}) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw new Error('Invalid job id');
  validateUrl(rawUrl);

  const startedAt = Date.now();
  const job = {
    id,
    url: normalizeVideoUrl(rawUrl),
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    githubRunUrl: options.githubRunUrl ?? githubRunUrl(),
  };
  await writeJob(job);
  log(id, 'running', { host: safeHost(job.url), githubRunUrl: job.githubRunUrl });

  let tempDir;
  try {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'video-grid-worker-'));
    let result;
    try {
      result = await generate(rawUrl, id, tempDir);
    } catch (error) {
      if (!isTransient(error)) throw error;
      result = await generate(rawUrl, id, tempDir);
    }
    await addManifestEntry(result);

    const done = {
      ...job,
      status: 'done',
      result,
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await writeJob(done);
    log(id, 'done', {
      host: safeHost(job.url),
      durationMs: Date.now() - startedAt,
      previewKey: `${PREVIEW_PREFIX}${id}.mp4`,
      posterKey: `${PREVIEW_PREFIX}${id}.jpg`,
      manifestKey: MANIFEST_KEY,
      source: result.source,
      sourceDuration: result.duration ?? null,
    });
  } catch (error) {
    const code = errorCode(error);
    const failed = {
      ...job,
      status: 'failed',
      error: describeError(error),
      errorCode: code,
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await writeJob(failed);
    log(id, 'failed', {
      host: safeHost(job.url),
      errorCode: code,
      durationMs: Date.now() - startedAt,
      error: failed.error,
    });
    throw error;
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}

function log(jobId, event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), jobId, event, ...fields }));
}

function githubRunUrl() {
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const repository = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  return repository && runId ? `${server}/${repository}/actions/runs/${runId}` : undefined;
}

function safeHost(rawUrl) {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return null;
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function validateUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_URL_LENGTH) throw new Error('Invalid URL');
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid URL protocol');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isPrivateHost(host)) throw new Error('Private or local URLs are blocked');
  if (ALLOWED_HOSTS.has(host.replace(/^(www\.|m\.)/, ''))) return;
  if (isDirectMedia(url)) return;
  throw new Error('Source host is not allowed');
}

function isPrivateHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  }
  return false;
}

function isDirectMedia(url) {
  return /\.(mp4|webm|m4v|ogv|ogg|mov)(\?|$)/i.test(url.pathname + url.search);
}

function normalizeVideoUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    let host = url.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
    if (host === 'twitter.com') host = 'x.com';
    url.hostname = host;
    const candidate = url.toString();
    const youtubeId = candidate.match(/(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/i)?.[1];
    if (youtubeId) return `https://youtube.com/watch?v=${youtubeId}`;
    const vimeoId = candidate.match(/vimeo\.com\/(?:video\/)?(\d+)/i)?.[1];
    if (vimeoId) return `https://vimeo.com/${vimeoId}`;
    // Convert TikTok player/v1 embed URLs to share/video format (yt-dlp supported)
    const tiktokPlayerMatch = candidate.match(/tiktok\.com\/player\/v1\/(\d+)/i);
    if (tiktokPlayerMatch) {
      const videoId = tiktokPlayerMatch[1];
      return `https://www.tiktok.com/share/video/${videoId}`;
    }
    for (const key of Array.from(url.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || ['fbclid', 'gclid', 'mc_cid', 'mc_eid', 'si', 'ref', 'source', 'a'].includes(lower)) {
        url.searchParams.delete(key);
      }
    }
    url.hash = '';
    const normalized = url.toString();
    return normalized.endsWith('/') && url.pathname !== '/' ? normalized.slice(0, -1) : normalized;
  } catch {
    return rawUrl;
  }
}

function extractYoutubeId(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
    let id;
    if (host === 'youtu.be') {
      id = url.pathname.split('/').filter(Boolean)[0];
    } else if (host === 'youtube.com') {
      id = url.searchParams.get('v')
        || url.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{11})/i)?.[1];
    }
    return id && /^[\w-]{11}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

async function fetchJson(url, timeout = METADATA_TIMEOUT) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeout),
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json();
}

function isAllowedInvidiousBase(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !isPrivateHost(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function invidiousBases() {
  const bases = new Set(INVIDIOUS_INSTANCES);
  try {
    const instances = await fetchJson(INVIDIOUS_LIST_URL, 15_000);
    if (Array.isArray(instances)) {
      for (const entry of instances) {
        const [name, info] = Array.isArray(entry) ? entry : [];
        if (!info?.api || info.type !== 'https' || info.monitor?.down) continue;
        const uri = stringValue(info.uri) || `https://${name}`;
        if (isAllowedInvidiousBase(uri)) bases.add(uri.replace(/\/$/, ''));
      }
    }
  } catch {
    // Keep the known API-capable instance as the fallback.
  }
  return [...bases].slice(0, 8);
}

async function fetchYouTubeMetadata(videoId, local = false) {
  const errors = [];
  const bases = await invidiousBases();
  log('fetchYouTubeMetadata', { videoId, baseCount: bases.length, local });
  for (const base of bases) {
    try {
      const query = local ? '?local=true' : '';
      const url = `${base}/api/v1/videos/${encodeURIComponent(videoId)}${query}`;
      const data = await fetchJson(url, 15_000);
      if (data && !/error/i.test(String(data.type ?? '')) && stringValue(data.title)) {
        log('fetchYouTubeMetadata success', { videoId, base });
        return { data, base };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      errors.push(`${new URL(base).hostname}: ${msg}`);
    }
  }
  throw new Error(`YouTube metadata service unavailable. Tried ${bases.length} instances: ${errors.slice(-3).join('; ')}`);
}

function youtubeThumbnailUrls(videoId, data) {
  const sourceThumbnails = ['maxresdefault', 'sddefault', 'hqdefault', 'mqdefault', '0']
    .map(name => `https://i.ytimg.com/vi/${videoId}/${name}.jpg`);
  const provided = Array.isArray(data.videoThumbnails)
    ? data.videoThumbnails.map(item => stringValue(item?.url)).filter(Boolean)
    : [];
  return [...new Set([...sourceThumbnails, ...provided])];
}

function pickYouTubeFormat(data, base) {
  const baseHost = new URL(base).hostname.toLowerCase();
  const formats = [
    ...(Array.isArray(data.formatStreams) ? data.formatStreams : []),
    ...(Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : []),
  ];
  const candidates = formats.map(format => {
    const url = stringValue(format?.url);
    if (!url) return null;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isGoogle = host === 'googlevideo.com' || host.endsWith('.googlevideo.com');
    const isInstance = host === baseHost;
    if (!isGoogle && !isInstance) return null;
    const clen = positiveNumber(format.clen ?? format.contentLength ?? format.size);
    if (clen && clen > MAX_FILE_BYTES) return null;
    const labelHeight = Number(stringValue(format.qualityLabel)?.match(/(\d+)p/)?.[1]) || undefined;
    const height = positiveNumber(format.height) ?? labelHeight;
    const type = stringValue(format.type) ?? '';
    return {
      url,
      isGoogle,
      isInstance,
      isAvc: /avc1|avc3/i.test(type),
      clen,
      width: positiveNumber(format.width),
      height,
      type,
    };
  }).filter(Boolean);

  if (!candidates.length) throw new Error('No usable YouTube stream returned');
  const mp4 = candidates.filter(candidate => /video\/mp4/i.test(candidate.type));
  return (mp4.length ? mp4 : candidates).sort((a, b) => {
    if (a.isGoogle !== b.isGoogle) return Number(b.isGoogle) - Number(a.isGoogle);
    const aPreferred = a.height > 0 && a.height <= 360 ? 1 : 0;
    const bPreferred = b.height > 0 && b.height <= 360 ? 1 : 0;
    if (aPreferred !== bPreferred) return bPreferred - aPreferred;
    if (aPreferred && a.height !== b.height) return b.height - a.height;
    if (a.isAvc !== b.isAvc) return Number(b.isAvc) - Number(a.isAvc);
    return (a.clen ?? Infinity) - (b.clen ?? Infinity);
  })[0];
}

async function downloadYouTube(videoId, tempDir) {
  let { data, base } = await fetchYouTubeMetadata(videoId);
  let format = pickYouTubeFormat(data, base);
  let source;
  let sourceLabel;

  try {
    source = await downloadDirect(format.url, tempDir);
    sourceLabel = format.isGoogle ? 'youtube-direct' : 'youtube-invidious';
  } catch (error) {
    try {
      const local = await fetchYouTubeMetadata(videoId, true);
      const localFormat = pickYouTubeFormat(local.data, local.base);
      const relayOrigin = new URL(localFormat.url).origin;
      source = await downloadDirect(localFormat.url, tempDir, {
        'User-Agent': 'Mozilla/5.0',
        Referer: `${relayOrigin}/`,
      });
      data = local.data;
      format = localFormat;
      sourceLabel = 'youtube-invidious';
    } catch {
      throw error;
    }
  }

  return {
    source,
    metadata: {
      title: stringValue(data.title),
      description: stringValue(data.description),
      uploader: stringValue(data.author),
      duration: positiveNumber(data.lengthSeconds),
      aspectRatio: format.width && format.height ? format.width / format.height : undefined,
      thumbnailUrls: youtubeThumbnailUrls(videoId, data),
    },
    sourceLabel,
  };
}

function runCommand(command, args, timeout = COMMAND_TIMEOUT, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, cwd });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`${command} timed out`));
    }, timeout);

    child.stdout?.on('data', chunk => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr?.on('data', chunk => stderrChunks.push(Buffer.from(chunk)));
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(lastLines(stderr) || `${command} exited with code ${code}`));
    });
  });
}

function lastLines(value) {
  return value.trim().split(/\r?\n/).filter(Boolean).slice(-5).join(' | ');
}

function parseJsonOutput(stdout) {
  const line = stdout.trim().split(/\r?\n/).reverse().find(candidate => candidate.trim().startsWith('{'));
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function positiveNumber(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined;
}

function stringValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

async function fetchMetadata(url) {
  const result = await runCommand('yt-dlp', [
    '--dump-single-json',
    '--skip-download',
    '--no-warnings',
    '--socket-timeout', '20',
    '--sleep-requests', '1',
    '--js-runtimes', 'deno',
    url,
  ], METADATA_TIMEOUT);
  const data = parseJsonOutput(result.stdout);
  if (!data) return {};
  const width = positiveNumber(data.width);
  const height = positiveNumber(data.height);
  const thumbnails = Array.isArray(data.thumbnails)
    ? data.thumbnails.map(item => ({
        url: stringValue(item?.url),
        width: positiveNumber(item?.width),
        height: positiveNumber(item?.height),
      })).filter(item => item.url)
    : [];
  thumbnails.sort((a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0));
  const preferred = stringValue(data.thumbnail);
  const thumbnailUrls = [...new Set([preferred, ...thumbnails.map(item => item.url)].filter(Boolean))];
  const categories = Array.isArray(data.categories) ? data.categories.filter(item => typeof item === 'string') : [];
  return {
    title: stringValue(data.title),
    description: stringValue(data.description),
    category: categories[0] || stringValue(data.category),
    uploader: stringValue(data.channel) || stringValue(data.uploader),
    duration: positiveNumber(data.duration),
    aspectRatio: width && height ? width / height : undefined,
    thumbnailUrls,
  };
}

async function cleanSources(tempDir) {
  const files = await readdir(tempDir);
  await Promise.all(files
    .filter(file => /^source\./i.test(file))
    .map(file => rm(path.join(tempDir, file), { force: true })));
}

async function findSource(tempDir) {
  const files = await readdir(tempDir);
  const file = files.find(name => /^source\.(mp4|webm|mkv|mov|m4v|ogv|ogg)$/i.test(name) && !name.endsWith('.part'));
  return file ? path.join(tempDir, file) : undefined;
}

async function downloadDirect(url, tempDir, headers) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(COMMAND_TIMEOUT),
    ...(headers ? { headers } : {}),
  });
  if (!response.ok) throw new Error(`Direct file returned HTTP ${response.status}`);
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > MAX_FILE_BYTES) throw new Error('Direct file is too large');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_FILE_BYTES) throw new Error('Direct file is too large');
  const contentType = response.headers.get('content-type') ?? '';
  const ext = /webm/i.test(contentType) ? 'webm'
    : /quicktime/i.test(contentType) ? 'mov'
      : /ogg/i.test(contentType) ? 'ogv'
        : 'mp4';
  const target = path.join(tempDir, `source.${ext}`);
  await writeFile(target, buffer);
  return target;
}

async function downloadWithYtDlp(url, tempDir) {
  const common = [
    '--no-playlist',
    '--no-warnings',
    '--socket-timeout', '20',
    '--sleep-requests', '1',
    '--js-runtimes', 'deno',
    '--retries', '2',
    '--max-filesize', '150M',
    '-f', 'bestvideo[height<=720]+bestaudio/best[height<=720]/best',
    '--merge-output-format', 'mp4',
    '-o', path.join(tempDir, 'source.%(ext)s'),
  ];
  const attempts = [
    [...common.slice(0, -2), '--download-sections', `*0-${CLIP_SECONDS}`, '--force-keyframes-at-cuts', ...common.slice(-2), url],
    [...common, url],
  ];

  for (const args of attempts) {
    try {
      await cleanSources(tempDir);
      await runCommand('yt-dlp', args, COMMAND_TIMEOUT, tempDir);
      const source = await findSource(tempDir);
      if (source) return source;
    } catch (error) {
      if (attempts.indexOf(args) === attempts.length - 1) throw error;
    }
  }
  throw new Error('Could not download the video');
}

async function createClip(source, clipPath, posterPath) {
  await runCommand('ffmpeg', [
    '-y', '-i', source,
    '-t', String(CLIP_SECONDS),
    '-an',
    '-vf', `scale='min(${MAX_WIDTH},iw)':-2`,
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    clipPath,
  ]);
  await runCommand('ffmpeg', [
    '-y', '-ss', '0.5', '-i', clipPath,
    '-frames:v', '1', '-q:v', '3', posterPath,
  ]);
  const [clipStats, posterStats] = await Promise.all([stat(clipPath), stat(posterPath)]);
  if (clipStats.size > MAX_CLIP_BYTES) throw new Error('Generated clip is too large');
  if (posterStats.size > MAX_POSTER_BYTES) throw new Error('Generated poster is too large');
}

async function probeMedia(source) {
  try {
    const { stdout } = await runCommand('ffprobe', [
      '-v', 'error',
      '-show_streams',
      '-show_format',
      '-of', 'json',
      source,
    ], COMMAND_TIMEOUT);
    const data = JSON.parse(stdout);
    const video = Array.isArray(data.streams) ? data.streams.find(stream => stream.codec_type === 'video') : undefined;
    const width = positiveNumber(video?.width);
    const height = positiveNumber(video?.height);
    return {
      duration: positiveNumber(data.format?.duration) ?? positiveNumber(video?.duration),
      aspectRatio: width && height ? width / height : undefined,
    };
  } catch {
    return {};
  }
}

async function createPosterFromThumbnails(urls, tempDir, posterPath) {
  for (const url of urls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(METADATA_TIMEOUT) });
      if (!response.ok) continue;
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length) continue;
      const contentType = response.headers.get('content-type') ?? '';
      const ext = /png/i.test(contentType) ? '.png'
        : /webp/i.test(contentType) ? '.webp'
          : /jpe?g/i.test(contentType) ? '.jpg'
            : path.extname(new URL(url).pathname) || '.jpg';
      const thumbnailPath = path.join(tempDir, `thumbnail${ext}`);
      await writeFile(thumbnailPath, buffer);
      await runCommand('ffmpeg', [
        '-y', '-i', thumbnailPath,
        '-frames:v', '1',
        '-vf', `scale='min(${MAX_WIDTH},iw)':-2`,
        '-q:v', '3', posterPath,
      ]);
      return true;
    } catch {
      // Try the next source-designated thumbnail.
    }
  }
  return false;
}

async function generate(rawUrl, id, tempDir) {
  validateUrl(rawUrl);
  let metadata = {};
  let source;
  let sourceLabel;
  const youtubeId = extractYoutubeId(rawUrl);

  if (youtubeId) {
    const youtube = await downloadYouTube(youtubeId, tempDir);
    source = youtube.source;
    metadata = youtube.metadata;
    sourceLabel = youtube.sourceLabel;
  } else {
    try {
      metadata = await fetchMetadata(rawUrl);
    } catch {
      // Some sources allow media download without usable metadata.
    }
    const direct = isDirectMedia(new URL(rawUrl));
    source = direct
      ? await downloadDirect(rawUrl, tempDir)
      : await downloadWithYtDlp(rawUrl, tempDir);
    sourceLabel = direct ? 'direct-file' : 'yt-dlp';
  }

  const probed = await probeMedia(source);
  metadata.duration = metadata.duration ?? probed.duration;
  metadata.aspectRatio = metadata.aspectRatio ?? probed.aspectRatio;
  const clipPath = path.join(tempDir, 'clip.mp4');
  const posterPath = path.join(tempDir, 'poster.jpg');
  await createClip(source, clipPath, posterPath);

  const posterSource = metadata.thumbnailUrls?.length
    && await createPosterFromThumbnails(metadata.thumbnailUrls, tempDir, posterPath)
    ? 'thumbnail'
    : 'frame';

  const previewUrl = await uploadFile(clipPath, `${PREVIEW_PREFIX}${id}.mp4`, 'video/mp4');
  const posterUrl = await uploadFile(posterPath, `${PREVIEW_PREFIX}${id}.jpg`, 'image/jpeg');

  return {
    id,
    sourceUrl: normalizeVideoUrl(rawUrl),
    title: metadata.title,
    description: metadata.description,
    category: metadata.category,
    uploader: metadata.uploader,
    duration: metadata.duration,
    aspectRatio: metadata.aspectRatio,
    previewUrl,
    posterUrl,
    posterSource,
    source: sourceLabel,
    createdAt: new Date().toISOString(),
  };
}

async function uploadFile(filePath, blobPath, contentType) {
  const file = await readFile(filePath);
  return await putObject(blobPath, file, contentType);
}

async function writeJob(job) {
  await putObject(`${JOB_PREFIX}${job.id}.json`, JSON.stringify(job), 'application/json');
}

async function readManifest() {
  try {
    const data = await readJson(MANIFEST_KEY);
    if (data?.version === MANIFEST_VERSION && data.entries && typeof data.entries === 'object') return data;
  } catch {
    // Start from an empty manifest.
  }
  return { version: MANIFEST_VERSION, entries: {} };
}

async function addManifestEntry(result) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const manifest = await readManifest();
    manifest.entries[result.sourceUrl] = result;
    try {
      await putObject(MANIFEST_KEY, JSON.stringify(manifest, null, 2), 'application/json');
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      await delay(300 * (attempt + 1));
    }
  }
}

function isTransient(error) {
  const message = String(error?.message ?? error).toLowerCase();
  return /timeout|timed out|network|socket|connection|fetch failed|econn|429|503|502|temporar|rate.?limit/.test(message);
}

function errorCode(error) {
  const message = String(error?.message ?? error).toLowerCase();
  if (/private|local|host.*not.*allowed|invalid url/.test(message)) return 'INVALID_SOURCE';
  if (/too large|max.?filesize/.test(message)) return 'TOO_LARGE';
  if (/429|403|forbidden|blocked|bot|login|sign in|private|cookies|metadata service unavailable|no usable youtube stream/.test(message)) return 'SOURCE_BLOCKED';
  if (/404|not found|deleted/.test(message)) return 'SOURCE_MISSING';
  if (/timeout|timed out|network|socket|connection|fetch failed/.test(message)) return 'TRANSIENT';
  return 'GENERATION_FAILED';
}

function describeError(error) {
  const code = errorCode(error);
  const messages = {
    INVALID_SOURCE: 'The source URL is not allowed for generation.',
    TOO_LARGE: 'The source file is too large for a local preview.',
    SOURCE_BLOCKED: 'The source blocked automated access or needs account access.',
    SOURCE_MISSING: 'The source link is unavailable.',
    TRANSIENT: 'Preview generation could not reach the source. Try again.',
    GENERATION_FAILED: lastLines(String(error?.message ?? error)) || 'Preview generation failed.',
  };
  const message = messages[code];
  return message.length > 180 ? `${message.slice(0, 179)}…` : message;
}

/** GitHub Actions entry: one job per repository_dispatch event. */
async function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error('Missing GITHUB_EVENT_PATH');
  const event = JSON.parse(await readFile(eventPath, 'utf8'));
  const payload = event.client_payload ?? {};
  const id = typeof payload.jobId === 'string' ? payload.jobId : '';
  const rawUrl = typeof payload.url === 'string' ? payload.url : '';
  await runJob(id, rawUrl);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
