const APP_VERSION='1.3.3'; // aligned with src/version.js by test/version.test.mjs
const $=id=>document.getElementById(id);
const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
const voiceAvailable=Boolean(SR);
const labels={local:'Local (sans LLM)',confirmed:'Confirmé','ai-proposal':'Proposition IA',unrecognized:'Non reconnu',ambiguous:'Précision demandée',ha:'Home Assistant','no-target':'Appareil inconnu'};
let config=null, pending=null, busy=false, recognition=null, installEvent=null;
let samples=[], firstDone=false, lastTrace=null, cmdSeq=0;
const now=()=>performance.now();
const num=v=>typeof v==='number'&&Number.isFinite(v);
const diff=(a,b)=>num(a)&&num(b)?b-a:null;
const fmt=v=>num(v)?Math.round(v)+' ms':'—';

/* ---------- Identité de l'appareil ---------- */
function deviceLabel(){
  const ua=navigator.userAgent||'';
  const m=ua.match(/Android[^;)]*;\s*([^;)]+?)(?:\s+Build[^;)]*)?[;)]/);
  if(m)return m[1].trim().slice(0,60);
  if(/iPhone/.test(ua))return 'iPhone';
  if(/iPad/.test(ua))return 'iPad';
  if(/Macintosh/.test(ua))return 'Mac';
  if(/Windows/.test(ua))return 'Windows';
  if(/Linux/.test(ua))return 'Linux';
  return 'Navigateur';
}

/* ---------- API ---------- */
class ApiError extends Error{constructor(msg,status){super(msg);this.status=status;}}
function showAuth(msg){
  $('auth').hidden=false;config=null;
  $('autherror').hidden=!msg;$('autherror').textContent=msg||'';
}
async function api(path,body,method){
  const m=method||(body!==undefined?'POST':'GET');
  const r=await fetch(path,{method:m,credentials:'same-origin',cache:'no-store',headers:body!==undefined?{'Content-Type':'application/json'}:{},body:body!==undefined?JSON.stringify(body):undefined});
  let j={};const t=await r.text();if(t){try{j=JSON.parse(t);}catch{j={};}}
  if(r.status===429)throw new ApiError('Trop de tentatives, réessayez dans une minute',429);
  if(r.status===401){showAuth('');throw new ApiError('Clé d’accès requise',401);}
  if(!r.ok)throw new ApiError(j.error||'Erreur de connexion',r.status);
  return j;
}

/* ---------- Statistiques de session ---------- */
function pct(q){const o=[...samples].sort((a,b)=>a-b);return o.length?Math.round(o[Math.ceil(q*o.length)-1]):null;}
function showStats(ms){
  samples.push(ms);if(samples.length>200)samples.shift();
  $('last').textContent=Math.round(ms);$('p50').textContent=pct(.5);$('p95').textContent=pct(.95);
}
function renderBreakdown(t){
  if(!t)return;
  const m=t.marks,s=t.server||{};
  $('m-mic').textContent=fmt(diff(m.tap,m.micStart));
  $('m-final').textContent=fmt(diff(m.lastInterim,m.final));
  $('m-api').textContent=fmt(diff(m.reqSent,m.resRecv));
  $('m-ack').textContent=fmt(s.ackMs);
  $('m-confirm').textContent=fmt(s.confirmMs);
  $('m-audio').textContent=fmt(diff(m.final,m.ttsStart));
}

/* ---------- Traces ---------- */
function newTrace(source){
  return {traceId:null,source,utterance:'',route:null,confirmed:null,pending:false,server:null,warm:firstDone,
    net:[navigator.connection?.type,navigator.connection?.effectiveType].filter(Boolean).join('/')||null,ua:deviceLabel(),marks:{},sent:false,timer:null};
}
function sendTrace(t){
  if(t.sent)return;t.sent=true;clearTimeout(t.timer);
  const marks={};for(const [k,v] of Object.entries(t.marks))if(num(v))marks[k]=Math.round(v*10)/10;
  const body={traceId:t.traceId||undefined,source:t.source,utterance:(t.utterance||'').slice(0,300),route:t.route||undefined,
    confirmed:t.confirmed,pending:t.pending||undefined,warm:t.warm,net:t.net||undefined,ua:(t.ua||'').slice(0,100),appVersion:APP_VERSION,marks,server:t.server||undefined};
  try{fetch('/api/metrics',{method:'POST',credentials:'same-origin',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).catch(()=>{});}catch{}
}

/* ---------- Synthèse vocale ---------- */
function speak(text,trace,late){
  if(!('speechSynthesis' in window))return;
  if(!late)window.speechSynthesis.cancel(); // le second message se met à la suite du premier, sans le couper
  const u=new SpeechSynthesisUtterance(text);u.lang='fr-FR';
  u.onstart=()=>{if(!trace)return;if(late){trace.marks.lateTtsStart=now();sendTrace(trace);}else{trace.marks.ttsStart=now();renderBreakdown(trace);if(!trace.pending)sendTrace(trace);}};
  u.onend=()=>{if(trace&&!late)trace.marks.ttsEnd=now();};
  window.speechSynthesis.speak(u);
}

/* ---------- Affichage ---------- */
function setBusy(x){busy=x;$('mic').disabled=x||!voiceAvailable;$('benchmark').disabled=x;$('form').querySelector('button').disabled=x;$('confirm').disabled=x;}
function showReply(text,unconf){$('reply').textContent=text;$('reply').classList.toggle('unconf',unconf);$('unconfirmed').hidden=!unconf;}
// "Lequel ?" : one button per candidate, each runs the operation the original verb meant for that device.
function showChoices(list){
  document.getElementById('choices')?.remove();
  if(!Array.isArray(list)||!list.length)return;
  const row=document.createElement('div');row.id='choices';row.className='chiprow';
  for(const c of list){const b=document.createElement('button');b.type='button';b.textContent=c.name;b.onclick=()=>execute({operation:c.operation,id:c.id},'chip');row.append(b);}
  $('reply').after(row);
}
function result(r,trace,fromVoice,seq){
  const unconf=r.confirmed===false;
  showReply(r.text,unconf);
  $('route').textContent=labels[r.route]||r.route||'';
  showChoices(r.ambiguous);
  pending=r.proposal||null;$('confirm').hidden=!pending;
  if(pending){const d=config?.devices.find(d=>d.id===pending.id);$('confirm').textContent='Confirmer : '+(d?.type==='cover'&&pending.operation!=='state'?(pending.operation==='on'?'ouvrir':'fermer'):({on:'allumer',off:'éteindre',activate:'activer',state:'consulter'}[pending.operation]||pending.operation))+' '+(d?.name||pending.id);}
  trace.traceId=r.traceId||null;trace.route=r.route||null;trace.confirmed=typeof r.confirmed==='boolean'?r.confirmed:null;trace.pending=r.pending===true;
  trace.server=r.timings?{...r.timings}:(num(r.serverMs)?{serverMs:r.serverMs}:null);
  firstDone=true;lastTrace=trace;
  const api=diff(trace.marks.reqSent,trace.marks.resRecv);
  if(r.route==='local'||r.route==='confirmed')showStats(api);
  $('detail').textContent='Aller-retour API : '+fmt(api)+' · serveur : '+fmt(r.timings?.serverMs??r.serverMs)+'. Les segments se recouvrent : ne pas les additionner.';
  renderBreakdown(trace);
  trace.timer=setTimeout(()=>sendTrace(trace),trace.pending?15000:5000);
  if(fromVoice)speak(r.text,trace);
  if(trace.pending)follow(r.traceId,trace,fromVoice,seq);
}
// Deuxième temps : attente longue de la confirmation, sans bloquer la saisie suivante.
async function follow(traceId,trace,fromVoice,seq){
  let j;
  const url='/api/command/'+encodeURIComponent(traceId)+'/result';
  try{
    try{j=await api(url);}
    catch(e){if(e.status)throw e;j=await api(url);} // une seule nouvelle tentative, sur erreur réseau seulement
  }catch(e){j={confirmed:false,text:'Confirmation indisponible. Vérifie l’appareil.'};}
  if(typeof j.text!=='string'||!j.text)j={...j,text:j.confirmed===true?'Commande confirmée.':'Pas de confirmation. Vérifie l’appareil.'};
  trace.marks.lateResult=now();trace.confirmed=j.confirmed===true;
  if(trace.server&&num(j.timings?.confirmMs))trace.server={...trace.server,confirmMs:j.timings.confirmMs};
  const current=seq===cmdSeq; // sinon une autre commande a démarré : on ne touche pas à sa réponse
  const failed=j.confirmed!==true;
  if(current){showReply(j.text,failed);renderBreakdown(trace);}
  else{
    // Un échec reste visible dans une zone persistante ; une confirmation tardive reste discrète.
    const a=$('latealert');a.textContent=(failed?'':'Confirmé : ')+j.text;a.classList.toggle('ok',!failed);a.hidden=false;
  }
  clearTimeout(trace.timer);
  const say=fromVoice&&(current||failed);   // jamais de cancel() : la phrase passe en fin de file
  trace.timer=setTimeout(()=>sendTrace(trace),say?5000:500);
  if(say)speak(j.text,trace,true);
}
async function call(path,body,trace,fromVoice){
  setBusy(true);pending=null;showChoices(null);$('confirm').hidden=true;$('reply').textContent='Traitement…';$('reply').classList.remove('unconf');$('unconfirmed').hidden=true;
  const seq=++cmdSeq;trace.marks.reqSent=now();
  try{const r=await api(path,body);trace.marks.resRecv=now();result(r,trace,fromVoice,seq);return r;}
  catch(e){$('reply').textContent=e.message;$('route').textContent='Erreur';}
  finally{setBusy(false);}
}
function run(text,source='text',trace=null,fromVoice=false){
  if(busy||!text.trim())return;
  const t=trace||newTrace(source);t.utterance=text;$('utterance').textContent=text;
  return call('/api/command',{text},t,fromVoice);
}
function execute(intent,source='chip'){
  if(busy||!intent)return;
  const t=newTrace(source);t.utterance=intent.operation+' '+intent.id;
  return call('/api/execute',intent,t,false);
}

/* ---------- Configuration, badge, commandes rapides ---------- */
function buildChips(){
  const root=$('chips');root.replaceChildren();
  const groups=new Map();
  for(const d of config.devices){const k=d.room||'';if(!groups.has(k))groups.set(k,[]);groups.get(k).push(d);}
  for(const [room,devs] of groups){
    const g=document.createElement('div');g.className='chipgroup';
    if(room){const h=document.createElement('h3');h.textContent=room;g.append(h);}
    const row=document.createElement('div');row.className='chiprow';
    for(const d of devs){
      const nm=d.aliases?.[0]||d.name;
      const add=(label,fn)=>{const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=fn;row.append(b);};
      if(d.canControl&&d.type==='scene')add('Active '+nm,()=>run('Active '+nm,'chip'));
      else if(d.canControl&&d.type==='cover'){add('Ouvre '+nm,()=>run('Ouvre '+nm,'chip'));add('Ferme '+nm,()=>run('Ferme '+nm,'chip'));}
      else if(d.canControl){add('Allume '+nm,()=>run('Allume '+nm,'chip'));add('Éteins '+nm,()=>run('Éteins '+nm,'chip'));}
      else add('État : '+d.name,()=>execute({operation:'state',id:d.id}));
    }
    g.append(row);root.append(g);
  }
}
function renderStatus(){
  const c=config.connector||{};
  const mode=config.mode==='demo'?'Mode démo':'Home Assistant';
  const tr={ws:'WebSocket',rest:'REST',sim:'simulé'}[c.transport]||c.transport||'';
  const ok=c.connected!==false;
  $('status').textContent=mode+' · '+(ok?(tr||'connecté'):'connecteur déconnecté');
  $('status').classList.toggle('off',!ok);
  $('version').textContent=config.version?'Talkaz v'+config.version:'';
}
async function load(){
  try{
    config=await api('/api/config');$('auth').hidden=true;
    renderStatus();buildChips();if(!$('reply').textContent)$('reply').textContent=config.hint||'';
    if($('devicespanel').open)loadSessions();
  }catch(e){
    $('status').textContent='Non connecté';$('status').classList.add('off');
    if(e.status!==401)$('reply').textContent=e.message;
  }
}

/* ---------- Appairage et sessions ---------- */
async function pair(){
  const key=$('key').value;if(!key)return;
  try{
    await api('/api/session',{key,label:deviceLabel()});
    $('key').value='';$('autherror').hidden=true;await load();
  }catch(e){
    $('key').value='';
    showAuth(e.status===401?'Clé incorrecte.':e.message);
  }
}
$('connect').onclick=pair;
$('key').addEventListener('keydown',e=>{if(e.key==='Enter')pair();});
$('logout').onclick=async()=>{
  try{await fetch('/api/logout',{method:'POST',credentials:'same-origin'});}catch{}
  showAuth('');$('status').textContent='Non connecté';
};
async function loadSessions(){
  const ul=$('sessions'),msg=$('sessionsmsg');msg.textContent='';
  try{
    const j=await api('/api/sessions');const list=Array.isArray(j)?j:(j.sessions||[]);
    ul.replaceChildren();
    for(const s of list){
      const li=document.createElement('li'),info=document.createElement('div'),name=document.createElement('span');
      name.textContent=s.label||'Appareil';if(s.current){name.className='cur';name.textContent+=' (cet appareil)';}
      const small=document.createElement('small');
      const d=v=>v?new Date(v).toLocaleString('fr-FR',{dateStyle:'short',timeStyle:'short'}):'—';
      small.textContent='Dernière activité : '+d(s.lastSeenAt)+' · expire : '+d(s.expiresAt);
      info.append(name,small);
      const b=document.createElement('button');b.type='button';b.className='outline';b.textContent='Révoquer';
      b.setAttribute('aria-label','Révoquer '+(s.label||'cet appareil'));
      b.onclick=async()=>{
        try{await api('/api/sessions/'+encodeURIComponent(s.id),undefined,'DELETE');}
        catch(e){msg.textContent=e.message;return;}
        if(s.current){showAuth('');$('status').textContent='Non connecté';}else loadSessions();
      };
      li.append(info,b);ul.append(li);
    }
    if(!list.length)msg.textContent='Aucune session.';
  }catch(e){if(e.status!==401)msg.textContent=e.message;}
}
$('devicespanel').addEventListener('toggle',()=>{if($('devicespanel').open&&config)loadSessions();});

/* ---------- Saisie texte et confirmation ---------- */
$('confirm').onclick=()=>execute(pending,'text');
$('form').onsubmit=e=>{e.preventDefault();const text=$('command').value;$('command').value='';run(text,'text');};

/* ---------- Reconnaissance vocale ---------- */
if(!voiceAvailable){$('mic').disabled=true;$('micstatus').textContent='Reconnaissance vocale indisponible ici. Utilisez le clavier.';}
// Keep the phone Wi-Fi radio awake while the user speaks (Android power save adds ~100 ms otherwise).
// Tiny unauthenticated GET, throttled; it never touches a device.
let lastWarm=0;
function warmUp(){const t=now();if(t-lastWarm<300)return;lastWarm=t;fetch('/api/health',{cache:'no-store',credentials:'same-origin'}).catch(()=>{});}
$('mic').onclick=()=>{
  if(recognition){recognition.stop();return;}
  if(busy)return;
  const tap=now();
  window.speechSynthesis?.cancel(); // interruption de l'assistant
  const trace=newTrace('voice');trace.marks.tap=tap;warmUp();
  const rec=new SR();recognition=rec;rec.lang='fr-FR';rec.interimResults=true;rec.continuous=false;rec.maxAlternatives=1;
  let submitted=false;
  rec.onstart=()=>{trace.marks.micStart=now();$('mic').classList.add('listening');$('micstatus').textContent='Je vous écoute…';};
  rec.onaudiostart=()=>{trace.marks.audioStart=now();};
  rec.onspeechstart=()=>{trace.marks.speechStart=now();warmUp();};
  rec.onspeechend=()=>{trace.marks.speechEnd=now();};
  rec.onaudioend=()=>{trace.marks.audioEnd=now();};
  rec.onresult=e=>{
    warmUp();
    if(submitted)return;
    let interim='',final='';
    for(let i=e.resultIndex;i<e.results.length;i++){
      const res=e.results[i];
      if(res.isFinal)final+=res[0].transcript;else interim+=res[0].transcript;
    }
    if(final.trim()){submitted=true;trace.marks.final=now();run(final.trim(),'voice',trace,true);return;}
    if(interim){
      const t=now();if(!num(trace.marks.firstInterim))trace.marks.firstInterim=t;trace.marks.lastInterim=t;
      $('utterance').textContent=interim; // affichage seul : aucune action
    }
  };
  rec.onerror=e=>{$('micstatus').textContent='Microphone : '+e.error;};
  rec.onend=()=>{recognition=null;$('mic').classList.remove('listening');if($('micstatus').textContent==='Je vous écoute…')$('micstatus').textContent='Appuyez pour parler';};
  try{rec.start();}catch(e){recognition=null;$('micstatus').textContent='Impossible de démarrer le microphone.';}
};

/* ---------- Test x10 (lectures seules) ---------- */
$('benchmark').onclick=async()=>{
  if(busy||!config)return;
  const d=config.devices.find(x=>x.canControl)||config.devices[0];if(!d)return;
  samples=[];let completed=0;
  try{
    for(let i=0;i<10;i++){
      const t=newTrace('bench');t.utterance='state '+d.id;
      const r=await call('/api/execute',{operation:'state',id:d.id},t,false);
      if(!r)throw new Error('lecture '+(i+1)+' en échec');
      completed++;showStats(diff(t.marks.reqSent,t.marks.resRecv));
      $('detail').textContent='Lecture '+completed+'/10 · aucun changement d’état.';
    }
  }catch(e){$('detail').textContent='Test interrompu : '+e.message;}
};

/* ---------- Installation, service worker ---------- */
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();installEvent=e;$('install').hidden=false;});
$('install').onclick=async()=>{if(installEvent){await installEvent.prompt();installEvent=null;$('install').hidden=true;}};
if('serviceWorker' in navigator&&window.isSecureContext)navigator.serviceWorker.register('/sw.js').catch(()=>{});
$('latealert').onclick=()=>{$('latealert').hidden=true;};
load();
