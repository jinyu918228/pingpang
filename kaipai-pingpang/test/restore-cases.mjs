// Run last. Only the disposable database already checked by isolated-mysql.mjs is used.
// The dump stays in memory and the new server is local socket only.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export async function testRestore({
  t, db, dbServer, apiServer, stop, ready, mysql, home, temp, options, user, password, port, database, info
}) {
  const host = '127.0.0.1';
  const mysqld = join(home, 'bin', 'mysqld');
  assert.equal(database, 'kaipai_pingpang');
  assert.equal(resolve(info.dir), join(temp, 'data'));
  await t.test('清理后备份，还原到另一台空白隔离实例并逐表核对', async () => {
    await stop(apiServer);
    const hash = s=>createHash('sha256').update(s).digest('hex');
    const target = join(temp,'restored');
    const socket = join(temp,'target.sock');
    const opts=['--no-defaults','--basedir='+home,'--datadir='+target,'--tmpdir='+temp,
      '--socket='+socket,'--pid-file='+join(temp,'target.pid'),'--skip-networking','--mysqlx=OFF',
      '--skip-log-bin','--skip-name-resolve','--secure-file-priv=NULL'];
    const pw=randomBytes(24).toString('hex');
    const bootstrapFile=join(temp,'target-init.sql');
    const srcFile=join(temp,'src.cnf'), dstFile=join(temp,'dst.cnf');
    const client=async(file, params)=>writeFile(file, '[client]\n'+params+'\n',{mode:0o600,flag:'wx'});
    const q=async(c,sql)=>(await c.query(sql))[0];
    const scalar=async(c,sql)=>Object.values((await q(c,sql))[0])[0];
    const id=s=>{assert.match(s,/^[a-z_0-9]+$/i);return '\x60'+s+'\x60'};
    let server, clone, buf;
    const check=async(c)=>{
      const tables=(await q(c,"SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME")).map(r=>r.t);
      assert.equal(tables.length,58);
      const byTable={};
      for(const name of tables){
        const tn=id(name);
        const ddl=(await q(c,'SHOW CREATE TABLE '+tn))[0]['Create Table'];
        // mysqldump may spell out an implicit utf8mb4. Check actual column metadata below.
        const cols=(await q(c,'SHOW COLUMNS FROM '+tn)).map(({Field})=>'HEX(CAST('+id(Field)+' AS BINARY))').join(',');
        const rows=(await c.query({sql:'SELECT '+cols+' FROM '+tn,rowsAsArray:true}))[0];
        const digests=rows.map(row=>hash(JSON.stringify(row))).sort();
        byTable[name]={rows:rows.length,ddl:hash(ddl.replaceAll('CHARACTER SET utf8mb4 COLLATE utf8mb4_bin','COLLATE utf8mb4_bin')),data:hash(digests.join('\n'))};
      }
      const types=await q(c,"SELECT TABLE_NAME,COLUMN_NAME,ORDINAL_POSITION,COLUMN_TYPE,CHARACTER_SET_NAME,COLLATION_NAME,IS_NULLABLE,COLUMN_DEFAULT,EXTRA,GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION");
      const indexes=await q(c,'SELECT TABLE_NAME,INDEX_NAME,NON_UNIQUE,SEQ_IN_INDEX,COLUMN_NAME,COLLATION,SUB_PART,INDEX_TYPE,IS_VISIBLE,EXPRESSION FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX');
      const constraints=await q(c,'SELECT TABLE_NAME,CONSTRAINT_NAME,CONSTRAINT_TYPE,ENFORCED FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,CONSTRAINT_TYPE,CONSTRAINT_NAME');
      const details=await q(c,'SELECT TABLE_NAME,CONSTRAINT_NAME,COLUMN_NAME,ORDINAL_POSITION,REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,CONSTRAINT_NAME,ORDINAL_POSITION');
      const fk=Object.values(Object.groupBy(details.filter(x=>x.REFERENCED_TABLE_NAME),x=>x.TABLE_NAME+'.'+x.CONSTRAINT_NAME));
      for (const group of fk) {
        const [x]=group;
        const joinOn=group.map(v=>'a.'+id(v.COLUMN_NAME)+'=b.'+id(v.REFERENCED_COLUMN_NAME)).join(' AND ');
        const present=group.map(v=>'a.'+id(v.COLUMN_NAME)+' IS NOT NULL').join(' AND ');
        assert.equal(await scalar(c,'SELECT COUNT(*) FROM '+id(x.TABLE_NAME)+' a LEFT JOIN '+id(x.REFERENCED_TABLE_NAME)+' b ON '+joinOn+' WHERE '+present+' AND b.'+id(x.REFERENCED_COLUMN_NAME)+' IS NULL'),0);
      }
      const cert=await scalar(c,"SELECT COUNT(*) FROM casework WHERE kind='certify' AND status IN ('approved','rejected') AND detail='材料已到期' AND payload IS NULL AND reply IS NULL");
      const appeal=await scalar(c,"SELECT COUNT(*) FROM casework WHERE kind='appeal' AND status='closed' AND detail='材料已到期' AND payload IS NULL AND reply IS NULL");
      assert.ok(cert>=66 && appeal>=1);
      assert.equal(await scalar(c,"SELECT COUNT(*) FROM casework WHERE detail='材料已到期' AND (payload IS NOT NULL OR reply IS NOT NULL)"),0);
      assert.equal(await scalar(c,"SELECT COUNT(*) FROM clubs WHERE name='材料清理模拟馆' AND verified=1"),1);
      const games=await scalar(c,"SELECT m.games FROM matches m JOIN events e ON m.event_id=e.id WHERE e.title='材料清理模拟赛' AND m.status='confirmed'");
      assert.deepEqual(games,[[11,3],[11,5]]);
      const pending=await scalar(c,"SELECT COUNT(*) FROM casework WHERE kind IN ('certify','appeal') AND status='pending' AND payload IS NOT NULL");
      assert.ok(pending>=2);
      return {columns:types.length,tables:tables.length,rows:Object.values(byTable).reduce((a,t)=>a+t.rows,0),
        indexes:new Set(indexes.map(r=>r.TABLE_NAME+'.'+r.INDEX_NAME)).size,
        constraints:Object.fromEntries(Object.entries(Object.groupBy(constraints,r=>r.CONSTRAINT_TYPE)).map(([key,rows])=>[key,rows.length])),
        foreignKeysChecked:fk.length,orphanRows:0, expiredCerts:cert,expiredAppeals:appeal,retainedPending:pending,
        verifiedClub:true,scorePreserved:true,metadataSHA256:hash(JSON.stringify([types,indexes,constraints,details])),byTable};
    };
    try {
      const sourceUUID=await scalar(db,'SELECT @@server_uuid');
      const before=await check(db);
      await client(srcFile,'user='+user+'\npassword='+password+'\nprotocol=TCP\nhost='+host+'\nport='+port);
      buf=execFileSync(join(home,'bin','mysqldump'),['--defaults-file='+srcFile,'--no-login-paths','--single-transaction','--quick','--hex-blob','--skip-lock-tables','--skip-add-locks','--no-tablespaces','--set-gtid-purged=OFF','--default-character-set=utf8mb4',database],{...options,timeout:30000,maxBuffer:128*1024*1024,stdio:'pipe'});
      await rm(srcFile);
      assert.ok(buf.length>0);
      db.destroy();
      await stop(dbServer);
      execFileSync(mysqld,[...opts,'--initialize-insecure'],{...options,timeout:60000,stdio:'pipe'});
      await writeFile(bootstrapFile,["ALTER USER 'root'@'localhost' ACCOUNT LOCK;",'CREATE DATABASE '+database+' CHARACTER SET utf8mb4;', "CREATE USER 'restore'@'localhost' IDENTIFIED BY '"+pw+"';","GRANT ALL ON \x60kaipai\\_pingpang\x60.* TO 'restore'@'localhost';"].join('\n')+'\n',{mode:0o600,flag:'wx'});
      server=spawn(mysqld,[...opts,'--init-file='+bootstrapFile],options);
      await ready(server,/ready for connections/i,'还原专用 MySQL');
      await rm(bootstrapFile);
      clone=await mysql.createConnection({socketPath:socket,user:'restore',password:pw,database});
      assert.equal(resolve(await scalar(clone,'SELECT @@datadir')),target);
      assert.equal(await scalar(clone,'SELECT VERSION()'),info.version);
      assert.notEqual(await scalar(clone,'SELECT @@server_uuid'),sourceUUID);
      assert.equal(await scalar(clone,'SELECT @@skip_networking'),1);
      assert.deepEqual(await q(clone,'SHOW TABLES'),[]);
      await client(dstFile,'user=restore\npassword='+pw+'\nprotocol=SOCKET\nsocket='+socket);
      execFileSync(join(home,'bin','mysql'),['--defaults-file='+dstFile,'--no-login-paths','--default-character-set=utf8mb4','--binary-mode',database],{...options,timeout:30000,input:buf,stdio:'pipe'});
      await rm(dstFile);
      const after=await check(clone);
      assert.deepEqual(after,before);
      const {byTable,...summary}=after;
      t.diagnostic(JSON.stringify({version:info.version,...summary}));
    } finally {
      buf?.fill(0);
      clone?.destroy();
      await stop(server);
    }
  });
}
