import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { backupDatabase } from './backup-db.mjs';
import { restoreDatabase } from './restore-db.mjs';

export async function verifyRestore(source, root) {
  const directory = await mkdtemp(join(tmpdir(), 'wecertify-restore-test-'));
  const dest = await PGlite.create();
  try {
    await migrate(drizzle(dest), { migrationsFolder: join(root,'drizzle') });
    const [user, event, cert, batch] = Array.from({length:4}, () => randomUUID());
    const hash = createHash('sha256').update(cert).digest('hex');
    await source.query("insert into users(id,email,name) values ($1,'issuer@example.test','Fixture')",[user]);
    await source.query("insert into events(id,user_id,name) values ($1,$2,'Fixture')",[event,user]);
    await source.query("insert into certificates(id,user_id,event_id,recipient_name,token_hash,mail_status,mail_prior_accepted) values ($1,$2,$3,'Recipient',$4,'unknown',true)",[cert,user,event,hash]);
    await source.query("insert into mail_batches(id,user_id,event_id,sender_email,sender_name,mail_preferences,total_items,status) values ($1,$2,$3,'issuer@example.test','Fixture','{}',1,'running')",[batch,user,event]);
    await source.query("insert into mail_batch_items(batch_id,user_id,certificate_id,recipient_order,status) values ($1,$2,$3,0,'sending')",[batch,user,cert]);
    await source.query("insert into platform_notices(to_email,subject,body) values ('issuer@example.test','Fixture','Synthetic report')");
    const archive = await backupDatabase(source, directory, 'fixture');
    await restoreDatabase(dest,archive);
    const { rows: [result] } = await dest.query(`select c.id,c.token_hash,c.mail_prior_accepted,b.status as batch,i.status as item,n.status as notice
      from certificates c join mail_batch_items i on i.certificate_id=c.id join mail_batches b on b.id=i.batch_id cross join platform_notices n`);
    assert.deepEqual(result,{id:cert,token_hash:hash,mail_prior_accepted:true,batch:'paused_auth',item:'unknown',notice:'held'});
    await assert.rejects(restoreDatabase(dest,archive),/empty migrated database/);
    const clean = await PGlite.create();
    try {
      await migrate(drizzle(clean), { migrationsFolder: join(root,'drizzle') });
      const file = join(archive, 'certificates.ndjson');
      const original = await readFile(file, 'utf8');
      await writeFile(file, original.replace('Recipient', 'Changed recipient'));
      await assert.rejects(restoreDatabase(clean,archive), /checksum/);
      assert.equal((await clean.query('select count(*)::int as n from users')).rows[0].n,0);
    } finally { await clean.close(); }
    console.log('Restore drill passed: IDs, prior acceptance and history survived; no automatic replay.');
  } finally {
    await dest.close();
    await rm(directory,{recursive:true,force:true});
  }
}
