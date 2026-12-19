// A silent first handshake exercises the real mysql2 timer, without stopping a live database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {connect, createServer} from 'node:net';
import {fileURLToPath} from 'node:url';
import {isolatedDatabase, host, ready, stop, appId} from './isolated-fixture.mjs';

test('首条连接 10 秒未收到握手，服务不重启也能建库并接收首个请求',async t=>{
  const entry=fileURLToPath(new URL('../cloudrun/server.js',import.meta.url));
  let child, relay, accepted=0, log='';
  const connections=new Set();
  const track=s=>{connections.add(s);s.once('close',()=>connections.delete(s));s.on('error',()=>s.destroy());return s;};
  const {port,apiPort,serviceEnv,db}=await isolatedDatabase(t,entry,async()=>{
    await stop(child);
    for (const s of connections) s.destroy();
    if (relay?.listening) await new Promise(resolve=>relay.close(resolve));
  });
  function connection(client){
    track(client);
    if(++accepted===1){ client.resume(); return; }
    const upstream=track(connect(port,host));
    client.on('close',()=>upstream.destroy());
    upstream.on('close',()=>client.destroy());
    client.pipe(upstream).pipe(client);
  }
  relay=createServer(connection).listen(0,host);
  await once(relay,'listening');
  child=spawn(process.execPath,[entry],{env:{...serviceEnv,MYSQL_ADDRESS:host+':'+relay.address().port},stdio:'pipe'});
  for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{log+=chunk;});
  try{
    await ready(child,/已启动/,'首连中断演练');
  }finally{
    t.diagnostic('实际连接尝试 '+accepted+' 次（含初始化后的后台任务）。');
    assert.ok(!log.includes(serviceEnv.MYSQL_PASSWORD) && !log.includes(host));
    t.diagnostic(log.split('\n').filter(l=>/^(服务启动失败|数据库初连|服务就绪)/.test(l)).join(' '));
  }
  assert.match(log,/ETIMEDOUT/);
  assert.equal((log.match(/数据库初连失败/g)||[]).length,1);
  assert.equal((log.match(/已启动/g)||[]).length,1);
  assert.equal((await db.query("SHOW FULL TABLES WHERE Table_type='BASE TABLE'"))[0].length,59);
  const response=await fetch('http://'+host+':'+apiPort+'/api/official/4',{
    headers:{'X-WX-APPID':appId},signal:AbortSignal.timeout(3000)});
  assert.ok([401,403].includes(response.status),'未登录仍须拦截');
  const status=await fetch('http://'+host+':'+apiPort+'/api/privacy/version',{
    headers:{'X-WX-APPID':appId},signal:AbortSignal.timeout(3000)});
  assert.equal(status.status,200);
  assert.equal((await status.json()).policy,'2.0.4');
});
