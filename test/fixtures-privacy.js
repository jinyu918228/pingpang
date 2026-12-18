// Legacy competition suites model players who already opted into a public board.
// Production, migration and privacy tests do not use this isolated fixture.
export async function publicFixtures(pool){
  await pool.query(`CREATE TRIGGER fixture_public AFTER INSERT ON players FOR EACH ROW
    INSERT INTO player_privacy(player_id,policy,age_band,published) VALUES(NEW.id,'2.0.2','adult',1)`);
}
export async function reviewedFetch(pool,...args){
  const res=await fetch(...args);
  if(res.status!==423)return res;
  await res.text();
  await pool.query("UPDATE content_checks SET decision='allow',sample=NULL WHERE decision='pending'");
  return fetch(...args);
}
