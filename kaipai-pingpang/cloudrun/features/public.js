// A new processing purpose requires a new version, notice and explicit consent.
export const policy='2.0.4';
export const acceptedPolicy=value=>value===policy;
// Keep the assignment during an eligibility change, but never use it alone for access.
export const hasPlatformRole=p=>Boolean(p && (p.admin || p.role==='platform_admin'));
export const eligibleAdult=p=>p?.review_status==='approved' && p.age_band==='adult' &&
  acceptedPolicy(p.policy) && p.closed_at==null;
export const isPlatformAdmin=p=>hasPlatformRole(p) && eligibleAdult(p);
export const validPolicySql=column=>`${column}='${policy}'`;
// Check the data subject, not just the person requesting a roster or report.
export const regionAllowed=id=>`EXISTS(SELECT 1 FROM player_privacy pv WHERE pv.player_id=${id}
  AND ${validPolicySql('pv.policy')} AND (pv.age_band='adult' OR (pv.age_band='teen' AND pv.guardian IS NOT NULL)))`;
export const playerCity=alias=>`IF(${regionAllowed(alias+'.id')},${alias}.city,'未提供') city`;
export const visible=id=>`EXISTS(SELECT 1 FROM player_privacy pv WHERE pv.player_id=${id} AND pv.published=1 AND ${validPolicySql('pv.policy')} AND pv.age_band='adult')`;
export const numberOf = id=>'QT-'+String(id).padStart(8,'0');
// Lists contain short versioned references only. Public photos and private
// case evidence never share a table or retrieval endpoint.
export const photoRef=(kind='avatar')=>{
  const [column,id]=kind==='avatar'?['d.avatar_url','d.player_id']:['d.cover','d.club_id'];
  const ref=`IF(${column} LIKE 'data:image/%',CONCAT('photo/${kind}/',${id},'/',LEFT(SHA2(${column},256),16)),${column})`;
  return kind==='avatar'?`IF(${visible(id)},${ref},NULL)`:ref;
};
// Use the same fixed pattern for new submissions and pre-existing public
// names. Spaces, punctuation and invisible separators may split a number.
// Do not join digits across ordinary words such as month and day labels.
const gap='[^0-9０-９a-zA-Zａ-ｚＡ-Ｚ一-龥]*';
const phonePattern='[1１]'+gap+'[3-9３-９]('+gap+'[0-9０-９]){9}';
export const mobileNumber=new RegExp(phonePattern);

// The owner can still edit a held name. The SQL below protects old accounts
// too, including scorecards and names restored by account linking.
// Use the very same expressions in JS and MySQL. Only separators may split a term.
const terms=words=>words.map(word=>Array.from(word).join(gap)).join('|');
const identityWords=terms(['官方','客服','平台','平臺','代办','代辦']);
const refundWords=terms(['退款','退费','退費']);
const identityTerm=new RegExp(identityWords), refundTerm=new RegExp(refundWords);
export const refundNickname=name=>identityTerm.test(name) && refundTerm.test(name);
const unreviewed=alias=>`(REGEXP_LIKE(${alias}.nickname,'${identityWords}','c')
  AND REGEXP_LIKE(${alias}.nickname,'${refundWords}','c')
  AND NOT (${alias}.nickname_reviewed_hash <=> SHA2(CONCAT(${alias}.id,':',${alias}.nickname),256)))`;

export const cardName=alias=>`CASE WHEN TRIM(${alias}.nickname)='' OR TRIM(${alias}.nickname)=TRIM(${alias}.real_name)
  OR TRIM(${alias}.nickname)=TRIM(${alias}.phone) OR REGEXP_LIKE(${alias}.nickname,'${phonePattern}','c')
  OR ${unreviewed(alias)}
  THEN CONCAT('球友',${alias}.id) ELSE ${alias}.nickname END`;
export const publicName=alias=>`IF(${visible(alias+'.id')},${cardName(alias)},CONCAT('球友',${alias}.id))`;
