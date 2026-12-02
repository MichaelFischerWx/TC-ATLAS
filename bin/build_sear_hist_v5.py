"""sear-hist/v5 = v4, unchanged, plus the separate 'likely strongest wind' fields (2 Dec 2026). Nothing from v4 is edited: every v4 key keeps its value; only new keys are added.
Adds: index.json storms[a].lk = {kt, lo, hi, n, planes, t0, t1} or {why}; <ATCF>.json likely = [{t0, t1, planes, n, seen, kt, lo, hi}], lk (the storm-level one); index.json likely = label."""
import gzip,importlib.util,json,shutil,subprocess,sys; from pathlib import Path
import pandas as pd
H=Path.home(); V4,V4D=H/'Data/sear_hist_v4',H/'Data/sear_hist_v4_detail'; V5,V5D=H/'Data/sear_hist_v5',H/'Data/sear_hist_v5_detail'; D=H/'Data/MLBT/sear_full/likely'
LABEL=("Likely strongest wind (trial): SEAR's strongest wind in a 6-hour period plus what the planes probably missed, from the number of passes and where they were relative to storm motion and wind shear. "
       "It is what about four more passes would likely show, not the storm's true peak. It says whether the planes probably missed a stronger pass, not whether SEAR reads low along the track. The 90% range starts at the strongest wind SEAR already saw and includes intensity change in the 6 hours and SEAR's own scatter. "
       "Built from SEAR alone (storm motion from best-track positions; never best-track winds). Blank below hurricane strength, for vortex-message and 1-minute maxima, and where motion or shear is missing.")
PREFIX="sear-hist/v5"   # Storm Detail keeps reading sear-hist/v4/detail (its data is byte-identical)
def upload():
    """Upload the built v5 files to R2, index.json last (the site never sees an index without its files)."""
    from concurrent.futures import ThreadPoolExecutor
    spec=importlib.util.spec_from_file_location("bsh2",Path(__file__).resolve().parent/"build_sear_hist_v2.py"); V2=importlib.util.module_from_spec(spec); spec.loader.exec_module(V2); cli=V2.r2_client()
    def put(key,body,cc): cli.put_object(Bucket="tc-atlas-rt",Key=key,Body=gzip.compress(body,9),ContentType="application/json",ContentEncoding="gzip",CacheControl=cc)
    files=sorted(f for f in V5.rglob("*.json") if f.name!="index.json")
    with ThreadPoolExecutor(16) as ex:
        for n,_ in enumerate(ex.map(lambda f: put(f"{PREFIX}/{f.relative_to(V5).as_posix()}",f.read_bytes(),"public, max-age=86400"),files),1):
            if n%500==0: print(f"  {n}",flush=True)
    put(f"{PREFIX}/index.json",(V5/"index.json").read_bytes(),"public, max-age=3600"); print(f"uploaded {len(files)+1} objects to {PREFIX}/",flush=True)
if "--upload-only" in sys.argv: upload(); sys.exit(0)
for a,b in ((V4,V5),(V4D,V5D)):
    if b.exists(): shutil.rmtree(b)
    subprocess.run(['cp','-c','-R',str(a),str(b)],check=True)
W=pd.read_parquet(D/'likely_windows.parquet'); W['t0']=pd.to_datetime(W.t0,utc=True); W['t1']=pd.to_datetime(W.t1,utc=True); O=pd.read_parquet(D/'likely_storms.parquet').set_index('atcf')
ep=lambda t: int(t.timestamp()); r1=lambda v: round(float(v),1)
def win(x): return {'t0':ep(x.t0),'t1':ep(x.t1),'planes':x.planes,'n':int(x.passes),'seen':r1(x.seen),'kt':r1(x.likely),'lo':r1(max(x.lo,x.seen)),'hi':r1(x.hi)}
idx=json.loads((V5/'index.json').read_text()); cnt=dict(lk=0,why=0,win=0)
for a,s in idx['storms'].items():
    w=W[(W.A==a)&W.ok].sort_values('t0'); o=O.loc[a] if a in O.index else None
    p=V5/f'{a}.json'; j=json.loads(p.read_text())
    j['likely']=[win(x) for x in w.itertuples()]; cnt['win']+=len(w)
    if o is not None and pd.notna(o.get('likely')):
        lk={'kt':r1(o.likely),'lo':r1(max(o.lo,o.max_kt)),'hi':r1(o.hi),'n':int(o.passes),'planes':o.planes,'t0':ep(pd.Timestamp(o.t0))}; cnt['lk']+=1
    else: lk={'why':(o.why if o is not None else '') or 'not available'}; cnt['why']+=1
    j['lk']=lk; s['lk']=lk; p.write_text(json.dumps(j,separators=(',',':')))
idx['likely']=LABEL; idx['likely_generated']='2026-12-02'; (V5/'index.json').write_text(json.dumps(idx,separators=(',',':'))); print('v5 built:',cnt)
# PROOF: strip the new keys and compare with v4, value by value
def strip(x):
    if isinstance(x,dict): return {k:strip(v) for k,v in x.items() if k not in ('lk','likely','likely_generated')}
    return [strip(v) for v in x] if isinstance(x,list) else x
bad=[]; n=0
for f in sorted(V4.glob('*.json')):
    n+=1
    if strip(json.loads((V5/f.name).read_text()))!=strip(json.loads(f.read_text())): bad.append(f.name)
m=0
for f in sorted(V4.rglob('*.json')):
    g=V5/f.relative_to(V4)
    if f.parent!=V4 and f.read_bytes()!=g.read_bytes(): bad.append(str(f.relative_to(V4)))
    m+=1
same_d=sum((V5D/f.relative_to(V4D)).read_bytes()==f.read_bytes() for f in V4D.rglob('*') if f.is_file()); tot_d=sum(1 for f in V4D.rglob('*') if f.is_file())
print('compared',n,'storm/index files and',m,'in all | different after removing the new keys:',len(bad),bad[:5],'| detail files byte-identical:',same_d,'/',tot_d)
