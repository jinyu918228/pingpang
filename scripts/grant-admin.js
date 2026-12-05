import { createDatabasePool } from '../database.js';

const identifier = process.argv[2]?.trim();
if (!identifier) {
  console.error('用法：npm run grant-admin -- <手机号 / 微信OpenID / 邮箱 / 选手ID>');
  process.exit(1);
}

const pool = createDatabasePool();
try {
  const [matches] = await pool.execute(
    'SELECT id FROM players WHERE phone=? OR wechat_openid=? OR email=LOWER(?) OR CAST(id AS CHAR)=? LIMIT 2',
    Array(4).fill(identifier),
  );
  if (matches.length === 1) {
    await pool.execute(
      "UPDATE players SET admin=true,role='platform_admin',review_status='approved',review_reason=NULL WHERE id=?",
      [matches[0].id],
    );
    console.log('平台管理员权限已授予。');
  } else {
    console.error(matches.length ? '匹配到多个账号，请用唯一的微信 OpenID 授权。' : '未找到对应选手记录。');
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
