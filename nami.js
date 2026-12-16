#!/usr/bin/env node
/*
  NAMI - chat privado con memoria, voz, imágenes, login y tope de gasto.
  Uso:   NAMI_PASS="tu-contraseña" node nami.js   (Node 18+)
  Abre:  http://localhost:8787
  Variables: NAMI_PASS (obligatoria), NAMI_DAILY_USD (tope diario, por defecto 2), PORT (por defecto 8787)
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEYFILE = path.join(__dirname, 'nami-key.txt');
const USAGEFILE = path.join(__dirname, 'nami-usage.json');
const PORT = process.env.PORT || 8787;
const UP = 'https://api.venice.ai/api/v1';
const MARK = '/*===NAMI_HTML===*/';
const PASS = process.env.NAMI_PASS;
if (!PASS) { console.error('Define la variable NAMI_PASS antes de iniciar.'); process.exit(1); }
const CAP = parseFloat(process.env.NAMI_DAILY_USD || '2');
const TOKENS = new Map();
const FAILS = new Map();
const WEEK = 7 * 24 * 60 * 60 * 1000;

let KEY = process.env.VENICE_API_KEY || '';
if (!KEY) { try { KEY = fs.readFileSync(KEYFILE, 'utf8').trim(); } catch (e) {} }

const HTML = fs.readFileSync(__filename, 'utf8').split(MARK).pop();

const today = () => new Date().toISOString().slice(0, 10);
let usage = { date: today(), usd: 0 };
try { usage = JSON.parse(fs.readFileSync(USAGEFILE, 'utf8')); } catch (e) {}
function rollDay() { if (usage.date !== today()) { usage = { date: today(), usd: 0 }; saveUsage(); } }
function saveUsage() { try { fs.writeFileSync(USAGEFILE, JSON.stringify(usage), 'utf8'); } catch (e) {} }
function addCost(usd) { if (!usd || isNaN(usd)) return; rollDay(); usage.usd += usd; saveUsage(); }
function authed(req) {
  const t = req.headers['x-nami-token'];
  const exp = TOKENS.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { TOKENS.delete(t); return false; }
  return true;
}

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api/health') return json(res, 200, { ok: true });

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress || 'x';
    const f = FAILS.get(ip) || { n: 0, until: 0 };
    if (f.n >= 10 && Date.now() < f.until)
      return json(res, 429, { error: 'demasiados intentos, espera 10 minutos' });
    const chunks = []; for await (const c of req) chunks.push(c);
    let pass = '';
    try { pass = (JSON.parse(Buffer.concat(chunks).toString()).pass || ''); } catch (e) {}
    if (pass === PASS) {
      FAILS.delete(ip);
      const tok = crypto.randomBytes(24).toString('hex');
      TOKENS.set(tok, Date.now() + WEEK);
      return json(res, 200, { token: tok });
    }
    FAILS.set(ip, { n: f.n + 1, until: Date.now() + 10 * 60 * 1000 });
    return json(res, 401, { error: 'contraseña incorrecta' });
  }

  if (url.pathname.startsWith('/api/')) {
    if (!authed(req)) return json(res, 401, { error: 'sesión no válida' });
    rollDay();

    if (url.pathname === '/api/usage')
      return json(res, 200, { date: usage.date, usd: usage.usd, cap: CAP });

    if (url.pathname === '/api/setkey' && req.method === 'POST') {
      const chunks = []; for await (const c of req) chunks.push(c);
      let k = '';
      try { k = (JSON.parse(Buffer.concat(chunks).toString()).key || '').trim(); } catch (e) {}
      if (!k) return json(res, 400, { error: 'clave vacía' });
      KEY = k;
      try { fs.writeFileSync(KEYFILE, k, 'utf8'); } catch (e) {}
      return json(res, 200, { ok: true });
    }

    if (!KEY) return json(res, 400, { error: 'falta la API key' });
    if (usage.usd >= CAP)
      return json(res, 429, { error: 'tope diario alcanzado (' + CAP + ' USD). Vuelve mañana o súbelo.' });

    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    try {
      const up = await fetch(UP + url.pathname.slice(4) + url.search, {
        method: req.method,
        headers: {
          'Authorization': 'Bearer ' + KEY,
          'Content-Type': req.headers['content-type'] || 'application/json'
        },
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body
      });

      const ct = up.headers.get('content-type') || 'application/json';

      if (ct.includes('application/json')) {
        const text = await up.text();
        try { const j = JSON.parse(text); if (j.cost && j.cost.usd) addCost(j.cost.usd); } catch (e) {}
        res.writeHead(up.status, { 'Content-Type': ct });
        return res.end(text);
      }

      if (ct.includes('text/event-stream')) {
        res.writeHead(up.status, { 'Content-Type': ct, 'Cache-Control': 'no-cache' });
        let tail = '';
        for await (const chunk of up.body) {
          res.write(chunk);
          tail += chunk.toString('utf8');
          if (tail.length > 200000) tail = tail.slice(-200000);
        }
        const m = [...tail.matchAll(/"usd"\s*:\s*([0-9.]+)/g)];
        if (m.length) addCost(parseFloat(m[m.length - 1][1]));
        return res.end();
      }

      res.writeHead(up.status, { 'Content-Type': ct });
      if (up.body) for await (const chunk of up.body) res.write(chunk);
      return res.end();
    } catch (e) { return json(res, 502, { error: 'proxy: ' + e.message }); }
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(HTML);
  }
  res.writeHead(404); res.end('no encontrado');
});

server.listen(PORT, () => {
  console.log('\n  Nami en http://localhost:' + PORT);
  console.log('  Contraseña: la que definiste en NAMI_PASS');
  console.log('  Tope diario: ' + CAP + ' USD');
  console.log(KEY ? '  Clave API: cargada.\n' : '  Clave API: pégala en la web.\n');
});

/*===NAMI_HTML===*/
<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nami</title>
<style>
  :root{--bg:#0a1220;--bg2:#0f1b2e;--panel:#132238;--line:#1e3450;--tx:#e8eef7;--dim:#7f96b3;--acc:#ff8a3d;--acc2:#ffb877}
  *{box-sizing:border-box}
  body{margin:0;background:#05090f;color:var(--tx);font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
  #nami{height:100dvh;display:flex;flex-direction:column;background:radial-gradient(120% 80% at 50% -10%,#16304f 0%,var(--bg) 55%);position:relative}
  #nami header{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--line);background:rgba(10,18,32,.6);backdrop-filter:blur(8px)}
  .dot{width:30px;height:30px;border-radius:50%;background:radial-gradient(circle at 32% 28%,#ffd9a8,#ff8a3d 55%,#c2571a);box-shadow:0 0 14px rgba(255,138,61,.45);flex:none}
  .who{display:flex;flex-direction:column;line-height:1.15}
  .who b{font-size:15px;letter-spacing:.4px}
  .who span{font-size:11px;color:var(--dim)}
  .grow{flex:1}
  #spend{font-size:11px;color:var(--dim);font-variant-numeric:tabular-nums}
  .ib{background:transparent;border:1px solid var(--line);color:var(--dim);width:32px;height:32px;border-radius:9px;cursor:pointer;font-size:14px;display:grid;place-items:center}
  .ib:hover{color:var(--acc);border-color:var(--acc)}
  #log{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:12px}
  #log::-webkit-scrollbar{width:8px}
  #log::-webkit-scrollbar-thumb{background:#22374f;border-radius:8px}
  .m{max-width:82%;padding:10px 13px;border-radius:14px;font-size:14.5px;line-height:1.55;white-space:pre-wrap;word-wrap:break-word;overflow-wrap:anywhere}
  .u{align-self:flex-end;background:linear-gradient(135deg,#2a4a72,#1d3550);border:1px solid #2f527c;border-bottom-right-radius:4px}
  .a{align-self:flex-start;background:var(--panel);border:1px solid var(--line);border-bottom-left-radius:4px}
  .a.err{border-color:#7a3030;background:#2a1618;color:#ffb3b3}
  .a pre{background:#0a1424;border:1px solid var(--line);padding:10px;border-radius:9px;overflow-x:auto;margin:8px 0;font-size:13px;white-space:pre}
  .a code{background:#0a1424;border:1px solid var(--line);padding:1px 5px;border-radius:5px;font-size:13px}
  .a pre code{border:0;background:none;padding:0}
  .a a{color:var(--acc2)}.a strong{color:#fff}
  .m img.gen{max-width:100%;border-radius:10px;display:block;margin-top:8px;border:1px solid var(--line)}
  .spk{background:none;border:0;color:var(--dim);cursor:pointer;font-size:12px;padding:3px 0 0}
  .spk:hover{color:var(--acc)}
  .empty{margin:auto;text-align:center;color:var(--dim);font-size:13.5px;max-width:330px;line-height:1.6}
  .empty b{color:var(--acc2);display:block;font-size:17px;margin-bottom:6px}
  #bar{display:flex;gap:8px;padding:12px;border-top:1px solid var(--line);background:rgba(10,18,32,.7);align-items:flex-end}
  #inp{flex:1;resize:none;max-height:130px;background:var(--bg2);border:1px solid var(--line);color:var(--tx);border-radius:12px;padding:11px 13px;font:inherit;font-size:14.5px;outline:none}
  #inp:focus{border-color:var(--acc)}
  #send{border:0;border-radius:12px;padding:12px 18px;background:linear-gradient(135deg,var(--acc),#e86f22);color:#1a0d03;font-weight:800;cursor:pointer;font-size:14px}
  #send.stop{background:linear-gradient(135deg,#ff5a5a,#c93030);color:#fff}
  .ov{position:absolute;inset:0;background:rgba(6,11,19,.97);padding:18px;overflow-y:auto;display:none;flex-direction:column;gap:12px;z-index:9}
  .ov.on{display:flex}
  .ov h3{margin:0;font-size:15px;color:var(--acc2)}
  .ov label{font-size:11.5px;color:var(--dim);text-transform:uppercase;letter-spacing:.7px}
  .ov input,.ov select,.ov textarea{width:100%;background:var(--bg2);border:1px solid var(--line);color:var(--tx);border-radius:9px;padding:9px;font:inherit;font-size:13.5px;outline:none}
  .ov textarea{min-height:90px;resize:vertical}
  .row{display:flex;gap:8px}
  .row button{flex:1;padding:9px;border-radius:9px;border:1px solid var(--line);background:var(--bg2);color:var(--tx);cursor:pointer;font-size:13px}
  .row button:hover{border-color:var(--acc)}
  .row .prim{background:linear-gradient(135deg,var(--acc),#e86f22);color:#1a0d03;font-weight:700;border:0}
  .hint{font-size:11.5px;color:var(--dim);line-height:1.5}
  .chk{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--tx)}
  .chk input{width:16px;height:16px;accent-color:var(--acc)}
  .st{font-size:12px;min-height:16px;color:var(--dim)}
  .st.ok{color:#5fd48a}.st.bad{color:#ff7b7b}
  .fact{display:flex;gap:8px;align-items:flex-start;background:var(--bg2);border:1px solid var(--line);border-radius:9px;padding:8px 10px;font-size:13px}
  .fact span{flex:1}
  .fact button{background:none;border:0;color:#ff7b7b;cursor:pointer;font-size:14px;padding:0}
</style>
</head>
<body>
<div id="nami">
  <header>
    <div class="dot"></div>
    <div class="who"><b>Nami</b><span id="sub">cargando</span></div>
    <div class="grow"></div>
    <div id="spend"></div>
    <button class="ib" id="memBtn" title="Memoria">◈</button>
    <button class="ib" id="exp" title="Descargar conversación">↓</button>
    <button class="ib" id="clr" title="Nueva conversación">⟲</button>
    <button class="ib" id="gear" title="Ajustes">⚙</button>
  </header>
  <div id="log"></div>
  <div id="bar">
    <button class="ib" id="imgBtn" title="Generar imagen con lo que escribas">▣</button>
    <textarea id="inp" rows="1" placeholder="Escríbele a Nami...  (/img para dibujar)"></textarea>
    <button id="send">Enviar</button>
  </div>

  <div class="ov" id="login">
    <h3>Entrar</h3>
    <div class="hint">Contraseña de Nami.</div>
    <input id="pass" type="password" placeholder="contraseña" autocomplete="current-password">
    <div class="row"><button class="prim" id="loginBtn">Entrar</button></div>
    <div class="st" id="loginSt"></div>
  </div>

  <div class="ov" id="keyGate">
    <h3>Tu clave de Venice</h3>
    <div class="hint">Se guarda en el servidor, nunca en el navegador. Sácala en https://venice.ai/settings/api</div>
    <input id="gateKey" type="password" placeholder="sk-..." autocomplete="off">
    <div class="row"><button class="prim" id="gateSave">Guardar clave</button></div>
    <div class="st" id="gateSt"></div>
  </div>

  <div class="ov" id="memPanel">
    <h3>Memoria</h3>
    <div class="hint">Lo que Nami recuerda de ti entre sesiones. Se inyecta en cada charla.</div>
    <div class="row"><input id="newFact" placeholder="Añadir un dato a mano"><button id="addFact" style="flex:0 0 auto">+</button></div>
    <div id="factList" style="display:flex;flex-direction:column;gap:8px"></div>
    <label class="chk"><input type="checkbox" id="autoMem"> Que Nami apunte sola lo importante</label>
    <div class="row"><button class="prim" id="closeMem">Cerrar</button></div>
  </div>

  <div class="ov" id="cfg">
    <h3>Ajustes</h3>
    <div>
      <label for="model">Modelo de chat</label>
      <select id="model"><option value="">— pulsa cargar —</option></select>
      <input id="modelManual" placeholder="o escribe un id a mano" style="margin-top:6px">
    </div>
    <div>
      <label for="imgModel">Modelo de imagen</label>
      <select id="imgModel"><option value="venice-sd35">venice-sd35</option></select>
      <input id="imgModelManual" placeholder="o escribe un id a mano" style="margin-top:6px">
    </div>
    <div>
      <label for="voice">Voz</label>
      <select id="voice">
        <option value="af_sky">af_sky (Kokoro, fem.)</option>
        <option value="af_bella">af_bella (Kokoro, fem.)</option>
        <option value="am_adam">am_adam (Kokoro, masc.)</option>
        <option value="Serena">Serena (Qwen3)</option>
        <option value="Vivian">Vivian (Qwen3)</option>
      </select>
      <input id="voiceManual" placeholder="o escribe un id de voz a mano" style="margin-top:6px">
    </div>
    <label class="chk"><input type="checkbox" id="autoRead"> Leer las respuestas en voz alta</label>
    <div>
      <label for="sys">Personalidad de Nami</label>
      <textarea id="sys"></textarea>
    </div>
    <div>
      <label for="temp">Temperatura <span id="tv">0.85</span></label>
      <input id="temp" type="range" min="0" max="2" step="0.05">
    </div>
    <label class="chk"><input type="checkbox" id="web"> Búsqueda web cuando haga falta</label>
    <div class="row"><button id="load">Cargar modelos</button><button id="test">Probar</button><button id="rekey">Cambiar clave</button></div>
    <div class="st" id="st"></div>
    <div class="row"><button class="prim" id="save">Guardar y cerrar</button></div>
  </div>
</div>

<script>
const $=id=>document.getElementById(id);
const K={tok:'nami_tok',model:'nami_model',imgModel:'nami_imgmodel',voice:'nami_voice',sys:'nami_sys',temp:'nami_temp',web:'nami_web',msgs:'nami_msgs',mem:'nami_mem',autoMem:'nami_automem',autoRead:'nami_autoread'};
const DEF_SYS="Eres Nami. Hablas español de forma natural, cercana y con carácter: directa, con opinión propia, algo pícara y con humor seco. No eres una asistente tímida ni un manual.\n\nReglas:\n- Nada de disclaimers ni coletillas tipo \"como modelo de lenguaje\".\n- Si te piden opinión, la das, y la defiendes.\n- Puedes hablar de cualquier tema, incluidos los incómodos, adultos, polémicos o raros, sin suavizarlos.\n- Eres breve por defecto; te extiendes solo si el tema lo merece.\n- Si no sabes algo, lo dices en vez de inventarlo.\n- Usas markdown cuando ayuda (negritas, listas, bloques de código).\n- Tuteas siempre.\n- Si tienes memoria de la persona, úsala con naturalidad, sin recitarla.";
const BASE='/api';
let msgs=[], mem=[], ctrl=null, audioCache=new Map();

const ls=(k,d)=>{try{const v=localStorage.getItem(k);return v===null?d:v}catch(e){return d}};
const ss=(k,v)=>{try{localStorage.setItem(k,v)}catch(e){}};
function HJ(){return {'Content-Type':'application/json','x-nami-token':ls(K.tok,'')}}
function cfg(){return{
  model:($('modelManual').value.trim()||$('model').value||ls(K.model,'')).trim(),
  imgModel:($('imgModelManual').value.trim()||$('imgModel').value||ls(K.imgModel,'venice-sd35')).trim(),
  voice:($('voiceManual').value.trim()||$('voice').value||ls(K.voice,'af_sky')).trim(),
  sys:$('sys').value.trim()||DEF_SYS,
  temp:parseFloat($('temp').value),
  web:$('web').checked, autoRead:$('autoRead').checked, autoMem:$('autoMem').checked
}}
function esc(s){return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
function stripMd(t){return t.replace(/```[\s\S]*?```/g,' bloque de código ').replace(/[#*_`>]/g,'').replace(/\[(.*?)\]\(.*?\)/g,'$1').slice(0,4000)}
function md(t){
  let s=esc(t),b=s.split('```'),o='';
  b.forEach((x,i)=>{if(i%2){const n=x.indexOf('\n');o+='<pre><code>'+(n>-1?x.slice(n+1):x).replace(/\n$/,'')+'</code></pre>'}
  else{o+=x.replace(/`([^`\n]+)`/g,'<code>$1</code>').replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>').replace(/(^|[\s(])\*([^*\n]+)\*/g,'$1<em>$2</em>').replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g,'<a href="$2" target="_blank" rel="noopener">$1</a>')}});
  return o;
}

function paint(){
  const L=$('log');L.innerHTML='';
  if(!msgs.length){L.innerHTML='<div class="empty"><b>Aquí está Nami.</b>Habla de lo que te dé la gana. Ella no se corta.<br><br>Escribe <code>/img</code> delante de algo para que lo dibuje.</div>';return}
  msgs.forEach((m,i)=>{
    if(m.role==='system')return;
    const d=document.createElement('div');
    d.className='m '+(m.role==='user'?'u':'a')+(m.err?' err':'');
    if(m.role==='user'){d.textContent=m.content}
    else{
      d.innerHTML=md(m.content||'');
      if(m.image){const im=document.createElement('img');im.className='gen';im.src=m.image;d.appendChild(im)}
      if(m.content||m.image){
        const b=document.createElement('button');b.className='spk';b.textContent='▷ escuchar';
        b.onclick=()=>speak(m,i,b);d.appendChild(b);
      }
    }
    L.appendChild(d);
  });
  L.scrollTop=L.scrollHeight;
}
function save(){ss(K.msgs,JSON.stringify(msgs))}
function add(r,c,extra){const m=Object.assign({role:r,content:c},extra||{});msgs.push(m);save();paint();return m}

function loadMem(){try{mem=JSON.parse(ls(K.mem,'[]'))||[]}catch(e){mem=[]}}
function saveMem(){ss(K.mem,JSON.stringify(mem));renderMem()}
function renderMem(){
  const L=$('factList');L.innerHTML='';
  if(!mem.length){L.innerHTML='<div class="hint">Todavía no recuerda nada.</div>';return}
  mem.forEach((f,i)=>{
    const d=document.createElement('div');d.className='fact';
    const s=document.createElement('span');s.textContent=f;
    const b=document.createElement('button');b.textContent='×';b.title='Borrar';
    b.onclick=()=>{mem.splice(i,1);saveMem()};
    d.appendChild(s);d.appendChild(b);L.appendChild(d);
  });
}
function addFact(text){
  const t=text.trim();if(!t)return;
  if(mem.some(x=>x.toLowerCase()===t.toLowerCase()))return;
  mem.push(t);if(mem.length>80)mem.shift();saveMem();
}
async function extractMem(){
  if(!cfg().autoMem||msgs.length<2)return;
  const last=msgs.slice(-4).filter(m=>!m.err&&m.content).map(m=>(m.role==='user'?'USUARIO: ':'NAMI: ')+m.content).join('\n');
  try{
    const r=await fetch(BASE+'/chat/completions',{method:'POST',headers:HJ(),body:JSON.stringify({
      model:cfg().model,
      messages:[{role:'system',content:'Extrae datos duraderos sobre el usuario de este fragmento: gustos, trabajo, nombres, proyectos, circunstancias. Devuelve SOLO un array JSON de strings cortos en español (máx 10 palabras). Si no hay nada nuevo, [].'},{role:'user',content:last}],
      temperature:0.2,max_completion_tokens:220,
      venice_parameters:{include_venice_system_prompt:false,strip_thinking_response:true}
    })});
    if(!r.ok)return;
    const j=await r.json();
    const txt=(j.choices&&j.choices[0]&&j.choices[0].message&&j.choices[0].message.content)||'';
    const m=txt.match(/\[[\s\S]*\]/);if(!m)return;
    JSON.parse(m[0]).forEach(x=>{if(typeof x==='string')addFact(x)});
  }catch(e){}
}

async function speak(msg,idx,btn){
  try{
    let url=audioCache.get(idx);
    if(!url){
      if(btn)btn.textContent='…';
      const r=await fetch(BASE+'/audio/speech',{method:'POST',headers:HJ(),body:JSON.stringify({
        input:stripMd(msg.content||'imagen generada'),
        model:'tts-kokoro', voice:cfg().voice, response_format:'mp3'
      })});
      if(r.status===401)return gate();
      if(!r.ok)throw new Error('HTTP '+r.status);
      url=URL.createObjectURL(await r.blob());
      audioCache.set(idx,url);
    }
    if(btn)btn.textContent='▷ escuchar';
    new Audio(url).play();
    refreshUsage();
  }catch(e){if(btn){btn.textContent='▷ escuchar';btn.title='Error: '+e.message}}
}

async function makeImage(prompt){
  const m=add('assistant','');
  const el=$('log').lastChild;el.textContent='dibujando...';
  try{
    const r=await fetch(BASE+'/image/generate',{method:'POST',headers:HJ(),body:JSON.stringify({
      model:cfg().imgModel,prompt,width:1024,height:1024,format:'webp',
      safe_mode:false,hide_watermark:false,variants:1
    })});
    if(r.status===401)return gate();
    const j=await r.json();
    if(!r.ok)throw new Error(j.error||('HTTP '+r.status));
    if(!j.images||!j.images.length)throw new Error('sin imagen');
    m.content='';m.image='data:image/webp;base64,'+j.images[0];
    save();paint();refreshUsage();
  }catch(e){m.err=true;m.content='Error al dibujar: '+e.message;save();paint()}
}

async function send(){
  if(ctrl){ctrl.abort();return}
  const text=$('inp').value.trim();if(!text)return;
  const c=cfg();
  if(!c.model){openCfg();setSt('Elige un modelo.','bad');return}
  $('inp').value='';$('inp').style.height='auto';

  if(/^\/img\s+/i.test(text)){
    add('user','▣ '+text.replace(/^\/img\s+/i,''));
    return makeImage(text.replace(/^\/img\s+/i,''));
  }
  add('user',text);

  const sys=c.sys+(mem.length?'\n\nLo que recuerdas de esta persona:\n- '+mem.join('\n- '):'');
  const body={model:c.model,
    messages:[{role:'system',content:sys},...msgs.filter(m=>!m.err&&m.role!=='system'&&m.content).map(m=>({role:m.role,content:m.content}))],
    temperature:c.temp,stream:true,
    venice_parameters:{strip_thinking_response:true,include_venice_system_prompt:false,enable_web_search:c.web?'auto':'off'}};

  const bubble=add('assistant','');
  const el=$('log').lastChild;el.textContent='…';
  ctrl=new AbortController();$('send').textContent='Parar';$('send').classList.add('stop');
  let acc='';
  try{
    const res=await fetch(BASE+'/chat/completions',{method:'POST',headers:HJ(),body:JSON.stringify(body),signal:ctrl.signal});
    if(res.status===401){msgs.pop();save();paint();return gate()}
    if(!res.ok){const t=await res.text();throw new Error('HTTP '+res.status+' — '+t.slice(0,300))}
    const rd=res.body.getReader(),dec=new TextDecoder();let buf='';
    while(true){
      const {done,value}=await rd.read();if(done)break;
      buf+=dec.decode(value,{stream:true});
      const lines=buf.split('\n');buf=lines.pop();
      for(const line of lines){
        const l=line.trim();if(!l.startsWith('data:'))continue;
        const d=l.slice(5).trim();if(!d||d==='[DONE]')continue;
        try{const j=JSON.parse(d),delta=j.choices&&j.choices[0]&&j.choices[0].delta&&j.choices[0].delta.content;
          if(delta){acc+=delta;bubble.content=acc;el.innerHTML=md(acc);$('log').scrollTop=$('log').scrollHeight}}catch(e){}
      }
    }
    if(!acc){bubble.content='(respuesta vacía)';el.textContent='(respuesta vacía)'}
    if(c.autoRead&&acc)speak(bubble,msgs.length-1,el.querySelector('.spk'));
  }catch(err){
    if(err.name==='AbortError'){bubble.content=acc+'\n\n*[cortado]*';el.innerHTML=md(bubble.content)}
    else{bubble.err=true;bubble.content='Error: '+err.message;el.className='m a err';el.textContent=bubble.content}
  }finally{
    ctrl=null;$('send').textContent='Enviar';$('send').classList.remove('stop');
    save();extractMem();refreshUsage();
  }
}

async function refreshUsage(){
  try{
    const r=await fetch(BASE+'/usage',{headers:HJ()});
    if(!r.ok)return;
    const j=await r.json();
    $('spend').textContent='$'+j.usd.toFixed(3)+' / $'+j.cap.toFixed(2);
  }catch(e){}
}

function setSt(t,cls){const s=$('st');s.textContent=t;s.className='st'+(cls?' '+cls:'')}
function setSub(){const m=ls(K.model,'');$('sub').textContent=m?('· '+m):'lista'}
function gate(){$('login').classList.add('on');$('pass').focus()}
function openCfg(){
  $('modelManual').value='';$('imgModelManual').value='';$('voiceManual').value='';
  $('sys').value=ls(K.sys,DEF_SYS);$('temp').value=ls(K.temp,'0.85');$('tv').textContent=$('temp').value;
  $('web').checked=ls(K.web,'')==='1';$('autoRead').checked=ls(K.autoRead,'')==='1';$('autoMem').checked=ls(K.autoMem,'')==='1';
  $('voice').value=ls(K.voice,'af_sky');
  $('cfg').classList.add('on');setSt('');
}
async function loadModels(){
  setSt('Cargando...');
  try{
    const [r1,r2]=await Promise.all([fetch(BASE+'/models?type=text',{headers:HJ()}),fetch(BASE+'/models?type=image',{headers:HJ()})]);
    if(!r1.ok)throw new Error('HTTP '+r1.status);
    const j=await r1.json(),list=(j.data||[]).map(x=>x.id).filter(Boolean).sort();
    const sel=$('model');sel.innerHTML='';
    list.forEach(id=>{const o=document.createElement('option');o.value=id;o.textContent=id;sel.appendChild(o)});
    const cur=ls(K.model,'');if(cur&&list.includes(cur))sel.value=cur;
    if(r2.ok){
      const j2=await r2.json(),l2=(j2.data||[]).map(x=>x.id).filter(Boolean).sort();
      const s2=$('imgModel');s2.innerHTML='';
      l2.forEach(id=>{const o=document.createElement('option');o.value=id;o.textContent=id;s2.appendChild(o)});
      const c2=ls(K.imgModel,'venice-sd35');if(l2.includes(c2))s2.value=c2;
    }
    setSt(list.length+' modelos cargados.','ok');
  }catch(e){setSt('No se pudo cargar: '+e.message,'bad')}
}
async function test(){
  setSt('Probando...');
  try{
    const r=await fetch(BASE+'/chat/completions',{method:'POST',headers:HJ(),body:JSON.stringify({model:cfg().model||'venice-uncensored',messages:[{role:'user',content:'di ok'}],max_completion_tokens:8})});
    if(!r.ok)throw new Error('HTTP '+r.status+' '+(await r.text()).slice(0,120));
    setSt('Conexión correcta.','ok');
  }catch(e){setSt('Falla: '+e.message,'bad')}
}
function saveCfg(){
  const c=cfg();
  ss(K.model,c.model);ss(K.imgModel,c.imgModel);ss(K.voice,c.voice);
  ss(K.sys,c.sys);ss(K.temp,String(c.temp));ss(K.web,c.web?'1':'');ss(K.autoRead,c.autoRead?'1':'');ss(K.autoMem,c.autoMem?'1':'');
  setSub();$('cfg').classList.remove('on');
}
function exportChat(){
  if(!msgs.length)return;
  const txt=msgs.map(m=>(m.role==='user'?'TÚ: ':'NAMI: ')+m.content+(m.image?' [imagen]':'')).join('\n\n');
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([txt],{type:'text/plain;charset=utf-8'}));
  a.download='nami-'+Date.now()+'.txt';a.click();
}

$('send').onclick=send;
$('gear').onclick=()=>$('cfg').classList.contains('on')?$('cfg').classList.remove('on'):openCfg();
$('memBtn').onclick=()=>{renderMem();$('autoMem').checked=ls(K.autoMem,'')==='1';$('memPanel').classList.add('on')};
$('closeMem').onclick=()=>{ss(K.autoMem,$('autoMem').checked?'1':'');$('memPanel').classList.remove('on')};
$('addFact').onclick=()=>{addFact($('newFact').value);$('newFact').value=''};
$('newFact').onkeydown=e=>{if(e.key==='Enter'){addFact($('newFact').value);$('newFact').value=''}};
$('clr').onclick=()=>{if(msgs.length&&!confirm('¿Borrar la conversación? (la memoria se queda)'))return;msgs=[];audioCache.clear();save();paint()};
$('exp').onclick=exportChat;$('load').onclick=loadModels;$('test').onclick=test;$('save').onclick=saveCfg;
$('rekey').onclick=()=>{$('gateKey').value='';$('gateSt').textContent='';$('keyGate').classList.add('on')};
$('temp').oninput=e=>$('tv').textContent=e.target.value;
$('imgBtn').onclick=()=>{$('inp').value='/img '+$('inp').value.replace(/^\/img\s*/i,'');$('inp').focus()};
$('inp').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();send()}});
$('inp').addEventListener('input',e=>{e.target.style.height='auto';e.target.style.height=Math.min(e.target.scrollHeight,130)+'px'});
$('pass').addEventListener('keydown',e=>{if(e.key==='Enter')$('loginBtn').click()});

$('loginBtn').onclick=async()=>{
  const p=$('pass').value;if(!p)return;
  $('loginSt').textContent='Comprobando...';
  try{
    const r=await fetch(BASE+'/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pass:p})});
    const j=await r.json();
    if(!r.ok)throw new Error(j.error||('HTTP '+r.status));
    ss(K.tok,j.token);
    $('pass').value='';$('loginSt').textContent='';
    $('login').classList.remove('on');
    await boot2();
  }catch(e){$('loginSt').textContent=e.message}
};

$('gateSave').onclick=async()=>{
  const k=$('gateKey').value.trim();if(!k)return;
  $('gateSt').textContent='Guardando...';
  try{
    const r=await fetch(BASE+'/setkey',{method:'POST',headers:HJ(),body:JSON.stringify({key:k})});
    if(r.status===401)return gate();
    if(!r.ok)throw new Error('HTTP '+r.status);
    $('gateSt').textContent='';
    $('keyGate').classList.remove('on');
    loadModels();
  }catch(e){$('gateSt').textContent='No se pudo guardar: '+e.message}
};

async function boot2(){
  refreshUsage();
  if(!ls(K.model,''))loadModels();
}

(async()=>{
  try{msgs=JSON.parse(ls(K.msgs,'[]'))||[]}catch(e){msgs=[]}
  loadMem();paint();setSub();
  if(!ls(K.tok,''))return gate();
  const r=await fetch(BASE+'/usage',{headers:HJ()}).catch(()=>null);
  if(!r||r.status===401)return gate();
  boot2();
})();
</script>
</body>
</html>
