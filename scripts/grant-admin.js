import { createDatabasePool } from '../database.js';
import { playerNo } from '../features/official.js';

const identifier=process.argv[2]?.trim();
const local=process.env.NODE_ENV!=='production'&&!!process.env.DATABASE_URL&&
  ['127.0.0.1','localhost','[::1]'].includes(new URL(process.env.DATABASE_URL).hostname);
const byEmail=local&&identifier?.includes('@');
if(!identifier||(!byEmail&&!/^QT-\d{8,}$/.test(identifier))) {
  console.error('首次开通请提供登记后的球员编号，如 QT-00000001。后续由平台管理员在小程序内授权。');
  process.exit(1);
}
const pool=createDatabasePool();
try {
  const db=await pool.getConnection();
  try {
    await db.beginTransaction();
    await db.execute('SELECT id FROM rating_state WHERE id=1 FOR UPDATE');
    const [current]=await db.execute("SELECT id FROM players WHERE admin OR role='platform_admin' LIMIT 1 FOR UPDATE");
    if(current.length) throw Error('已有平台管理员，请使用小程序内的平台授权。');
    const [matches]=await db.execute("SELECT id FROM players WHERE review_status='approved' AND "+
      (byEmail?'email=LOWER(?)':'id=? AND wechat_openid IS NOT NULL')+' FOR UPDATE',
      [byEmail?identifier:playerNo(identifier,()=>{throw Error('编号格式错误');})]);
    if(matches.length!==1) throw Error('请核对已完成登记的微信球员编号。');
    const id=matches[0].id;
    await db.execute("UPDATE players SET admin=true,role='platform_admin' WHERE id=?",[id]);
    await db.execute("INSERT INTO operations(actor,action,target) VALUES (?,'bootstrap-admin',?)",[id,id]);
    await db.commit();
    console.log('首位平台管理员已开通。');
  } catch(e) {
    await db.rollback();
    console.error(e.message);
    process.exitCode=1;
  } finally {db.release();}
} finally {await pool.end();}
