import subprocess,os,re,yaml,sys,pathlib
wf=subprocess.check_output(['git','show','origin/main:.github/workflows/agent-phone-budget204.yml'],text=True)
wf=wf.replace('budget204','budget205').replace('diag/budget205','diag/budget204').replace('1.1.91','1.1.92').replace('1001091','1001092')
data=yaml.safe_load(wf)
patch=chr(10).join(["python3 - <<'MP'","import zipfile,struct","z=zipfile.ZipFile('merged-raw.apk');d=z.read('AndroidManifest.xml');z.close()","d=d.replace('1.1.91'.encode('utf-16le'),'1.1.92'.encode('utf-16le')).replace(b'1.1.91',b'1.1.92').replace(struct.pack('<i',1001091),struct.pack('<i',1001092))","open('AndroidManifest.xml','wb').write(d);print('manifest patched',len(d))","MP","zip -q merged-raw.apk AndroidManifest.xml;rm -f AndroidManifest.xml","rm -rf orig mergein work;df -h .;ls -lh merged-raw.apk","unzip -t merged-raw.apk | tail -2"])+chr(10)
for job in data['jobs'].values():
 for step in job.get('steps',[]):
  if 'run' in step:
   pre='mkdir -p diag/budget204 diag/budget205 diag/budget204-single;'
   if 'Merge packs' in str(step.get('name','')):
    pre+='rm -rf cand;mkdir cand;cp candidate/*budget205-base.apk cand/;ls -l cand;'
   step['run']=pre+chr(10)+step['run'].replace('java -Xmx8g -jar "$jar" sign',patch+'java -Xmx8g -jar "$jar" sign')
def subst(s):
 s=re.sub(r'\$\{\{\s*secrets\.([A-Z0-9_]+)\s*\}\}',lambda m:os.environ.get(m.group(1),''),str(s))
 return s.replace('/home/runner/work/rrflux/rrflux',os.getcwd())
mode=os.environ.get('MODE','main')
for jobname,job in data['jobs'].items():
 print('=== JOB',jobname,mode,flush=True)
 for step in job.get('steps',[]):
  name=str(step.get('name',step.get('uses','step')))
  if mode=='main' and 'Redroid' in name: continue
  if mode=='redroid' and 'Redroid' not in name: continue
  if 'uses' in step:
   u=step['uses'];w=step.get('with') or {};print('uses',name,u,flush=True)
   if 'download-artifact' in u and jobname=='build':
    dest=str(w.get('path','art'));pathlib.Path(dest).mkdir(parents=True,exist_ok=True)
    env=dict(os.environ);env['GH_TOKEN']=os.environ.get('AUTH','')
    r=subprocess.run(['gh','run','download',str(w.get('run-id','')),'-n',str(w.get('name','')),'-D',dest,'-R','riporipoteam-ctrl/rrflux'],env=env)
    if r.returncode!=0: sys.exit(r.returncode)
   continue
  if 'run' not in step: continue
  env=dict(os.environ)
  for k,v in (job.get('env') or {}).items(): env[k]=subst(v)
  for k,v in (step.get('env') or {}).items(): env[k]=subst(v)
  print('=== STEP',name,flush=True)
  r=subprocess.run(['bash','-x','-e','-o','pipefail','-c',subst(step['run'])],env=env,cwd=step.get('working-directory') or None)
  if r.returncode!=0:
   print('STEP FAILED',name,r.returncode,flush=True)
   subprocess.run('docker logs control 2>&1 | tail -50; ls -la single diag/budget204-single 2>/dev/null',shell=True)
   sys.exit(r.returncode)
print('EXEC_OK',mode,flush=True)
