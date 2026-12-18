export const EVIDENCE_RETENTION_DAYS = 30;

// Both reads and cleanup use the database clock and the final decision time.
// An organiser's answer can still be escalated, even when handled_at is old.
export const evidenceExpired = `(w.handled_at IS NOT NULL
  AND w.handled_at <= NOW(3) - INTERVAL ${EVIDENCE_RETENTION_DAYS} DAY
  AND ((w.kind='certify' AND w.status IN ('approved','rejected'))
    OR (w.kind='appeal' AND w.status='closed')))`;

const expiredLabel = "'材料已到期'";
const clearedDetail = `IF(w.detail='资料已删除',w.detail,${expiredLabel})`;
export const caseText = `IF(${evidenceExpired},${clearedDetail},w.detail) detail,
  IF(${evidenceExpired},NULL,w.reply) reply`;

// Older versions copied replies into both the operation log and notifications.
// Operation targets are shared by several entity types. Only the exact case
// actions below used the case ID as target and carried the corresponding reply.
const oldReply = `o.target=w.id AND o.detail->>'$.reply' IS NOT NULL AND
  ((w.kind='certify' AND o.action IN ('approve','reject') AND o.detail->>'$.kind'='certify')
    OR (w.kind='appeal' AND o.action='answer'))`;

// Legacy notifications had no case ID. Match only an unambiguous copy sent
// to this author, with the same title, event, text and processing time.
const oldNoticeId = `(SELECT IF(COUNT(*)=1,MIN(copy.id),NULL) FROM notices copy
  WHERE copy.player_id=w.author AND BINARY copy.detail=BINARY (o.detail->>'$.reply')
    AND copy.created_at BETWEEN o.created_at - INTERVAL 5 SECOND AND o.created_at + INTERVAL 5 SECOND
    AND ((w.kind='certify' AND copy.event_id IS NULL
        AND copy.title=IF(o.action='approve','申请已处理','申请退回'))
      OR (w.kind='appeal' AND copy.title='成绩工单更新'
        AND copy.event_id=(SELECT m.event_id FROM matches m WHERE m.id=w.object_id))))`;
export const noticeDetail = `IF(n.title IN ('申请已处理','申请退回','成绩工单更新') AND EXISTS(
  SELECT 1 FROM casework w JOIN operations o ON ${oldReply}
  WHERE w.author=n.player_id AND ${evidenceExpired} AND n.id=${oldNoticeId}
),${expiredLabel},n.detail) detail`;

const placeholders = ids => ids.map(() => '?').join(',');
const hasMaterial = `(w.payload IS NOT NULL OR w.reply IS NOT NULL
  OR w.detail NOT IN ('资料已删除',${expiredLabel}))`;

export async function purgeExpiredEvidence(db) {
  // Select without a write lock, then update small batches by primary key.
  // Scrub legacy copies first so a retry can still find them after a failure.
  let cursor = 0;
  for (;;) {
    const [work] = await db.execute(`SELECT w.id FROM casework w
      WHERE w.id>? AND ${evidenceExpired} AND (${hasMaterial}
        OR EXISTS(SELECT 1 FROM operations o WHERE ${oldReply}))
      ORDER BY w.id LIMIT 64`, [cursor]);
    if (!work.length) return;
    const ids = work.map(w => w.id);
    cursor = ids.at(-1);
    const filter = `w.id IN (${placeholders(ids)}) AND ${evidenceExpired}`;
    const [copies] = await db.execute(`SELECT o.id,${oldNoticeId} noticeId
      FROM casework w JOIN operations o ON ${oldReply} WHERE ${filter}`, ids);
    if (copies.length) {
      const notices = copies.map(c => c.noticeId).filter(Boolean);
      if (notices.length) await db.execute(
        `UPDATE notices SET detail=${expiredLabel} WHERE id IN (${placeholders(notices)})`, notices);
      await db.execute(`UPDATE operations SET detail=JSON_REMOVE(detail,'$.reply')
        WHERE id IN (${placeholders(copies)})`, copies.map(c => c.id));
    }
    await db.execute(`UPDATE casework w SET w.detail=${clearedDetail},w.payload=NULL,w.reply=NULL
      WHERE ${filter} AND ${hasMaterial}`, ids);
  }
}
