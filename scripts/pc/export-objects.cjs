// Read-only S3 export. Credentials stay inside the private helper container.
const {Client}=require('/app/node_modules/minio');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs'),crypto=require('node:crypto');
(async()=>{
 const client=new Client({endPoint:process.env.MINIO_ENDPOINT,port:Number(process.env.MINIO_PORT),useSSL:process.env.MINIO_USE_SSL==='true',accessKey:process.env.MINIO_ACCESS_KEY,secretKey:process.env.MINIO_SECRET_KEY});
 const bucket=process.env.MINIO_BUCKET;await client.statObject(bucket,'__backup_probe_missing__').catch(e=>{if(!['NotFound','NoSuchKey'].includes(e.code))throw e});
 const objects=[];fs.mkdirSync('/backup/objects',{recursive:true});
 for await(const item of client.listObjectsV2(bucket,'',true)){
  const info=await client.statObject(bucket,item.name);
  const file=crypto.createHash('sha256').update(item.name).digest('hex');
  await client.fGetObject(bucket,item.name,'/backup/objects/'+file);
  const size=fs.statSync('/backup/objects/'+file).size;if(size!==item.size)throw Error('Object size changed during backup');
  const hash=crypto.createHash('sha256');for await(const chunk of fs.createReadStream('/backup/objects/'+file))hash.update(chunk);
  objects.push({key:item.name,file,size,sha256:hash.digest('hex'),metaData:info.metaData});
 }
 const db=new DatabaseSync('/backup/nexplay.db',{readOnly:true}),known=new Set(objects.map(o=>o.key));
 for(const row of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()){
  if(!/^[a-z_]+$/.test(row.name))continue;
  const columns=db.prepare('PRAGMA table_info('+row.name+')').all().map(c=>c.name).filter(n=>n==='object_key'||n.endsWith('_object_key'));
  for(const column of columns)for(const ref of db.prepare('SELECT '+column+' AS key FROM '+row.name+' WHERE '+column+' IS NOT NULL').all())if(ref.key&&!known.has(ref.key))throw Error('A referenced object is absent; backup not marked complete');
 }
 db.close();fs.writeFileSync('/backup/objects.json',JSON.stringify(objects));console.log(JSON.stringify({objectCount:objects.length,bytes:objects.reduce((n,o)=>n+o.size,0)}));
})().catch(e=>{console.error('Object export failed: '+(e.code||e.name));process.exitCode=1});
