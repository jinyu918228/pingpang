// Loaded only in the local test subprocess. Fail one notification insert after
// the seat was allocated, then drive the real scheduled retry via test IPC.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

assert.ok(process.connected && process.send);
assert.equal(process.env.HOST,'127.0.0.1');
assert.match(process.env.MYSQL_ADDRESS,/^127\.0\.0\.1:\d+$/);
assert.ok(!process.env.DATABASE_URL && !process.env.WECHAT_SECRET);
const target=Number(process.env.FAIL_OFFER_ONCE);
assert.ok(Number.isSafeInteger(target)&&target>0);
const mysql=createRequire(new URL('../cloudrun/server.js',import.meta.url))('mysql2/promise');
const createPool=mysql.createPool;
let faults=0,reports=0,run;
mysql.createPool=options=>{
  assert.equal(options.host,'127.0.0.1');
  const pool=createPool(options);
  const acquire=pool.getConnection.bind(pool);
  pool.getConnection=async()=>{
    const db=await acquire(),execute=db.execute.bind(db);
    db.execute=async(statement,params)=>{
      if(!faults && statement.includes("'候补名额已到'") && params[1]===target){
        faults++;
        throw Error('模拟通知写入失败');
      }
      return execute(statement,params);
    };
    return db;
  };
  return pool;
};
const report=console.error;
console.error=(...args)=>{
  if(args[0]==='报名确认时限检查失败') reports++;
  report(...args);
};
const interval=globalThis.setInterval;
globalThis.setInterval=(fn,ms,...args)=>{
  if(ms===60000) run=fn;
  return interval(fn,ms,...args);
};
process.on('message',async message=>{
  if(message!=='run-reminders')return;
  await run();
  process.send({faults,reports});
});
process.channel.unref();
