/** Test page served at "/": sign in, chats with live updates, and an API console for every /v1 and Bot API route. */
export const demoPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Telegram SRS implementation: test page</title>
<style>
  :root { --bg:#f4f6f8; --card:#fff; --ink:#1d2733; --muted:#6b7785; --accent:#2a8bd8; --line:#dde3e9; --mine:#e3f1fc; }
  @media (prefers-color-scheme: dark) { :root { --bg:#14191f; --card:#1c232b; --ink:#e6ebf0; --muted:#93a0ad; --accent:#4aa3ea; --line:#2c3641; --mine:#1f3a52; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui, sans-serif; background:var(--bg); color:var(--ink); }
  header { padding:12px 20px; border-bottom:1px solid var(--line); display:flex; gap:12px; align-items:center; background:var(--card); }
  header h1 { font-size:16px; margin:0; flex:1; }
  main { display:grid; grid-template-columns: 300px 1fr 380px; gap:14px; padding:14px; }
  @media (max-width: 1100px) { main { grid-template-columns: 1fr; } }
  section { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; min-width:0; }
  h2 { font-size:13px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); margin:0 0 10px; }
  input, select, textarea, button { font:inherit; color:inherit; }
  input, select, textarea { width:100%; padding:7px 9px; border:1px solid var(--line); border-radius:7px; background:var(--bg); margin-bottom:8px; }
  textarea { font-family: ui-monospace, monospace; font-size:12px; min-height:90px; }
  button { padding:7px 12px; border:0; border-radius:7px; background:var(--accent); color:#fff; cursor:pointer; }
  button.ghost { background:transparent; color:var(--accent); border:1px solid var(--line); }
  .row { display:flex; gap:8px; } .row > * { flex:1; }
  .hint { color:var(--muted); font-size:12px; margin:-4px 0 8px; }
  .hidden { display:none !important; }
  .dialog { padding:8px; border-radius:7px; cursor:pointer; border-bottom:1px solid var(--line); }
  .dialog:hover, .dialog.active { background:var(--mine); }
  #history { height:380px; overflow:auto; display:flex; flex-direction:column; gap:6px; padding:6px; border:1px solid var(--line); border-radius:8px; margin-bottom:8px; }
  .msg { max-width:75%; padding:6px 10px; border-radius:10px; background:var(--bg); align-self:flex-start; white-space:pre-wrap; word-break:break-word; }
  .msg.mine { background:var(--mine); align-self:flex-end; }
  .msg small { display:block; color:var(--muted); font-size:11px; }
  pre { background:var(--bg); border:1px solid var(--line); border-radius:8px; padding:8px; font-size:12px; overflow:auto; max-height:300px; white-space:pre-wrap; word-break:break-word; margin:0; }
  .err { color:#d64545; }
  #log { max-height:200px; }
</style>
</head>
<body>
<header>
  <h1>Telegram SRS implementation: test page</h1>
  <span id="who" class="hint" style="margin:0"></span>
  <button id="logoutBtn" class="ghost hidden">Log out</button>
</header>
<main>
  <section>
    <div id="loginBox">
      <h2>Sign in</h2>
      <input id="phone" placeholder="Phone, e.g. +15551234567">
      <button id="sendCodeBtn">Send code</button>
      <div id="codeStep" class="hidden" style="margin-top:10px">
        <input id="code" placeholder="5-digit code">
        <div id="codeHint" class="hint"></div>
        <button id="signInBtn">Sign in</button>
      </div>
      <div id="signUpStep" class="hidden" style="margin-top:10px">
        <div class="hint">New number: choose a name.</div>
        <input id="firstName" placeholder="First name">
        <button id="signUpBtn">Create account</button>
      </div>
      <div id="pwStep" class="hidden" style="margin-top:10px">
        <div id="pwHint" class="hint"></div>
        <input id="password" type="password" placeholder="Two-step password">
        <button id="pwBtn">Check password</button>
      </div>
      <p class="hint" style="margin-top:12px">Open this page in a second browser (or a private window) to sign in as another user and chat between them.</p>
    </div>
    <div id="chatsBox" class="hidden">
      <h2>Chats</h2>
      <div class="row"><input id="newPeer" placeholder="User / group / channel id"><button id="openPeerBtn" style="flex:0">Open</button></div>
      <div class="row"><input id="newTitle" placeholder="New group or channel title"></div>
      <div class="row" style="margin-bottom:10px">
        <button id="newGroupBtn" class="ghost">+ Group</button>
        <button id="newSuperBtn" class="ghost">+ Supergroup</button>
        <button id="newChannelBtn" class="ghost">+ Channel</button>
      </div>
      <div id="dialogs"></div>
    </div>
  </section>

  <section>
    <h2 id="chatTitle">Messages</h2>
    <div id="history"><div class="hint">Sign in, then open a chat by id (your contact's user id is shown in their header).</div></div>
    <div class="row">
      <input id="text" placeholder="Message" style="margin:0">
      <button id="sendBtn" style="flex:0">Send</button>
    </div>
    <div id="sendErr" class="err" style="margin-top:6px"></div>
    <h2 style="margin-top:14px">Live updates (WebSocket)</h2>
    <pre id="log"></pre>
  </section>

  <section>
    <h2>API console</h2>
    <select id="example"></select>
    <div class="row">
      <select id="method" style="flex:0 0 90px"><option>GET</option><option selected>POST</option><option>PUT</option><option>DELETE</option></select>
      <input id="path" value="/v1/auth/sessions">
    </div>
    <textarea id="body">{}</textarea>
    <div class="hint">/v1 calls send your session token. For the Bot API, use the path /bot&lt;token&gt;/getMe.</div>
    <button id="callBtn">Send request</button>
    <pre id="out" style="margin-top:10px">Response appears here.</pre>
  </section>
</main>

<script>
var token = localStorage.getItem('tgToken') || '';
var me = Number(localStorage.getItem('tgUser') || 0);
var codeHash = '', loginToken = '', current = 0, ws = null;
function $(id) { return document.getElementById(id); }
function show(id, on) { $(id).classList.toggle('hidden', !on); }

function api(method, path, body) {
  var opts = { method: method, headers: {} };
  if (token && path.indexOf('/v1/') === 0) opts.headers.authorization = 'Bearer ' + token;
  if (body !== undefined && method !== 'GET') { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
  return fetch(path, opts).then(function (r) {
    return r.text().then(function (t) {
      var data; try { data = JSON.parse(t); } catch (e) { data = t; }
      if (!r.ok) { var e2 = new Error((data && (data.error || data.description)) || r.statusText); e2.status = r.status; e2.data = data; throw e2; }
      return data;
    });
  });
}

$('sendCodeBtn').onclick = function () {
  api('POST', '/v1/auth/sendCode', { phone: $('phone').value.trim() }).then(function (r) {
    codeHash = r.codeHash; show('codeStep', true);
    $('codeHint').textContent = r.devCode ? 'Dev mode: your code is ' + r.devCode : 'Code sent by SMS.';
    if (r.devCode) $('code').value = r.devCode;
  }).catch(function (e) { alert(e.message); });
};
$('signInBtn').onclick = function () {
  api('POST', '/v1/auth/signIn', { phone: $('phone').value.trim(), codeHash: codeHash, code: $('code').value.trim() }).then(function (r) {
    if (r.signUpRequired) { show('signUpStep', true); return; }
    if (r.passwordNeeded) { loginToken = r.loginToken; show('pwStep', true); $('pwHint').textContent = 'Password hint: ' + (r.hint || '(none)'); return; }
    signedIn(r);
  }).catch(function (e) { alert(e.message); });
};
$('signUpBtn').onclick = function () {
  api('POST', '/v1/auth/signUp', { phone: $('phone').value.trim(), codeHash: codeHash, firstName: $('firstName').value.trim() || 'User' }).then(signedIn).catch(function (e) { alert(e.message); });
};
$('pwBtn').onclick = function () {
  api('POST', '/v1/auth/checkPassword', { loginToken: loginToken, password: $('password').value }).then(signedIn).catch(function (e) { alert(e.message); });
};
$('logoutBtn').onclick = function () {
  api('POST', '/v1/auth/logout', {}).catch(function () {}).then(function () { localStorage.clear(); location.reload(); });
};

function signedIn(r) {
  token = r.token; me = r.userId;
  localStorage.setItem('tgToken', token); localStorage.setItem('tgUser', String(me));
  start();
}

function start() {
  show('loginBox', false); show('chatsBox', true); show('logoutBtn', true);
  $('who').textContent = 'Signed in as user id ' + me;
  loadDialogs();
  connect();
}

function connect() {
  var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  ws = new WebSocket(proto + location.host + '/ws?token=' + encodeURIComponent(token));
  ws.onmessage = function (ev) {
    var u = JSON.parse(ev.data);
    $('log').textContent = JSON.stringify(u) + '\\n' + $('log').textContent;
    if (u.type === 'newMessage' || u.type === 'editMessage' || u.type === 'deleteMessages') { loadDialogs(); if (current) loadHistory(); }
  };
  ws.onclose = function (ev) { if (ev.code === 4001) { localStorage.clear(); location.reload(); } };
}

function loadDialogs() {
  api('GET', '/v1/dialogs').then(function (rows) {
    var box = $('dialogs'); box.innerHTML = '';
    if (!rows.length) box.innerHTML = '<div class="hint">No chats yet.</div>';
    rows.forEach(function (d) {
      var el = document.createElement('div');
      el.className = 'dialog' + (d.peer_id === current ? ' active' : '');
      el.textContent = 'Chat ' + d.peer_id + (d.unread_count ? '  (' + d.unread_count + ' unread)' : '') + (d.pinned ? '  [pinned]' : '');
      el.onclick = function () { openChat(d.peer_id); };
      box.appendChild(el);
    });
  }).catch(function (e) { if (e.status === 401) { localStorage.clear(); location.reload(); } });
}

function openChat(id) {
  current = Number(id);
  $('chatTitle').textContent = 'Chat ' + current;
  loadHistory();
}

function loadHistory() {
  api('GET', '/v1/peers/' + current + '/messages?limit=100').then(function (msgs) {
    var box = $('history'); box.innerHTML = '';
    msgs.slice().reverse().forEach(function (m) {
      var el = document.createElement('div');
      el.className = 'msg' + (m.from_id === me ? ' mine' : '');
      var small = document.createElement('small');
      small.textContent = 'from ' + m.from_id + ' · #' + m.id + (m.edit_date ? ' · edited' : '');
      el.appendChild(small);
      el.appendChild(document.createTextNode(m.text || (m.action ? '[' + (m.action.type || 'service') + ']' : '[media]')));
      box.appendChild(el);
    });
    box.scrollTop = box.scrollHeight;
    if (msgs.length) api('POST', '/v1/peers/' + current + '/read', { maxId: msgs[0].id }).then(loadDialogs).catch(function () {});
  }).catch(function (e) { $('history').innerHTML = '<div class="err"></div>'; $('history').firstChild.textContent = e.message; });
}

$('openPeerBtn').onclick = function () { var v = Number($('newPeer').value); if (v) openChat(v); };
$('sendBtn').onclick = sendMsg;
$('text').onkeydown = function (e) { if (e.key === 'Enter') sendMsg(); };
function sendMsg() {
  if (!current) { $('sendErr').textContent = 'Open a chat first.'; return; }
  var text = $('text').value;
  api('POST', '/v1/peers/' + current + '/messages', { text: text, randomId: Date.now() }).then(function (m) {
    $('text').value = ''; $('sendErr').textContent = '';
    if (m.peer_id && m.peer_id !== current) current = m.peer_id;
    loadHistory(); loadDialogs();
  }).catch(function (e) { $('sendErr').textContent = e.message; });
}
function create(path, body) {
  api('POST', path, body).then(function (r) { var c = r.chat || r; openChat(c.id); loadDialogs(); }).catch(function (e) { alert(e.message); });
}
$('newGroupBtn').onclick = function () { create('/v1/groups', { title: $('newTitle').value || 'Group', userIds: [] }); };
$('newSuperBtn').onclick = function () { create('/v1/channels', { title: $('newTitle').value || 'Supergroup', megagroup: true }); };
$('newChannelBtn').onclick = function () { create('/v1/channels', { title: $('newTitle').value || 'Channel' }); };

var examples = [
  ['My sessions', 'GET', '/v1/auth/sessions', null],
  ['Set two-step password', 'POST', '/v1/auth/password', { password: 'secret', hint: 'hint' }],
  ['Update profile', 'POST', '/v1/profile', { firstName: 'Ann', bio: 'Hello' }],
  ['Set username', 'POST', '/v1/profile/username', { username: 'ann_test' }],
  ['Add contact (user 1)', 'POST', '/v1/contacts/1', {}],
  ['Privacy: last seen contacts only', 'POST', '/v1/privacy/last_seen', { base: 'contacts' }],
  ['Group info (peer 1)', 'GET', '/v1/peers/1', null],
  ['Invite link (peer 1)', 'POST', '/v1/peers/1/invites', {}],
  ['Join by link', 'POST', '/v1/join', { link: 'https://t.me/+...' }],
  ['Slow mode 10 s (peer 1)', 'POST', '/v1/peers/1/slowmode', { seconds: 10 }],
  ['Schedule a message (peer 1)', 'POST', '/v1/peers/1/messages', { text: 'later', scheduleDate: '2030-01-01T10:00:00Z' }],
  ['Auto-delete 1 day (peer 1)', 'POST', '/v1/peers/1/ttl', { seconds: 86400 }],
  ['Upload media (base64)', 'POST', '/v1/media', { base64: 'aGVsbG8=', kind: 'photo', mime: 'image/jpeg' }],
  ['Create poll', 'POST', '/v1/polls', { question: 'Lunch?', options: ['Yes', 'No'] }],
  ['Save folder', 'POST', '/v1/filters', { id: 2, title: 'Work', flags: 4 }],
  ['Chat folders', 'GET', '/v1/filters', null],
  ['Post story (media 1)', 'POST', '/v1/stories', { mediaId: 1 }],
  ['Stories feed', 'GET', '/v1/stories', null],
  ['Create bot', 'POST', '/v1/bots', { name: 'Echo', username: 'echo_demo_bot' }],
  ['Buy Premium (dev receipt)', 'POST', '/v1/premium', { store: 'apple', receipt: 'premium:1:demo' + Date.now() }],
  ['Buy 100 Stars (dev receipt)', 'POST', '/v1/stars', { store: 'apple', receipt: 'stars:100:demo' + Date.now() }],
  ['Stars balance', 'GET', '/v1/stars', null],
  ['Business greeting (Premium)', 'POST', '/v1/business/greeting', { greeting: { text: 'Welcome!' } }],
  ['Start a call (user 1)', 'POST', '/v1/calls', { userId: 1, gAHash: 'hash' }],
  ['Bot API getMe', 'GET', '/bot<token>/getMe', null],
  ['Bot API getUpdates', 'GET', '/bot<token>/getUpdates', null],
  ['Health', 'GET', '/health', null]
];
examples.forEach(function (ex, i) { var o = document.createElement('option'); o.value = i; o.textContent = ex[0]; $('example').appendChild(o); });
$('example').onchange = function () {
  var ex = examples[$('example').value];
  $('method').value = ex[1]; $('path').value = ex[2]; $('body').value = ex[3] ? JSON.stringify(ex[3], null, 2) : '';
};
$('example').onchange();
$('callBtn').onclick = function () {
  var body; try { body = $('body').value.trim() ? JSON.parse($('body').value) : undefined; } catch (e) { $('out').textContent = 'Body is not valid JSON'; return; }
  api($('method').value, $('path').value.trim(), body)
    .then(function (r) { $('out').className = ''; $('out').textContent = JSON.stringify(r, null, 2); })
    .catch(function (e) { $('out').className = 'err'; $('out').textContent = e.status + ' ' + JSON.stringify(e.data, null, 2); });
};

if (token) start();
</script>
</body>
</html>`;
