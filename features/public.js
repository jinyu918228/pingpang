export const visible=id=>`EXISTS(SELECT 1 FROM player_privacy pv WHERE pv.player_id=${id} AND pv.published=1 AND pv.policy='2.0.2' AND pv.age_band='adult')`;
export const numberOf = id=>'QT-'+String(id).padStart(8,'0');
// Lists contain short versioned references only. Public photos and private
// case evidence never share a table or retrieval endpoint.
export const photoRef=(kind='avatar')=>{
  const [column,id]=kind==='avatar'?['d.avatar_url','d.player_id']:['d.cover','d.club_id'];
  const ref=`IF(${column} LIKE 'data:image/%',CONCAT('photo/${kind}/',${id},'/',LEFT(SHA2(${column},256),16)),${column})`;
  return kind==='avatar'?`IF(${visible(id)},${ref},NULL)`:ref;
};
// Legacy imports may have used the registration name or phone as nickname.
export const publicName=alias=>`CASE WHEN NOT ${visible(alias+'.id')} OR TRIM(${alias}.nickname)='' OR TRIM(${alias}.nickname)=TRIM(${alias}.real_name)
  OR TRIM(${alias}.nickname)=TRIM(${alias}.phone) THEN CONCAT('球友',${alias}.id) ELSE ${alias}.nickname END`;
