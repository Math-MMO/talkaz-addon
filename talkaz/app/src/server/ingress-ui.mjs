// The installer page (Home Assistant ingress). Three static files served by ingress.mjs, and the fonts of ingress-fonts.mjs.
// Relative URLs only: the page lives under /api/hassio_ingress/<token>/. No inline script and no inline style: the page passes the strict CSP
// of ingress.mjs. Charter TOLTEK (toltekdesign): Obsidian / Graphite / Ivory, Jade as the only accent, Jura (titles), Work Sans (text),
// Geist Mono (data). Fonts are served by the module (OFL), nothing is downloaded from another site. Style "Calme", "vous" form.

// Shared by the administrator page and the page of a family member: the two buttons that carry the link of an invitation or of a commissioning.
// The link has a secret token. It goes to the href of the button and to the clipboard on request, and nowhere else (never the text of the page).
// Only a link of the Talkaz scheme becomes a button. The clipboard API needs a secure context (https): Home Assistant is often served over plain
// http on the home network, so the copy falls back to execCommand.
const LINK_JS = `
  function linkButtons(boxId) {
    var link = '', timer = null;
    function copyText(t) {
      if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t);
      return new Promise(function (resolve, reject) {
        var ta = document.createElement('textarea'); ta.value = t; ta.setAttribute('readonly', ''); ta.className = 'offscreen'; document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy') ? resolve() : reject(new Error('copie')); } catch (e) { reject(e); } finally { document.body.removeChild(ta); }
      });
    }
    $('copy-link').addEventListener('click', function () {
      var b = $('copy-link'); clearFail();
      if (!link) return;
      copyText(link).then(function () {
        b.textContent = 'Lien copié'; clearTimeout(timer); timer = setTimeout(function () { b.textContent = 'Copier le lien'; }, 3000);
      }, function () { fail(new Error('Copie impossible. Touchez « Ouvrir dans Talkaz ».')); });
    });
    return {
      show: function (l) {
        link = typeof l === 'string' && l.indexOf('talkaz://join?') === 0 ? l : '';
        if (link) $('open-app').setAttribute('href', link); else $('open-app').removeAttribute('href');
        $(boxId).hidden = !link;
        return link !== '';
      },
      hide: function () { link = ''; $('open-app').removeAttribute('href'); $(boxId).hidden = true; }
    };
  }
`;

export const html = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Talkaz</title>
<link rel="stylesheet" href="ui.css">
</head>
<body>
<main>
  <header>
    <svg class="logo" viewBox="30 55 140 105" aria-hidden="true" focusable="false"><polygon points="30.5,60 84,60 84,134 71.7,120 71.7,80"/><polygon points="92.6,60 107.4,60 107.4,140 100,156 92.6,140"/><polygon points="115.5,60 169.5,60 128.3,80 128.3,120 115.5,134"/></svg>
    <div>
      <h1 id="home-name">Talkaz</h1>
      <p id="version" class="data"></p>
    </div>
  </header>
  <p id="error" class="error" role="alert" hidden></p>

  <section id="commission">
    <h2>Mise en service</h2>
    <p id="commission-intro"></p>
    <div id="qr" class="qr" hidden></div>
    <p id="commission-actions" class="actions" hidden>
      <a id="open-app" class="btn" rel="noopener noreferrer">Ouvrir dans Talkaz</a>
      <button id="copy-link" type="button" class="quiet">Copier le lien</button>
    </p>
    <p id="commission-help" class="note" hidden></p>
    <p id="expires" class="note"></p>
    <button id="new-commission" type="button" hidden>Nouvelle mise en service</button>
  </section>

  <section>
    <h2>La maison</h2>
    <dl>
      <dt>Adresses</dt><dd id="addresses">…</dd>
      <dt>Home Assistant</dt><dd id="ha">…</dd>
      <dt>Loxone</dt><dd id="loxone">…</dd>
      <dt>Noms des appareils</dt><dd id="source">…</dd>
      <dt>Assistant IA</dt><dd id="ai">…</dd>
      <dt>Empreinte du certificat</dt><dd id="fingerprint" class="data">…</dd>
      <dt>Application Android</dt><dd><span id="apk"></span><a id="apk-download" class="btn" href="download/talkaz.apk" download="talkaz.apk" hidden>Télécharger l’application</a></dd>
      <dt>Version proposée</dt><dd id="app-version" class="data">…</dd>
      <dt>Certificat de l’application</dt><dd id="app-cert" class="data">…</dd>
    </dl>
  </section>

  <section id="assist">
    <h2>Assistant de secours Home Assistant</h2>
    <p id="assist-state"></p>
    <div id="assist-detail" hidden>
      <p class="note">Home Assistant pourrait commander ces appareils sans la confirmation de Talkaz. Retirez-les d’Assist. Un script ou un bouton se règle aussi dans « Scripts et boutons », plus bas :</p>
      <ul id="assist-list" class="rows"></ul>
      <ol class="note">
        <li>Ouvrez Home Assistant, puis Paramètres, puis Assistants vocaux.</li>
        <li>Ouvrez l’onglet « Exposer ».</li>
        <li>Décochez chaque appareil de la liste, ou ouvrez-le et coupez « Assist ».</li>
        <li>Revenez ici. Le secours se remet en marche tout seul, en quelques secondes.</li>
      </ol>
    </div>
  </section>

  <section id="voice" hidden>
    <h2>Scripts et boutons</h2>
    <p class="note">Un script ou un bouton de Home Assistant peut tout faire, même ouvrir une serrure. Talkaz ne le lance à la voix que si vous l’autorisez ici.</p>
    <ul id="voice-list" class="rows"></ul>
  </section>

  <section>
    <h2>Téléphones</h2>
    <p class="note">Retirez un téléphone perdu. Un téléphone retiré ne peut plus rien commander.</p>
    <ul id="devices" class="rows"></ul>
  </section>

  <section>
    <h2>Dernières phrases</h2>
    <p class="note">Les 20 dernières phrases dites à la maison, de la plus récente à la plus ancienne. Elles restent en mémoire : un redémarrage du module les efface. Rien n’est écrit sur le disque.</p>
    <ul id="phrases" class="rows"></ul>
  </section>

  <section>
    <h2>Historique de l’alarme</h2>
    <p class="note">Les 50 derniers événements, du plus récent au plus ancien. Cette liste se lit seulement.</p>
    <ul id="history" class="rows"></ul>
  </section>
</main>
<script src="ui.js"></script>
</body>
</html>
`;

// The page of a family member (a Home Assistant user who is not an administrator): the download of the application and its version, nothing else.
// Served instead of `html` and `js` when the Supervisor does not say that the user is in the group system-admin (ingress.mjs).
export const viewerHtml = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Talkaz</title>
<link rel="stylesheet" href="ui.css">
</head>
<body>
<main>
  <header>
    <svg class="logo" viewBox="30 55 140 105" aria-hidden="true" focusable="false"><polygon points="30.5,60 84,60 84,134 71.7,120 71.7,80"/><polygon points="92.6,60 107.4,60 107.4,140 100,156 92.6,140"/><polygon points="115.5,60 169.5,60 128.3,80 128.3,120 115.5,134"/></svg>
    <div>
      <h1>Talkaz</h1>
      <p id="version" class="data"></p>
    </div>
  </header>
  <p id="error" class="error" role="alert" hidden></p>
  <section>
    <h2>Application Android</h2>
    <p>Installez l’application Talkaz sur votre téléphone pour commander la maison à la voix.</p>
    <p class="actions"><a id="apk-download" class="btn" href="download/talkaz.apk" download="talkaz.apk" hidden>Télécharger l’application</a></p>
    <p id="app-version" class="data"></p>
  </section>
  <section>
    <h2>Rejoindre la maison</h2>
    <p>Quand l’application est installée, touchez le bouton. Talkaz s’ouvre et vous rejoignez la maison, sans code à scanner.</p>
    <p class="actions"><button id="join-home" type="button">Ouvrir dans Talkaz</button></p>
    <p id="join-actions" class="actions" hidden>
      <a id="open-app" class="btn" rel="noopener noreferrer">Ouvrir dans Talkaz</a>
      <button id="copy-link" type="button" class="quiet">Copier le lien</button>
    </p>
    <p id="join-help" class="note" hidden>Le lien vaut 10 minutes et ne sert qu’une fois. Si rien ne s’ouvre, touchez « Copier le lien », ouvrez Talkaz et choisissez « Coller l’invitation ».</p>
    <p class="note">Les réglages de la maison sont réservés aux administrateurs de Home Assistant.</p>
  </section>
</main>
<script src="ui.js"></script>
</body>
</html>
`;

export const viewerJs = `'use strict';
(function () {
  var $ = function (id) { return document.getElementById(id); };
  function fail(e) { var el = $('error'); el.textContent = e && e.message ? e.message : 'Erreur'; el.hidden = false; }
  function clearFail() { $('error').hidden = true; }
  ${LINK_JS}
  var box = linkButtons('join-actions');
  // The invitation is made on demand (one tap), never when the page opens: it is limited and it expires.
  $('join-home').addEventListener('click', function () {
    clearFail(); $('join-home').disabled = true;
    fetch('api/invite-me', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Talkaz-Ingress': '1'}, body: '{}', cache: 'no-store'})
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Erreur'); return j; }); })
      .then(function (j) {
        $('join-home').disabled = false;
        if (!box.show(j.link)) throw new Error('Invitation invalide.');
        $('join-home').hidden = true; $('join-help').hidden = false;
        window.location.href = j.link;   // right after the tap: the phone opens Talkaz. The button above does the same if it did not.
      })
      .catch(function (e) { $('join-home').disabled = false; fail(e); });
  });
  fetch('api/app-info', {cache: 'no-store'})
    .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Erreur'); return j; }); })
    .then(function (s) {
      $('version').textContent = 'Talkaz ' + s.version;
      $('apk-download').hidden = !s.app;
      $('app-version').textContent = s.app ? 'Version proposée : ' + s.app.versionName + ' (' + Math.round(s.app.size / 1048576 * 10) / 10 + ' Mo)' : 'L’application n’est pas disponible dans ce module pour le moment.';
    })
    .catch(function (e) { $('error').textContent = e && e.message ? e.message : 'Erreur'; $('error').hidden = false; });
})();
`;

export const css = `@font-face { font-family: 'Jura'; font-weight: 300; font-style: normal; font-display: swap; src: url(fonts/jura-300.woff2) format('woff2'); }
@font-face { font-family: 'Jura'; font-weight: 500; font-style: normal; font-display: swap; src: url(fonts/jura-500.woff2) format('woff2'); }
@font-face { font-family: 'Work Sans'; font-weight: 400; font-style: normal; font-display: swap; src: url(fonts/worksans-400.woff2) format('woff2'); }
@font-face { font-family: 'Work Sans'; font-weight: 600; font-style: normal; font-display: swap; src: url(fonts/worksans-600.woff2) format('woff2'); }
@font-face { font-family: 'Geist Mono'; font-weight: 100 900; font-style: normal; font-display: swap; src: url(fonts/geistmono.woff2) format('woff2'); }
:root { --obsidian: #0D0D0F; --graphite: #1A1A1E; --slate: #2A2A30; --titanium: #48484F; --silver: #8C8C94; --ivory: #F5F3EE; --jade: #2D8B70; --jade-light: #5BB89E; --error: #C45C5C;
  --display: 'Jura', sans-serif; --body: 'Work Sans', sans-serif; --mono: 'Geist Mono', monospace; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--obsidian); color: var(--ivory); font: 400 15px/1.6 var(--body); }
main { max-width: 640px; margin: 0 auto; padding: 40px 20px 72px; }
header { display: flex; align-items: center; gap: 16px; padding-bottom: 8px; }
.logo { width: 44px; height: 33px; flex: none; fill: var(--jade); }
h1 { margin: 0; font: 300 28px/1.1 var(--display); letter-spacing: -0.02em; }
h2 { margin: 0 0 12px; font: 500 18px/1.3 var(--display); letter-spacing: -0.01em; color: var(--ivory); }
section { margin-top: 24px; padding: 24px; background: var(--graphite); border-radius: 12px; }
p { margin: 8px 0; }
.note { color: var(--silver); font-size: 14px; }
.data { font-family: var(--mono); font-size: 12px; color: var(--silver); word-break: break-all; margin: 2px 0 0; }
.error { margin-top: 16px; padding: 12px 16px; border-radius: 8px; background: var(--graphite); color: var(--error); border-left: 3px solid var(--error); }
dl { display: grid; grid-template-columns: 11rem 1fr; gap: 10px 16px; margin: 0; }
dt { color: var(--silver); }
dd { margin: 0; }
dd.data { color: var(--ivory); }
.qr { display: inline-block; margin: 8px 0; padding: 12px; border-radius: 12px; background: var(--ivory); }
.qr svg { display: block; width: 240px; height: 240px; }
.qr svg rect { fill: var(--ivory); }
.qr svg path { fill: var(--obsidian); }
button { font: 600 14px/1 var(--body); padding: 12px 20px; border-radius: 8px; border: 1px solid var(--jade); background: var(--jade); color: var(--ivory); cursor: pointer; transition: background .2s, border-color .2s; }
button:hover { background: var(--jade-light); border-color: var(--jade-light); color: var(--obsidian); }
button:focus-visible, a:focus-visible { outline: 2px solid var(--jade-light); outline-offset: 2px; }
a.btn { display: inline-block; font: 600 14px/1 var(--body); padding: 12px 20px; border-radius: 8px; border: 1px solid var(--jade); background: var(--jade); color: var(--ivory); text-decoration: none; transition: background .2s, border-color .2s; }
a.btn:hover { background: var(--jade-light); border-color: var(--jade-light); color: var(--obsidian); }
a.btn[hidden] { display: none; }
.actions { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
.actions[hidden] { display: none; }
.offscreen { position: fixed; left: -9999px; top: 0; opacity: 0; }
button.quiet { background: transparent; color: var(--silver); border-color: var(--titanium); padding: 8px 14px; }
button.quiet:hover { background: var(--slate); border-color: var(--silver); color: var(--ivory); }
.rows { list-style: none; padding: 0; margin: 0; }
ol.note { margin: 12px 0 0; padding-left: 20px; }
.rows li { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 0; border-top: 1px solid var(--slate); }
.rows li:first-child { border-top: 0; }
.rows .main { min-width: 0; }
.rows .when { font: 400 12px/1.4 var(--mono); color: var(--silver); }
.tag { display: inline-block; margin-left: 8px; padding: 2px 10px; border-radius: 99px; background: var(--slate); color: var(--jade-light); font: 500 12px/1.4 var(--mono); }
.tag.refused { color: var(--error); }
a { color: var(--jade-light); word-break: break-all; }
@media (max-width: 480px) { dl { grid-template-columns: 1fr; gap: 2px 0; } dd { margin-bottom: 10px; } section { padding: 20px; } }
@media (prefers-reduced-motion: reduce) { button, a.btn { transition: none; } }
`;

export const js = `'use strict';
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var HEAD = {'X-Talkaz-Ingress': '1'};
  function api(path, opt) {
    opt = opt || {};
    return fetch(path, {method: opt.method || 'GET', headers: opt.method ? Object.assign({'Content-Type': 'application/json'}, HEAD) : {}, body: opt.method === 'POST' ? JSON.stringify(opt.body || {}) : undefined, cache: 'no-store'})
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Erreur'); return j; }); });
  }
  function fail(e) { var el = $('error'); el.textContent = e && e.message ? e.message : 'Erreur'; el.hidden = false; }
  function clearFail() { $('error').hidden = true; }
  function text(id, v) { $(id).textContent = v; }
  ${LINK_JS}
  function conn(c, onWord, offWord) { return c && c.connected ? onWord : (c && c.enabled === false ? 'Non configuré' : offWord); }

  var admins = 0, qrAdmins = null;
  var linkBox = linkButtons('commission-actions');   // the link carries a secret token: it lives in the href of the button, never in the text of the page
  function hideCommission() { $('qr').hidden = true; linkBox.hide(); $('commission-help').hidden = true; text('expires', ''); qrAdmins = null; }
  function renderState(s) {
    admins = s.admins;
    if (qrAdmins !== null && s.admins !== qrAdmins) hideCommission();   // a phone joined: the code is spent
    text('home-name', s.home.name); text('version', 'Talkaz ' + s.version + ' · maison ' + s.home.id.slice(0, 8));
    text('addresses', s.address.ips.length ? s.address.ips.join(', ') + ' (port ' + s.address.port + ')' : 'Inconnue. Renseignez l’option host_addresses du module.');
    text('ha', conn(s.connections.homeAssistant, 'Connecté (' + s.haVia + ')', 'Non connecté'));
    text('loxone', conn(s.connections.loxone, 'Connecté', 'Non connecté'));
    text('source', s.deviceSource === 'exposed' ? 'Appareils exposés à Assist dans Home Assistant' + (s.devicesCount === null ? '' : ' (' + s.devicesCount + ')') : 'Fichier devices.json et Home Assistant' + (s.devicesCount === null ? '' : ' (' + s.devicesCount + ')'));
    renderAssist(s.assist);
    renderVoice(s.voice || []);
    text('ai', s.ai ? 'Activé (clé du client)' : 'Désactivé');
    text('fingerprint', s.tls ? s.tls.fingerprint : 'Aucun certificat');
    text('apk', s.app ? '' : (s.apkUrl ? s.apkUrl : 'Application indisponible dans ce module.'));
    $('apk-download').hidden = !s.app;
    text('app-version', s.app ? s.app.versionName + ' (code ' + s.app.versionCode + ', ' + Math.round(s.app.size / 1048576 * 10) / 10 + ' Mo)' : 'Aucune');
    text('app-cert', s.app ? s.app.certSha256 : 'Aucun');
    var needs = s.admins === 0;
    text('commission-intro', needs
      ? 'Aucun administrateur. Scannez ce code avec l’application Talkaz pour mettre la maison en service.'
      : s.admins + ' administrateur(s). Pour ajouter un téléphone administrateur de l’installateur, lancez une nouvelle mise en service.');
    $('new-commission').hidden = needs;
    renderDevices(s.devices);
    return needs;
  }

  function renderDevices(list) {
    var ul = $('devices'); ul.textContent = '';
    if (!list.length) { var li = document.createElement('li'); li.textContent = 'Aucun téléphone.'; ul.appendChild(li); return; }
    list.forEach(function (d) {
      var li = document.createElement('li'), left = document.createElement('span');
      left.textContent = (d.name || d.label);
      [d.role === 'admin' ? 'administrateur' : (d.legacy ? 'ancienne clé' : 'membre'), d.installer ? 'installateur' : null, d.viaHa ? 'via Home Assistant : ' + (d.viaHa.name || 'utilisateur') : null, d.key ? (d.key.status === 'active' ? 'empreinte' : 'empreinte en attente') : null].forEach(function (t) {
        if (!t) return; var s = document.createElement('span'); s.className = 'tag'; s.textContent = t; left.appendChild(s);
      });
      var b = document.createElement('button'); b.type = 'button'; b.className = 'quiet'; b.textContent = 'Retirer';
      b.addEventListener('click', function () {
        if (!window.confirm('Retirer ' + (d.name || d.label) + ' ?')) return;
        api('api/devices/' + encodeURIComponent(d.id), {method: 'DELETE'}).then(load, fail);
      });
      li.appendChild(left); li.appendChild(b); ul.appendChild(li);
    });
  }

  var ASSIST_WHY = {disabled: 'Le secours est désactivé dans les options du module.', unavailable: 'Le secours n’est pas disponible dans ce mode.',
    'exposure-unknown': 'Coupé : Talkaz ne peut pas lire la liste des appareils exposés à Assist. Par sécurité, le secours reste arrêté.',
    'sensitive-exposed': 'Coupé : un appareil sensible (serrure, alarme, garage, porte, vanne, chauffe-eau, caméra, sirène) est exposé à Assist.'};
  function renderAssist(a) {
    if (!a) { text('assist-state', 'Information indisponible.'); $('assist-detail').hidden = true; return; }
    text('assist-state', a.active ? 'En marche. Une phrase que Talkaz ne comprend pas est envoyée à l’assistant local de Home Assistant, 1,5 seconde au plus. Jamais une phrase avec un mot sensible.' : (ASSIST_WHY[a.reason] || 'Coupé.'));
    var ul = $('assist-list'); ul.textContent = '';
    (a.sensitive || []).forEach(function (e) {
      var li = document.createElement('li'), box = document.createElement('div'), tag = document.createElement('span'), id = document.createElement('div');
      box.className = 'main'; box.textContent = e.name; id.className = 'when'; id.textContent = e.entity; box.appendChild(id);
      tag.className = 'tag refused'; tag.textContent = e.family; li.appendChild(box); li.appendChild(tag); ul.appendChild(li);
    });
    $('assist-detail').hidden = !(a.sensitive && a.sensitive.length);
  }
  function renderVoice(list) {
    $('voice').hidden = !list.length;
    var ul = $('voice-list'); ul.textContent = '';
    list.forEach(function (v) {
      var li = document.createElement('li'), box = document.createElement('div'), id = document.createElement('div'), tag = document.createElement('span');
      box.className = 'main'; box.textContent = v.name; id.className = 'when'; id.textContent = v.entity + (v.fixed ? ' · réglé dans devices.json' : ''); box.appendChild(id);
      li.appendChild(box);
      tag.className = 'tag' + (v.allowed ? '' : ' refused'); tag.textContent = v.allowed ? 'autorisé à la voix' : 'non autorisé';
      li.appendChild(tag);
      if (!v.fixed) {
        var b = document.createElement('button'); b.type = 'button'; b.className = 'quiet'; b.textContent = v.allowed ? 'Retirer l’autorisation' : 'Autoriser à la voix';
        b.addEventListener('click', function () { clearFail(); b.disabled = true; api('api/voice-allow', {method: 'POST', body: {entity: v.entity, allow: !v.allowed}}).then(function (r) { renderVoice(r.voice); load(); }, function (e) { b.disabled = false; fail(e); }); });
        li.appendChild(b);
      }
      ul.appendChild(li);
    });
  }
  function when(ts) { var d = new Date(ts); return isNaN(d) ? '' : d.toLocaleDateString('fr-FR', {day: '2-digit', month: '2-digit'}) + ' ' + d.toLocaleTimeString('fr-FR', {hour: '2-digit', minute: '2-digit', second: '2-digit'}); }
  function renderHistory(list) {
    var ul = $('history'); ul.textContent = '';
    if (!list.length) { var li0 = document.createElement('li'); li0.textContent = 'Aucun événement pour le moment.'; ul.appendChild(li0); return; }
    list.forEach(function (e) {
      var li = document.createElement('li'), left = document.createElement('div'), t = document.createElement('div'), tag = document.createElement('span');
      left.className = 'main';
      t.textContent = e.action + (e.stage ? ' · ' + e.stage : '') + (e.device ? ' · ' + e.device : '');
      var w = document.createElement('div'); w.className = 'when'; w.textContent = when(e.ts) + (e.reason ? ' · ' + e.reason : '');
      left.appendChild(t); left.appendChild(w);
      tag.className = 'tag' + (e.result === 'refusé' ? ' refused' : ''); tag.textContent = e.result;
      li.appendChild(left); li.appendChild(tag); ul.appendChild(li);
    });
  }
  function loadHistory() { api('api/phrases').then(function (p) { renderPhrases(p.phrases || []); }, function () {}); return api('api/alarm-history').then(function (h) { renderHistory(h.events); }, function () {}); }
  var BY = {talkaz: 'Talkaz', assist: 'Secours Assist', refused: 'Refus', ambiguous: 'Ambiguïté', ai: 'Proposition IA', none: 'Non reconnue'};
  // Every text from the phone goes through textContent: the page never builds HTML from a phrase.
  function renderPhrases(list) {
    var ul = $('phrases'); ul.textContent = '';
    if (!list.length) { var li0 = document.createElement('li'); li0.textContent = 'Aucune phrase pour le moment.'; ul.appendChild(li0); return; }
    list.forEach(function (p) {
      var li = document.createElement('li'), left = document.createElement('div'), t = document.createElement('div'), w = document.createElement('div'), tag = document.createElement('span');
      left.className = 'main'; t.textContent = '« ' + p.text + ' »';
      var dev = p.device ? p.device.name + ' (' + (p.refs ? p.refs.join(', ') : p.device.ref) + ')' + (p.operation ? ' · ' + p.operation + (p.value !== null ? ' ' + p.value : '') : '') : 'aucun appareil';
      w.className = 'when'; w.textContent = when(p.at) + ' · ' + dev + (p.phone ? ' · ' + p.phone : '');
      left.appendChild(t); left.appendChild(w);
      tag.className = 'tag' + (p.by === 'refused' ? ' refused' : ''); tag.textContent = BY[p.by] || p.by;
      li.appendChild(left); li.appendChild(tag); ul.appendChild(li);
    });
  }

  function showCommission(c) {
    qrAdmins = admins;
    $('qr').innerHTML = c.svg; $('qr').hidden = false;
    // Only a link of the Talkaz scheme becomes a button. The same link as the QR code: "Open in Talkaz" on the phone that shows this page.
    linkBox.show(c.link);
    text('expires', 'Valable jusqu’à ' + new Date(c.expiresAt).toLocaleTimeString('fr-FR', {hour: '2-digit', minute: '2-digit'}) + '. Un seul téléphone peut l’utiliser.');
    text('commission-help', 'Sur le téléphone qui affiche cette page, touchez « Ouvrir dans Talkaz ». Si rien ne s’ouvre, touchez « Copier le lien », ouvrez Talkaz et choisissez « Coller l’invitation ». Sur un autre téléphone, scannez le code.'); $('commission-help').hidden = false;
  }
  function commission() { clearFail(); return api('api/commission', {method: 'POST'}).then(showCommission, fail); }

  function load() {
    clearFail();
    loadHistory();
    return api('api/state').then(function (s) { if (renderState(s)) return commission(); }, fail);
  }
  $('new-commission').addEventListener('click', commission);
  load();
  setInterval(function () { api('api/state').then(renderState, function () {}); loadHistory(); }, 15000);
})();
`;
