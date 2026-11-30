"""Builds a self-contained local HTML page to label entry/exit snapshot pairs (Same / Different person).

Usage: python tools/build_label_sheet.py [out.html]
Open the page, click Same / Different per pair, then 'Download labels.json' and save it as
tests/fixtures/exit_labels.json. Images are embedded, so nothing leaves this machine.
"""
import base64, collections, json, os, re, sys

UP = os.path.join("static", "uploads", "visitors")
ent, ex = collections.defaultdict(list), collections.defaultdict(list)
for f in sorted(os.listdir(UP)):
    m = re.match(r"(VIS-\d{4}-\d+)_(exit_)?(\d+)\.jpg$", f)
    if m:
        (ex if m.group(2) else ent)[m.group(1)].append(f)


def b64(f):
    return "data:image/jpeg;base64," + base64.b64encode(open(os.path.join(UP, f), "rb").read()).decode()


rows = []
for pid in sorted(p for p in ent if p in ex):
    e, x = ent[pid][0], ex[pid][-1]
    rows.append({"id": pid, "entry": e, "exit": x, "e": b64(e), "x": b64(x)})

html = """<!doctype html><meta charset=utf-8><title>Label pairs</title>
<style>body{font:14px system-ui;background:#111;color:#eee;margin:16px}
.p{display:flex;gap:12px;align-items:center;margin:10px 0;padding:8px;border:2px solid #333;border-radius:8px}
.p.s{border-color:#2a2}.p.d{border-color:#c33}img{height:260px}button{padding:10px 18px;font-size:15px;margin:4px;cursor:pointer}
</style><h2>Are the ENTRY (left) and EXIT (right) photos the same person?</h2>
<button onclick=dl()>Download labels.json</button> <span id=c></span><div id=l></div>
<script>const R=%s,L={};
const l=document.getElementById('l');
R.forEach((r,i)=>{l.insertAdjacentHTML('beforeend',`<div class=p id=p${i}><b>${r.id}</b><img src="${r.e}"><img src="${r.x}">
<div><button onclick="m(${i},'same')">Same person</button><button onclick="m(${i},'different')">Different</button><button onclick="m(${i},'unsure')">Unsure</button></div></div>`)});
function m(i,v){L[R[i].id]={entry:R[i].entry,exit:R[i].exit,label:v};document.getElementById('p'+i).className='p '+(v=='same'?'s':v=='different'?'d':'');
document.getElementById('c').textContent=Object.keys(L).length+'/'+R.length+' labelled'}
function dl(){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(L,null,1)],{type:'application/json'}));a.download='labels.json';a.click()}
</script>""" % json.dumps(rows)
out = sys.argv[1] if len(sys.argv) > 1 else "label_sheet.html"
open(out, "w", encoding="utf-8").write(html)
print(f"{len(rows)} pairs -> {out} ({os.path.getsize(out)//1024} KB)")
