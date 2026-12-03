// OutClass region move, step 3: copy every Storage bucket and file to the new project.
// Run through copy-storage.sh, which asks for the keys without echoing them.
// Read-only against the old project. Skips files that already exist in the new one, so it is safe to re-run.
import { createClient } from '@supabase/supabase-js';

const { OLD_URL, OLD_KEY, NEW_URL, NEW_KEY } = process.env;
if (!OLD_URL || !OLD_KEY || !NEW_URL || !NEW_KEY) {
  console.error('Run this through scripts/region-move/copy-storage.sh');
  process.exit(1);
}
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const oldSb = createClient(OLD_URL, OLD_KEY, opts);
const newSb = createClient(NEW_URL, NEW_KEY, opts);

async function listAll(sb, bucket, prefix = '') {
  const files = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await sb.storage
      .from(bucket)
      .list(prefix, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
    if (error) throw new Error(`list ${bucket}/${prefix}: ${error.message}`);
    for (const item of data) {
      const path = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) files.push(...(await listAll(sb, bucket, path))); // a folder
      else files.push({ path, meta: item.metadata ?? {} });
    }
    if (data.length < 1000) break;
  }
  return files;
}

const { data: oldBuckets, error: bucketError } = await oldSb.storage.listBuckets();
if (bucketError) throw bucketError;
const { data: newBuckets } = await newSb.storage.listBuckets();
const existing = new Set((newBuckets ?? []).map((b) => b.id));

let mismatch = false;
for (const b of oldBuckets) {
  if (!existing.has(b.id)) {
    const { error } = await newSb.storage.createBucket(b.id, {
      public: b.public,
      fileSizeLimit: b.file_size_limit ?? undefined,
      allowedMimeTypes: b.allowed_mime_types ?? undefined,
    });
    if (error) throw new Error(`create bucket ${b.id}: ${error.message}`);
    console.log(`Created bucket ${b.id} (public=${b.public})`);
  }

  const oldFiles = await listAll(oldSb, b.id);
  const already = new Set((await listAll(newSb, b.id)).map((f) => f.path));
  let copied = 0;
  for (const f of oldFiles) {
    if (already.has(f.path)) continue;
    const { data: blob, error: dlError } = await oldSb.storage.from(b.id).download(f.path);
    if (dlError) throw new Error(`download ${b.id}/${f.path}: ${dlError.message}`);
    const cache = String(f.meta.cacheControl ?? '').match(/\d+/)?.[0];
    const { error: upError } = await newSb.storage.from(b.id).upload(f.path, blob, {
      contentType: f.meta.mimetype || blob.type || undefined,
      cacheControl: cache,
      upsert: false,
    });
    if (upError) throw new Error(`upload ${b.id}/${f.path}: ${upError.message}`);
    copied++;
  }
  const finalCount = (await listAll(newSb, b.id)).length;
  const ok = finalCount === oldFiles.length;
  if (!ok) mismatch = true;
  console.log(`${ok ? 'OK ' : 'MISMATCH'} ${b.id}: ${oldFiles.length} in old, ${finalCount} in new (${copied} copied now)`);
}

console.log(mismatch ? 'Some buckets differ; re-run to retry.' : 'All Storage files copied. Tell Claude storage is done.');
process.exit(mismatch ? 1 : 0);
