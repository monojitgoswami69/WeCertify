#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isEntry, withSnapshotDatabase, reportSnapshotFailure, snapshotTables } from './db-snapshot.mjs';

function artworkKey(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return null;
  return new URL(value).pathname.match(/\/(designs\/[^/]+\/[^/]+)$/)?.[1] ?? null;
}

export async function backupDatabase(client, root, databaseHost) {
  await fs.mkdir(root, { recursive:true, mode:0o700 });
  const temp = await fs.mkdtemp(path.join(root,'.backup-'));
  const timestamp = new Date().toISOString();
  const name = `backup-${timestamp.replace(/[:.]/g,'-')}-${randomUUID().slice(0,8)}`;
  const directory = path.join(root,name);
  const link = path.join(root,`.latest-${randomUUID()}`);
  const latest = path.join(root,'latest');
  const tables = {}, checksums = {};
  const artwork = new Set();
  let displaced;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const [table,spec] of Object.entries(snapshotTables)) {
      const output = await fs.open(path.join(temp,`${table}.ndjson`),'wx',0o600);
      const digest = createHash('sha256');
      tables[table] = 0;
      try {
        const columns = spec.columns.split(' ').map(key => `"${key}"`).join(', ');
        await client.query(`DECLARE snapshot_rows NO SCROLL CURSOR FOR SELECT row_to_json(r)::text AS line FROM (SELECT ${columns} FROM public.${table}) r`);
        for (;;) {
          const { rows } = await client.query('FETCH FORWARD 8 FROM snapshot_rows');
          if (!rows.length) break;
          for (const {line} of rows) {
            const text = line+'\n';
            await output.writeFile(text);
            digest.update(text);
            tables[table]++;
            if (table === 'events' || table === 'templates') {
              const row = JSON.parse(line);
              for (const url of [row.image_data,row.issued_design?.imageData,row.issued_design?.previewImageData]) {
                const key = artworkKey(url);
                if (key) artwork.add(key);
              }
            }
          }
        }
        await client.query('CLOSE snapshot_rows');
        checksums[table] = digest.digest('hex');
      } finally { await output.close(); }
    }
    await client.query('COMMIT');
    await fs.writeFile(path.join(temp,'manifest.json'),JSON.stringify({ version:2,timestamp,databaseHost,tables,checksums,
      artworkKeys:[...artwork].sort(), excludedTables:['google_credentials','mail_batch_oauth_handoffs','request_windows','session','account','verification'],
      excludedAssets:['R2 artwork is stored separately. Compare the bucket inventory before releasing a restore.'],
      summary:{ totalCertificates:tables.certificates,totalTemplates:tables.templates } },null,2), {mode:0o600});
    await fs.rename(temp,directory);
    await fs.symlink(name,link,'dir');
    if ((await fs.lstat(latest).catch(e => { if (e.code !== 'ENOENT') throw e; }))?.isDirectory()) {
      displaced = path.join(root,`previous-latest-${randomUUID()}`);
      await fs.rename(latest,displaced);
    }
    await fs.rename(link,latest);
    return directory;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (displaced) await fs.rename(displaced,latest);
    throw error;
  } finally {
    await fs.rm(link,{force:true});
    await fs.rm(temp,{recursive:true,force:true});
  }
}

if (isEntry(import.meta.url)) withSnapshotDatabase((client,host) => backupDatabase(client,path.resolve('backups'),host))
  .then(directory => console.log(`Database snapshot saved to ${directory}`)).catch(error => reportSnapshotFailure('Backup',error));
