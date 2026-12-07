/**
 * DEUCE OS — Persistent Image Cache & Supabase Storage Migration Utility
 *
 * Eliminates base64 images from Postgres tables by:
 * 1. Compressing images to WebP (with JPEG fallback) + generating thumbnails.
 * 2. Computing SHA-256 content hashes for duplicate detection & immutable URLs.
 * 3. Uploading to Supabase Storage ('deuce-media' bucket) with Cache-Control headers.
 * 4. Caching fetched/uploaded images persistently in IndexedDB ('DeuceImageCache').
 */

import Dexie, { Table } from 'dexie';
import { supabase, isSupabaseConfigured } from './supabase';
import { supabaseTelemetry } from './supabaseTelemetry';

export const MEDIA_BUCKET = 'deuce-media';

export interface CachedImageEntry {
  key: string; // URL or content hash
  url: string;
  hash: string;
  version: number;
  dataUrl: string;
  sizeBytes: number;
  updatedAt: string;
  lastAccessedAt: string;
}

class ImageCacheDB extends Dexie {
  images!: Table<CachedImageEntry, string>;

  constructor() {
    super('DeuceImageCache');
    this.version(1).stores({
      images: 'key, hash, lastAccessedAt',
    });
  }
}

const imageCacheDb = new ImageCacheDB();

export async function computeStringHash(input: string): Promise<string> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const data = new TextEncoder().encode(input);
      const hashBuffer = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 24);
    }
  } catch {}
  // Fallback deterministic hash
  let h = 0;
  for (let i = 0; i < input.length; i++) {
    h = (Math.imul(31, h) + input.charCodeAt(i)) | 0;
  }
  return `h_${Math.abs(h).toString(16)}`;
}

/**
 * Converts a File or DataURL into a compressed WebP (or JPEG fallback) Blob + DataURL.
 */
export async function compressToOptimizedBlob(
  source: File | string,
  maxWidth = 1000,
  maxHeight = 1000,
  quality = 0.78
): Promise<{ blob: Blob; dataUrl: string; mimeType: string }> {
  const srcDataUrl =
    typeof source === 'string'
      ? source
      : await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = (e) => resolve(typeof e.target?.result === 'string' ? e.target.result : '');
          reader.onerror = () => resolve('');
          reader.readAsDataURL(source);
        });

  if (!srcDataUrl) {
    throw new Error('Failed to read image source');
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      let width = img.width;
      let height = img.height;

      if (width > maxWidth) {
        height = Math.round((height * maxWidth) / width);
        width = maxWidth;
      }
      if (height > maxHeight) {
        width = Math.round((width * maxHeight) / height);
        height = maxHeight;
      }

      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Canvas context unavailable'));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);

      // Prefer WebP if supported
      const webpDataUrl = canvas.toDataURL('image/webp', quality);
      const useWebp = webpDataUrl.startsWith('data:image/webp');
      const mimeType = useWebp ? 'image/webp' : 'image/jpeg';
      const finalDataUrl = useWebp ? webpDataUrl : canvas.toDataURL('image/jpeg', quality);

      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve({ blob, dataUrl: finalDataUrl, mimeType });
          } else {
            reject(new Error('Canvas toBlob failed'));
          }
        },
        mimeType,
        quality
      );
    };
    img.onerror = () => reject(new Error('Invalid image data'));
    img.src = srcDataUrl;
  });
}

/**
 * Uploads an image (File or base64 DataURL) to Supabase Storage ('deuce-media')
 * with deduplication via content hash and persistent local caching.
 * Falls back to compressed DataURL if Supabase Storage is unavailable.
 */
export async function uploadAndCacheImage(
  source: File | string,
  folder: 'activities' | 'menu' | 'vendors' | 'general' = 'general'
): Promise<{ url: string; hash: string; uploadedToStorage: boolean }> {
  const { blob, dataUrl, mimeType } = await compressToOptimizedBlob(source, 1000, 1000, 0.78);
  const hash = await computeStringHash(dataUrl);
  const ext = mimeType === 'image/webp' ? 'webp' : 'jpg';
  const storagePath = `${folder}/${hash}.${ext}`;
  const now = new Date().toISOString();

  // Check if already cached locally with same hash
  const existing = await imageCacheDb.images.where('hash').equals(hash).first();
  if (existing && existing.url && !existing.url.startsWith('data:')) {
    return { url: existing.url, hash, uploadedToStorage: true };
  }

  if (isSupabaseConfigured && supabase && (typeof navigator === 'undefined' || navigator.onLine)) {
    try {
      const { error } = await supabase.storage
        .from(MEDIA_BUCKET)
        .upload(storagePath, blob, {
          contentType: mimeType,
          cacheControl: '31536000',
          upsert: true,
        });

      if (!error) {
        const { data: pubData } = supabase.storage.from(MEDIA_BUCKET).getPublicUrl(storagePath);
        const publicUrl = pubData?.publicUrl || '';
        if (publicUrl) {
          supabaseTelemetry.recordWrite('storage', 1, blob.size);
          await imageCacheDb.images.put({
            key: publicUrl,
            url: publicUrl,
            hash,
            version: 1,
            dataUrl,
            sizeBytes: blob.size,
            updatedAt: now,
            lastAccessedAt: now,
          });
          return { url: publicUrl, hash, uploadedToStorage: true };
        }
      } else {
        supabaseTelemetry.logErrorRateLimited(`storage:upload:${error.message}`, `Storage upload skipped (${error.message})`);
      }
    } catch {}
  }

  // Offline / unconfigured fallback: cache locally and return compressed dataUrl
  await imageCacheDb.images.put({
    key: hash,
    url: dataUrl,
    hash,
    version: 1,
    dataUrl,
    sizeBytes: blob.size,
    updatedAt: now,
    lastAccessedAt: now,
  });

  return { url: dataUrl, hash, uploadedToStorage: false };
}

/**
 * Safely migrates existing base64 images in Supabase tables (`activities`, `menu_items`, `food_vendors`)
 * to Supabase Storage. Verifies the uploaded URL before replacing the database reference.
 */
export async function migrateBase64ImagesToStorage(): Promise<{
  migratedCount: number;
  skippedCount: number;
  errors: string[];
}> {
  const result = { migratedCount: 0, skippedCount: 0, errors: [] as string[] };
  if (!isSupabaseConfigured || !supabase) {
    result.errors.push('Supabase is not configured.');
    return result;
  }

  const targets: Array<{ table: string; folder: 'activities' | 'menu' | 'vendors' }> = [
    { table: 'activities', folder: 'activities' },
    { table: 'menu_items', folder: 'menu' },
    { table: 'food_vendors', folder: 'vendors' },
  ];

  for (const { table, folder } of targets) {
    try {
      const { data: rows, error } = await supabase.from(table).select('id,image');
      if (error || !rows) {
        result.errors.push(`${table}: ${error?.message || 'No data'}`);
        continue;
      }

      for (const row of rows as Array<{ id: string; image?: string }>) {
        if (!row.image || !row.image.startsWith('data:image/')) {
          result.skippedCount++;
          continue;
        }
        try {
          const uploaded = await uploadAndCacheImage(row.image, folder);
          if (!uploaded.uploadedToStorage || !uploaded.url.startsWith('http')) {
            result.errors.push(`${table}/${row.id}: Upload did not return Storage URL (bucket '${MEDIA_BUCKET}' may not exist)`);
            continue;
          }

          // Verify uploaded URL is reachable before replacing old reference
          const verifyRes = await fetch(uploaded.url, { method: 'HEAD' });
          if (!verifyRes.ok) {
            result.errors.push(`${table}/${row.id}: Verification failed (HTTP ${verifyRes.status})`);
            continue;
          }

          const { error: updErr } = await supabase
            .from(table)
            .update({ image: uploaded.url, updatedAt: new Date().toISOString() })
            .eq('id', row.id);

          if (updErr) {
            result.errors.push(`${table}/${row.id}: DB update failed (${updErr.message})`);
          } else {
            result.migratedCount++;
          }
        } catch (itemErr: any) {
          result.errors.push(`${table}/${row.id}: ${itemErr?.message || String(itemErr)}`);
        }
      }
    } catch (tblErr: any) {
      result.errors.push(`${table}: ${tblErr?.message || String(tblErr)}`);
    }
  }

  supabaseTelemetry.addHistory(
    'sync',
    'storage',
    `Base64 migration finished: ${result.migratedCount} migrated, ${result.skippedCount} skipped, ${result.errors.length} errors`
  );
  return result;
}

export async function getImageCacheStats(): Promise<{ count: number; totalBytes: number }> {
  try {
    const all = await imageCacheDb.images.toArray();
    const totalBytes = all.reduce((sum, item) => sum + (item.sizeBytes || 0), 0);
    return { count: all.length, totalBytes };
  } catch {
    return { count: 0, totalBytes: 0 };
  }
}

/**
 * Clears cached images not accessed within `olderThanDays` (default 0 = clear all cached thumbnails).
 * Never touches operational syncQueue or business records.
 */
export async function clearUnusedImageCache(olderThanDays = 0): Promise<number> {
  try {
    if (olderThanDays <= 0) {
      const count = await imageCacheDb.images.count();
      await imageCacheDb.images.clear();
      return count;
    }
    const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
    const oldKeys = await imageCacheDb.images
      .where('lastAccessedAt')
      .below(cutoff)
      .primaryKeys();
    await imageCacheDb.images.bulkDelete(oldKeys);
    return oldKeys.length;
  } catch {
    return 0;
  }
}
