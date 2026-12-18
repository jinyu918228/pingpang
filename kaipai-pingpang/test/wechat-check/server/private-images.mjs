import {createHash,createHmac} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const env='qtwtest-d0g01s0jma94e8225';
const host='7174-qtwtest-d0g01s0jma94e8225-1562389489.cos.ap-shanghai.myqcloud.com';
const prefix='/qt-check-20261217-6cdd2f34/';
const hashes={
  avatarOk:'bc620bf6a786bb3e9ca3925b4d7a1c5f5f385902a4973cc1f266e3518ebb870a',
  avatarRisk:'6e7c0059ea1952df73ec9ee392792ed92bca33cafaa843f7d1501810562f3f08',
  posterOk:'f2b6c30aed9c00fe719c869fa311c23f2b9d5dec95a6df4c07be61ac4c0edb92',
  posterRisk:'e0e64e3f283224206d73422c0b7505ccfbeac6f4eb1c954d5ab32e3e794aed30'
};
const ids=Object.keys(hashes);
const path=id=>prefix+id+'.jpg';
const url=id=>'https://'+host+path(id);
const matches=(id,data)=>createHash('sha256').update(data).digest('hex')===hashes[id];
const hmac=(key,text)=>createHmac('sha1',key).update(text).digest('hex');
const error=code=>Object.assign(Error(code),{code});

// COS XML API v5, https://cloud.tencent.com/document/product/436/7778
// Fixed ASCII paths, no application query parameters, lower-case header names only.
function signature(auth,method,id,headers,start,lifetime){
  const time=(start-1)+';'+Math.min(start+lifetime,auth.ExpiredTime);
  const fields={host,...headers};
  const names=Object.keys(fields).sort();
  const encoded=names.map(k=>k+'='+encodeURIComponent(fields[k])).join('&');
  const request=[method.toLowerCase(),path(id),'',encoded,''].join('\n');
  const digest=createHash('sha1').update(request).digest('hex');
  const sign=hmac(hmac(auth.TmpSecretKey,time),['sha1',time,digest,''].join('\n'));
  return 'q-sign-algorithm=sha1&q-ak='+auth.TmpSecretId+'&q-sign-time='+time+
    '&q-key-time='+time+'&q-header-list='+names.join(';')+'&q-url-param-list=&q-signature='+sign;
}

export function privateImages({
  fetchImpl=fetch,now=Date.now,
  readFixture=id=>readFile(new URL('./fixtures/'+id+'.jpg',import.meta.url))
}={}){
  const seconds=()=>Math.floor(now()/1000);
  const request=(target,method='GET',headers={},body)=>fetchImpl(target,{
    method,headers,body,redirect:'error',signal:AbortSignal.timeout(5000)
  });
  async function credentials(minSeconds){
    if(process.env.CBR_ENV_ID!==env)throw error('auth');
    const response=await request('http://api.weixin.qq.com/_/cos/getauth');
    if(!response.ok)throw error('auth');
    const auth=await response.json();
    if((auth.errcode!=null && auth.errcode!==0) ||
       typeof auth.TmpSecretId!=='string' || !/^[A-Za-z0-9_-]+$/.test(auth.TmpSecretId) ||
       ![auth.TmpSecretKey,auth.Token].every(s=>typeof s==='string' && s.length && !/\s/.test(s)) ||
       !Number.isSafeInteger(Number(auth.ExpiredTime)) || Number(auth.ExpiredTime)<seconds()+minSeconds)
      throw error('auth');
    return auth;
  }
  function cos(auth,method,id,headers={},body){
    return request(url(id),method,{
      ...headers,authorization:signature(auth,method,id,headers,seconds(),120),
      'x-cos-security-token':auth.Token
    },body);
  }
  async function checkVacant(auth){
    const vacant=await Promise.all(ids.map(id=>cos(auth,'HEAD',id)));
    if(!vacant.every(r=>r.status===404))throw error('upload');
  }
  // A new instance can clean the same batch after a restart. Never list the bucket,
  // delete a different payload, or accept an access denial as proof of deletion.
  async function remove(targets,auth){
    try{
      auth??=await credentials(30);
      const checks=await Promise.allSettled(targets.map(async id=>{
        const current=await cos(auth,'GET',id);
        if(current.status===404)return true;
        if(current.status!==200 || !matches(id,Buffer.from(await current.arrayBuffer())))return false;
        const deleted=await cos(auth,'DELETE',id);
        if(deleted.status!==204 && deleted.status!==404)return false;
        return (await cos(auth,'HEAD',id)).status===404;
      }));
      return checks.every(c=>c.status==='fulfilled' && c.value===true);
    }catch{return false}
  }
  async function prepare(){
    let phase='verify',auth;
    const attempted=[];
    try{
      const files=await Promise.all(ids.map(async id=>{
        const bytes=Buffer.from(await readFixture(id));
        if(!matches(id,bytes))throw error('verify');
        return bytes;
      }));
      phase='auth';
      auth=await credentials(120);
      phase='upload';
      await checkVacant(auth);
      // Wait for every PUT before cleanup, including a PUT whose reply was lost.
      const writes=await Promise.allSettled(ids.map(async (id,i)=>{
        attempted.push(id);
        const r=await cos(auth,'PUT',id,{
          'cache-control':'no-store','content-type':'image/jpeg',
          'content-md5':createHash('md5').update(files[i]).digest('base64'),
          'x-cos-acl':'private','x-cos-forbid-overwrite':'true'
        },files[i]);
        return r.status===200;
      }));
      if(writes.some(r=>r.status!=='fulfilled' || !r.value))throw error('upload');
      phase='acl';
      const anonymous=await Promise.all(ids.map(id=>request(url(id))));
      if(!anonymous.every(r=>r.status===403))throw error('acl');
      phase='sign';
      const links=Object.fromEntries(ids.map(id=>[id,url(id)+'?'+
        signature(auth,'GET',id,{},seconds(),2400)+'&x-cos-security-token='+encodeURIComponent(auth.Token)]));
      phase='verify';
      const verified=await Promise.all(ids.map(async id=>{
        const r=await request(links[id]);
        return r.status===200 && matches(id,Buffer.from(await r.arrayBuffer()));
      }));
      if(!verified.every(Boolean))throw error('verify');
      return links;
    }catch{
      if(attempted.length && !await remove(attempted,auth))throw error('cleanup');
      throw error(phase);
    }
  }
  let started=false,preparing;
  return {
    async precheck(){
      let auth;
      try{
        auth=await credentials(120);
        await checkVacant(auth);
        return true;
      }catch{throw error(auth?'upload':'auth')}
    },
    async stage(){
      if(started)throw error('upload');
      started=true;
      preparing=prepare();
      try{return await preparing}finally{preparing=null}
    },
    async cleanup(){
      started=true;
      if(preparing)await preparing.catch(()=>{});
      return remove(ids);
    }
  };
}
