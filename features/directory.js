// Rank the full club directory before taking a page, or a late-ranking home
// club and applications requiring attention would disappear behind page one.
export function clubDirectory(clubs,viewer,requests,params){
  const query=(params.get('q')||'').trim().toLowerCase();
  const kinds=(params.get('kinds')||'').split(',');
  const filter=params.get('filter');
  const memberships=new Set(viewer?.memberClubIds);
  const managers=new Set(viewer?.clubAdminIds);
  const pending=new Map(),applied=new Set(),applications=[];
  for (const r of requests) {
    if(r.status!=='pending')continue;
    if(r.canReview)pending.set(r.club_id,(pending.get(r.club_id)||0)+1);
    if(!r.mine)continue;
    if(r.kind==='create'){
      const {province,city,district}=r.details||{};
      applications.push({id:r.id,name:r.name,region:[province,city,district].filter(Boolean).join(' · ')});
    }else applied.add(r.club_id);
  }
  const items=[];
  for(const c of clubs){
    const joined=memberships.has(c.id),primary=viewer?.club_id===c.id;
    const manage=Boolean(viewer?.isPlatformAdmin||managers.has(c.id));
    const near=Boolean(viewer?.city && viewer.city!=='未填写' && c.city===viewer.city);
    if(filter==='mine'&&!joined || filter==='near'&&!near || filter==='verified'&&!c.verified)continue;
    if(query&&!kinds.includes(c.org_type)&&![c.name,c.city,c.district,c.address].some(x=>x&&x.toLowerCase().includes(query)))continue;
    items.push({...c,joined,primary,manage,near,pending:pending.get(c.id)||0,applied:applied.has(c.id),
      priority:(manage?8:0)+(primary?4:0)+(joined?2:0)+Number(near)});
  }
  items.sort((a,b)=>b.priority-a.priority||b.pending-a.pending||a.rank-b.rank);
  return {items,applications};
}
