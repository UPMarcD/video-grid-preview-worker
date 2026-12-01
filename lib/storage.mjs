/**
 * Storage adapter for the preview worker.
 *
 * Every object-store touch goes through this module so the backend can move
 * (Vercel Blob today, Cloudflare R2 in phase 2) without editing worker.mjs.
 */
import { list, put } from '@vercel/blob';

/** Write an object and return its public URL. */
export async function putObject(pathname, body, contentType) {
  const { url } = await put(pathname, body, {
    access: 'public',
    addRandomSuffix: false,
    contentType,
  });
  return url;
}

/** Find one object by exact pathname, or null when it is not there. */
export async function findObject(pathname) {
  const { blobs } = await list({ prefix: pathname, limit: 10 });
  return blobs.find(blob => blob.pathname === pathname) ?? null;
}

/** Public store host, from BLOB_PUBLIC_BASE or the read-write token. */
function storeBase() {
  const explicit = process.env.BLOB_PUBLIC_BASE?.trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  const token = process.env.BLOB_READ_WRITE_TOKEN?.trim();
  // Token shape: vercel_blob_rw_<storeId>_<secret>
  const match = token?.match(/^vercel_blob_rw_([A-Za-z0-9]+)_/);
  return match ? `https://${match[1]}.public.blob.vercel-storage.com` : null;
}

/**
 * Read and parse a JSON object by pathname, or null when it is missing.
 * Uses the derived public URL first so a job does not cost a billed list().
 */
export async function readJson(pathname) {
  const base = storeBase();
  if (base) {
    try {
      const response = await fetch(`${base}/${pathname}`, { cache: 'no-store' });
      if (response.ok) return await response.json();
    } catch {
      // Fall through to the listing path.
    }
  }
  const blob = await findObject(pathname);
  if (!blob) return null;
  const response = await fetch(blob.url, { cache: 'no-store' });
  if (!response.ok) return null;
  return await response.json();
}
