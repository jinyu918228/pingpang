import { createDatabasePool } from '../database.js';
import { playerNo } from '../features/official.js';
import { eligibleAdult } from '../features/public.js';
import { installFatalGuard } from '../features/errors.js';

class GrantError extends Error {}

async function grant() {
  const identifier = process.argv[2]?.trim();
  const local = process.env.NODE_ENV !== 'production' && !!process.env.DATABASE_URL &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(process.env.DATABASE_URL).hostname);
  const byEmail = local && identifier?.includes('@');
  if (!identifier || (!byEmail && !/^QT-\d{8,}$/.test(identifier))) {
    throw new GrantError('首次开通请提供登记后的球员编号，如 QT-00000001。后续由平台管理员在小程序内授权。');
  }
  const pool = createDatabasePool();
  try {
    const db = await pool.getConnection();
    try {
      await db.beginTransaction();
      await db.execute('SELECT id FROM rating_state WHERE id=1 FOR UPDATE');
      const [current] = await db.execute("SELECT id FROM players WHERE admin OR role='platform_admin' LIMIT 1 FOR UPDATE");
      if (current.length) throw new GrantError('已有平台管理员，请使用小程序内的平台授权。');
      const [matches] = await db.execute('SELECT p.id,p.review_status,v.policy,v.age_band,v.closed_at ' +
        'FROM players p LEFT JOIN player_privacy v ON v.player_id=p.id WHERE ' +
        (byEmail ? 'p.email=LOWER(?)' : "p.id=? AND p.wechat_openid IS NOT NULL AND p.wechat_openid<>''") + ' FOR UPDATE',
        [byEmail ? identifier : playerNo(identifier, () => { throw new GrantError('编号格式错误'); })]);
      if (matches.length !== 1 || !eligibleAdult(matches[0])) throw new GrantError('请核对已完成登记、同意当前协议的成年微信球员编号。');
      const id = matches[0].id;
      await db.execute("UPDATE players SET admin=true,role='platform_admin' WHERE id=?", [id]);
      await db.execute("INSERT INTO operations(actor,action,target) VALUES (?,'bootstrap-admin',?)", [id, id]);
      await db.commit();
    } catch (error) {
      await db.rollback();
      throw error;
    } finally {
      db.release();
    }
  } finally {
    await pool.end();
  }
}

installFatalGuard();
try {
  await grant();
  console.log('首位平台管理员已开通。');
} catch (error) {
  console.error(error instanceof GrantError ? error.message : '管理员开通流程异常，请先核对当前授权状态。');
  process.exitCode = 1;
}
