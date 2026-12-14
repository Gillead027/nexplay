#!/usr/bin/env python3
"""Consistent online backup and isolated restore verification. Never writes to live data."""
import argparse, datetime, fcntl, hashlib, json, os, pathlib, re, shutil, sqlite3, subprocess, tarfile, tempfile, time

phase='preflight'

def digest(path):
    h=hashlib.sha256()
    with open(path,'rb') as stream:
        for chunk in iter(lambda:stream.read(1024*1024),b''): h.update(chunk)
    return h.hexdigest()

def check_database(path):
    with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True) as db:
        if db.execute('PRAGMA integrity_check').fetchone()[0]!='ok': raise RuntimeError('Snapshot integrity check failed')
        if db.execute('PRAGMA foreign_key_check').fetchone(): raise RuntimeError('Snapshot has invalid references')
        names={r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        return {t:db.execute('SELECT COUNT(*) FROM '+t).fetchone()[0] for t in ('users','servers','server_members','text_messages','dm_messages','message_attachments','dm_attachments') if t in names}

def verify_restore(archive, destination):
    # The archive is created by this program. Still reject links and escaping paths.
    with tarfile.open(archive,'r:gz') as bundle:
        for member in bundle.getmembers():
            target=(destination/member.name).resolve()
            if not target.is_relative_to(destination.resolve()) or member.issym() or member.islnk(): raise RuntimeError('Unsafe backup member')
        bundle.extractall(destination,filter='data')
    manifest=json.loads((destination/'manifest.json').read_text())
    for file,expected in manifest['files'].items():
        if digest(destination/file)!=expected: raise RuntimeError('Restored file checksum mismatch')
    if check_database(destination/'nexplay.db')!=manifest['counts']: raise RuntimeError('Restored record counts differ')
    objects=json.loads((destination/'objects.json').read_text())
    for obj in objects:
        path=destination/'objects'/obj['file']
        if path.stat().st_size!=obj['size'] or digest(path)!=obj['sha256']: raise RuntimeError('Restored object mismatch')
    return manifest

def main():
    global phase
    args=argparse.ArgumentParser();args.add_argument('--app-dir',default='/opt/nexplay-pc');args.add_argument('--windows-dir',required=True);a=args.parse_args()
    os.umask(0o077);app=pathlib.Path(a.app_dir).resolve();root=app/'backups'/'pc';root.mkdir(parents=True,exist_ok=True);root.chmod(0o700)
    windows=pathlib.Path(a.windows_dir).resolve()
    if not windows.is_dir(): raise RuntimeError('Protected Windows backup directory must be created by installer first')
    lock=open(root/'backup.lock','w');fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    if shutil.disk_usage(root).free<1024**3 or shutil.disk_usage(windows).free<1024**3: raise RuntimeError('Less than 1 GiB free for backup')
    inspected=json.loads(subprocess.check_output(['docker','inspect','nexplay-pc-api-1']))[0]
    env=dict(value.split('=',1) for value in inspected['Config']['Env'] if '=' in value)
    mount=next(m for m in inspected['Mounts'] if m['Destination']=='/app/data')
    relative=pathlib.Path(env['DB_PATH']).relative_to('/app/data');source=(pathlib.Path(mount['Source'])/relative).resolve()
    if not source.is_relative_to(pathlib.Path(mount['Source']).resolve()) or not source.is_file(): raise RuntimeError('Unexpected database path')
    stage=pathlib.Path(tempfile.mkdtemp(prefix='.work-',dir=root));restore=pathlib.Path(tempfile.mkdtemp(prefix='.restore-',dir=root))
    stamp=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ');archive=root/('nexplay-pc-'+stamp+'.tar.gz');partial=archive.with_suffix('.partial')
    try:
        phase='database-snapshot'
        start=time.monotonic()
        def progress(status,remaining,total):
            if time.monotonic()-start>120: raise TimeoutError('Online snapshot exceeded time budget')
        with sqlite3.connect(source.as_uri()+'?mode=ro',uri=True,timeout=5) as live, sqlite3.connect(stage/'nexplay.db') as copy:
            live.backup(copy,pages=64,progress=progress,sleep=0.05)
        counts=check_database(stage/'nexplay.db')
        (stage/'objects').mkdir();shutil.copy2(pathlib.Path(__file__).with_name('export-objects.cjs'),stage/'export-objects.cjs')
        # The environment file is temporary, private, and excluded from the archive.
        (stage/'env.private').write_text(''.join(k+'='+v+'\n' for k,v in env.items() if k.startswith('MINIO_')))
        phase='object-export';cidfile=stage/'helper.cid'
        try:
            subprocess.run(['docker','run','--rm','--cidfile',str(cidfile),'--user','0','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','256m','--cpus','0.5','--network','nexplay-pc_default','--env-file',str(stage/'env.private'),'-v',str(stage)+':/backup','--entrypoint','node',inspected['Config']['Image'],'/backup/export-objects.cjs'],check=True,timeout=600)
        finally:
            # A timeout must never leave our disposable exporter running.
            if cidfile.is_file():
                helper=cidfile.read_text().strip()
                if not re.fullmatch('[0-9a-f]{64}',helper): raise RuntimeError('Unexpected exporter ID')
                subprocess.run(['docker','rm','-f',helper],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=20)
        phase='config-copy'
        config=stage/'config';config.mkdir()
        for name in ('.env','infra','secrets','docker-compose.yml','docker-compose.pc.yml'):
            origin=app/name
            if origin.is_dir(): shutil.copytree(origin,config/name)
            elif origin.is_file(): shutil.copy2(origin,config/name)
        agent=app/'playit-private'/'agent-secret.toml'
        if agent.is_file(): shutil.copy2(agent,config/'playit-agent.toml')
        files={str(p.relative_to(stage)):digest(p) for name in ('nexplay.db','objects.json','config') for p in ([stage/name] if (stage/name).is_file() else (stage/name).rglob('*')) if p.is_file()}
        manifest={'format':1,'createdAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'counts':counts,'files':files,'objects':len(json.loads((stage/'objects.json').read_text()))}
        (stage/'manifest.json').write_text(json.dumps(manifest,indent=2))
        with tarfile.open(partial,'w:gz',compresslevel=6) as bundle:
            for name in ('nexplay.db','objects.json','objects','config','manifest.json'): bundle.add(stage/name,arcname=name)
        phase='restore-verification';verified=verify_restore(partial,restore);partial.rename(archive)
        phase='windows-copy'
        windows_partial=windows/(archive.name+'.partial');shutil.copyfile(archive,windows_partial)
        checksum=digest(archive)
        if digest(windows_partial)!=checksum: raise RuntimeError('Windows copy checksum differs')
        windows_partial.rename(windows/archive.name)
        (windows/(archive.name+'.sha256')).write_text(checksum+'  '+archive.name+'\n')
        status={'createdAt':verified['createdAt'],'archive':archive.name,'sha256':checksum,'counts':counts,'objects':verified['objects'],'restoreVerified':True,'windowsCopyVerified':True}
        pending=root/'LAST_OK.tmp';pending.write_text(json.dumps(status,indent=2));pending.replace(root/'LAST_OK.json')
        print(json.dumps(status))
    finally:
        # Only the two temporary directories created above are removable here.
        for path in (stage,restore):
            if path.parent.resolve()!=root.resolve() or not path.name.startswith(('.work-','.restore-')): raise RuntimeError('Unexpected cleanup path')
            shutil.rmtree(path)

if __name__=='__main__':
    try: main()
    except Exception as error:
        print(json.dumps({'backup':'failed','stage':phase,'error':type(error).__name__}),flush=True)
        raise SystemExit(1)
