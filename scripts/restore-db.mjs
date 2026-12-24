#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { isEntry, withSnapshotDatabase, reportSnapshotFailure, snapshotTables, SnapshotInputError } from './db-snapshot.mjs';

async function* snapshotRows(directory,table,manifest) {
  const expected = manifest?.tables?.[table];
  const streamed = manifest?.version === 2;
  const file = path.join(directory,`${table}.${streamed ? 'ndjson' : 'json'}`);
  if (!fs.existsSync(file)) {
    if (expected !== undefined) throw new SnapshotInputError(`Missing ${table} data`);
    return;
  }
  let count = 0;
  if (streamed) {
    const digest = createHash('sha256');
    const input = fs.createReadStream(file);
    input.on('data', chunk => digest.update(chunk));
    try {
      for await (const line of createInterface({input,crlfDelay:Infinity})) {
        yield JSON.parse(line);
        count++;
      }
    } finally { input.destroy(); }
    if (digest.digest('hex') !== manifest.checksums?.[table]) throw new SnapshotInputError(`Invalid ${table} checksum`);
  } else {
    const rows = JSON.parse(await fs.promises.readFile(file,'utf8'));
    if (!Array.isArray(rows)) throw new SnapshotInputError(`Invalid ${table} data`);
    yield* rows;
    count = rows.length;
  }
  if (expected !== undefined && expected !== count) throw new SnapshotInputError(`Invalid ${table} row count`);
}

function restoreRecord(table,spec,row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new SnapshotInputError(`Invalid ${table} row`);
  const record = {};
  for (const col of spec.columns.split(' ')) {
    const camel = col.replace(/_([a-z])/g,(_,char) => char.toUpperCase());
    if (Object.hasOwn(row,col)) record[col]=row[col];
    else if (Object.hasOwn(row,camel)) record[col]=row[camel];
  }
  if (!record[spec.key]) throw new SnapshotInputError(`Missing ${spec.key} in ${table}`);
  if (table === 'users') {
    record.sessions_valid_after = new Date().toISOString();
    if (record.email_verified == null) record.email_verified = Boolean(record.google_subject) || record.role === 'admin';
  }
  if (table === 'certificates') {
    const uncertainHistory = record.mail_status === 'sending' || record.mail_status === 'unknown';
    if (record.mail_status == null || ['pending','sending','failed'].includes(record.mail_status)) {
      record.mail_status='unknown';
      record.mail_detail='Recovered from a snapshot. Check Gmail Sent before authorizing another send.';
    }
    if (record.mail_status === 'unknown' && record.mail_prior_accepted === undefined && (uncertainHistory || record.mail_gmail_id)) {
      record.mail_prior_accepted = true;
      record.mail_detail = 'This legacy snapshot cannot exclude a previous acceptance. Check Gmail Sent before an explicit resend.';
    }
  }
  if (table==='mail_batches' && !['completed','cancelled','failed'].includes(record.status)) {
    record.status=record.status==='cancelling' ? 'cancelled':'paused_auth';
    record.status_reason='Restored from backup. Review delivery history before authorizing further sends.';
  }
  if (table==='mail_batch_items' && record.status==='sending') record.status='unknown';
  if (table==='mail_batch_items' && record.status==='rendering') record.status='queued';
  if (table==='platform_notices' && record.status==='queued') record.status='held';
  if (table==='platform_notices' && record.status==='sent') record.body='';
  return record;
}

export async function restoreDatabase(client,directory,adminEmail) {
  const manifestFile = path.join(directory,'manifest.json');
  const manifest = fs.existsSync(manifestFile) ? JSON.parse(await fs.promises.readFile(manifestFile,'utf8')) : null;
  if (manifest?.version && manifest.version!==2) throw new SnapshotInputError('Unsupported snapshot format');
  const tables = Object.keys(snapshotTables);
  if (manifest?.version === 2 && tables.some(table => !Number.isSafeInteger(manifest.tables?.[table]) || manifest.tables[table] < 0 || !/^[a-f0-9]{64}$/.test(manifest.checksums?.[table] ?? ''))) {
    throw new SnapshotInputError('The snapshot manifest is missing table counts or checksums.');
  }
  if (!tables.some(t => fs.existsSync(path.join(directory,`${t}.${manifest?.version===2?'ndjson':'json'}`)))) throw new SnapshotInputError('No supported snapshot files');
  await client.query('BEGIN');
  try {
    await client.query(`LOCK TABLE ${tables.map(t=>`public.${t}`).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
    const {rows:[state]} = await client.query(`SELECT ${tables.map(t=>`exists(select from public.${t})`).join(' OR ')} AS occupied`);
    if (state.occupied) throw new SnapshotInputError('Restore requires an empty migrated database.');
    let legacyOwner;
    for (const [table,spec] of Object.entries(snapshotTables)) {
      let batch = [], columns = '', bytes = 0;
      const flush = async () => {
        if (!batch.length) return;
        await client.query(`INSERT INTO public.${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::public.${table},$1::jsonb)`,[JSON.stringify(batch)]);
        batch=[]; bytes=0;
      };
      for await (const raw of snapshotRows(directory,table,manifest)) {
        const row = restoreRecord(table,spec,raw);
        if (spec.legacyOwner && !row.user_id) {
          if (!adminEmail) throw new SnapshotInputError('Set ADMIN_EMAIL to restore legacy rows without an owner.');
          if (!legacyOwner) {
            await client.query("insert into users(email,name,role) values($1,'Admin','admin') on conflict(email) do nothing",[adminEmail]);
            legacyOwner=(await client.query('select id from users where email=$1',[adminEmail])).rows[0].id;
          }
          row.user_id=legacyOwner;
        }
        const shape=Object.keys(row).sort().map(col=>`"${col}"`).join(', ');
        const size=Buffer.byteLength(JSON.stringify(row));
        if (columns!==shape || batch.length>=50 || bytes+size>4_000_000) await flush();
        columns=shape; bytes+=size; batch.push(row);
      }
      await flush();
    }
    await client.query("update mail_batch_items i set status='cancelled' from mail_batches b where b.id=i.batch_id and b.status='cancelled' and i.status='queued'");
    const {rows:[integrity]} = await client.query(`select
      exists(select from certificates c join events e on e.id=c.event_id where c.user_id<>e.user_id) or
      exists(select from registration_batches r join events e on e.id=r.event_id where r.user_id<>e.user_id) or
      exists(select from mail_batches b join events e on e.id=b.event_id where b.user_id<>e.user_id) or
      exists(select from mail_batch_items i join mail_batches b on b.id=i.batch_id join certificates c on c.id=i.certificate_id
        where i.user_id<>b.user_id or i.user_id<>c.user_id or c.event_id is distinct from b.event_id) as invalid`);
    if (integrity.invalid) throw new SnapshotInputError('Inconsistent snapshot ownership.');
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}

if (isEntry(import.meta.url)) withSnapshotDatabase(async (client,host) => {
  const args=process.argv.slice(2);
  if (!args.includes('--yes')) throw new SnapshotInputError(`Restore writes to ${host}. Pass --yes to confirm.`);
  const directory=path.resolve(args.find(a=>!a.startsWith('--')) || 'backups/latest');
  await restoreDatabase(client,directory,process.env.ADMIN_EMAIL?.trim().toLowerCase());
  console.log(`Database restore completed on ${host}.`);
}).catch(error=>reportSnapshotFailure('Restore',error));
