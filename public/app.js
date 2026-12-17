const $ = s => document.querySelector(s);
const h = (tag, attrs = {}, children = []) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'html') e.innerHTML = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) e.setAttribute(k, v);
  }
  for (const c of [].concat(children)) if (c) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = ms => ms ? new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
const relTime = ms => {
  if (!ms) return 'never';
  const d = Math.floor((Date.now() - ms) / 86400e3);
  if (d <= 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 30) return `${d}d ago`;
  if (d < 365) return `${Math.floor(d / 30)}mo ago`;
  return `${Math.floor(d / 365)}y ago`;
};
const initials = n => String(n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(x => x[0].toUpperCase()).join('');
const scorePill = s => s >= 65 ? 'score-hot' : s >= 40 ? 'score-warm' : 'score-cold';
const avatar = (name, size) => h('div', { class: 'avatar', style: size ? `width:${size}px;height:${size}px;font-size:${Math.round(size / 2.6)}px;flex-basis:${size}px` : '' }, initials(name));

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  if (r.status === 401) { location.hash = ''; location.reload(); throw new Error('signed out'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}

let STATE = { user: null, oauthConfigured: false, aiReady: false, syncing: false };
let ROUTE = { name: 'home' };
let lastContact = null;
let googleUrl = null;
async function prepareGoogleLink() {
  if (!STATE.oauthConfigured) return;
  try { const r = await api('/api/auth/url'); googleUrl = r.url; const b = document.querySelector('.btn-google'); if (b) b.href = googleUrl; }
  catch (e) { googleUrl = null; }
}
async function startGoogleSignIn(e) {
  e.preventDefault();
  if (!googleUrl) await prepareGoogleLink();
  if (!googleUrl) { alert('Could not start Google sign-in. Please reload and try again.'); return; }
  try { window.top.location.href = googleUrl; return; } catch (err) {}
  window.location.href = googleUrl;
}


function parseRoute() {
  const hsh = location.hash.replace(/^#\/?/, '');
  const parts = hsh.split('/').filter(Boolean);
  if (!parts.length) return { name: 'home' };
  if (parts[0] === 'contacts' && parts[1]) return { name: 'contact', email: decodeURIComponent(parts[1]) };
  if (parts[0] === 'thread' && parts[1]) return { name: 'email', thread: decodeURIComponent(parts[1]) };
  if (parts[0] === 'email') return { name: 'email' };
  if (parts[0] === 'people' || parts[0] === 'contacts' || parts[0] === 'conversations') return { name: 'people' };
  if (parts[0] === 'suggestions') return { name: 'home' };
  return { name: parts[0] };
}

function render() {
  const app = $('#app');
  ROUTE = parseRoute();
  if (!STATE.user) { app.innerHTML = ''; app.append(hero()); prepareGoogleLink(); return; }
  const nav = ['home', 'people', 'email', 'settings'];
  const labels = { home: ['Home', '🏠'], people: ['People', '👥'], email: ['Email', '✉️'], settings: ['Settings', '⚙️'] };
  const active = ROUTE.name === 'contact' ? 'people' : nav.includes(ROUTE.name) ? ROUTE.name : 'home';
  const shell = h('div', { class: 'shell' }, [
    h('aside', { class: 'sidebar' }, [
      h('div', { class: 'brand', onclick: () => { location.hash = ''; } }, [h('div', { class: 'logo' }, '🧭'), 'Decorum']),
      ...nav.map(n => h('button', { class: 'nav-btn' + (active === n ? ' active' : ''), onclick: () => { location.hash = n === 'home' ? '' : n; } }, [h('span', { class: 'ic' }, labels[n][1]), labels[n][0]])),
      h('div', { class: 'sidebar-foot' }, [
        h('div', { class: 'who' }, esc(STATE.user.name || STATE.user.email)),
        h('div', { class: 'sync-line' }, 'Email is up to date. Last synced ' + relTime(STATE.user.last_sync) + (STATE.syncing ? ' · syncing…' : '')),
      ]),
    ]),
    h('main', { class: 'main' }, [
      h('div', { class: 'search-row' }, [
        h('input', { class: 'search global-search', placeholder: 'Search people, companies or what you talked about', oninput: e => { STATE.search = e.target.value.trim(); if (ROUTE.name === 'people' && window.__peopleLoad) window.__peopleLoad(); else location.hash = 'people'; } }),
      ]),
      h('div', { class: 'view' }, views[ROUTE.name] ? views[ROUTE.name]() : views.home()),
    ]),
  ]);
  app.innerHTML = '';
  app.append(shell);
  const gs = app.querySelector('.global-search');
  if (gs) gs.value = STATE.search || '';
  afterRender();
}

function hero() {
  const err = new URLSearchParams(location.search).get('login_error');
  const msgs = { state_mismatch: 'Sign-in did not verify correctly. Please try again.', token_exchange: 'Google could not complete the sign-in. Please try again.', missing_code: 'Google did not return a sign-in code. Please try again.', access_denied: 'You cancelled the sign-in.' };
  return h('div', { class: 'hero' }, [
    h('div', { class: 'hero-card' }, [
      h('div', { class: 'hero-logo' }, '🧭'),
      h('h1', {}, 'Decorum'),
      h('p', {}, 'Your professional network, remembered for you. Sign in with Google and Decorum reads your inbox, builds a contact map of who you know, understands each relationship, and tells you who to reach out to — no manual database to maintain.'),
      err ? h('div', { class: 'login-error' }, esc(msgs[err] || err)) : null,
      !STATE.oauthConfigured
        ? h('div', { class: 'empty' }, 'Google login is not configured yet. The app owner needs to add the OAuth client.')
        : h('a', { class: 'btn-google', href: '#', target: '_top', onclick: startGoogleSignIn }, [h('span', { html: '<svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>' }), 'Continue with Google']),
      h('div', { class: 'hero-note' }, 'Read-only access to your Gmail. Analysis and suggestions are generated with AI, on-device in this app.'),
    ]),
  ]);
}


// ----- AI brief parsing: plain text, JSON, or JSON inside code fences -----
function parseBrief(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const stripFences = t => t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const fromObj = j => {
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    for (const k of ['insights', 'insight', 'text', 'summary', 'brief', 'content']) {
      const v = j[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (Array.isArray(v) && v.length) {
        const joined = v.filter(x => typeof x === 'string').join('\n').trim();
        if (joined) return joined;
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const inner = Object.values(v).find(x => typeof x === 'string' && x.trim().length > 10);
        if (inner) return inner.trim();
      }
    }
    const first = Object.values(j).find(v => typeof v === 'string' && v.trim().length > 10);
    return first ? first.trim() : null;
  };
  const t = stripFences(raw);
  try {
    const j = JSON.parse(t);
    if (typeof j === 'string' && j.trim()) return j.trim();
    return fromObj(j);
  } catch (e) {}
  const m = t.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (m) { try { const j = JSON.parse(m[0]); if (typeof j === 'string' && j.trim()) return j.trim(); const v = fromObj(j); if (v) return v; } catch (e2) {} }
  if (/^\s*[{\[]/.test(t)) return null; // JSON that could not be read -> never show raw code
  return t; // plain prose
}

// ----- the brief may only name people who are on the needs-attention list -----
const BRIEF_STOP = new Set(['the','this','that','these','those','your','you','our','they','she','he','her','him','them','their','and','but','or','for','with','from','have','has','had','who','what','when','where','why','will','would','can','could','should','may','might','just','not','now','one','two','time','week','month','last','next','been','are','was','were','did','does','doing','get','got','make','keep','reach','follow','send','reply','overdue','attention','network','relationship','connection','reminder','soon','today','yesterday','email','inbox','message','update','check','hello','hi','thanks','thank','please','dear','hope','best','regards','sincerely','here','also','very','really','much','more','less','many','some','few','such','each','any','all','both','either','neither','every','most','other','another','own','same','new','old','good','great','nice','warm','gentle','clear','positive','important','urgent','quick','small','big','high','low','real','true','false','yes','no','ok','okay','sure','maybe','perhaps','probably','always','never','often','sometimes','still','already','yet','even','though','however','therefore','meanwhile','finally','firstly','secondly','lastly','etc','e.g','i.e','vs','via','per','as','at','by','in','of','on','to','up','down','off','over','under','between','through','during','before','after','above','below','behind','ahead','around','about','across','along','among','against','within','without','outside','inside','toward','towards','upon','everyone','everything','anything','nothing','someone','something','sometime','somewhere','anywhere','enough','together','whether','although','because','since','unless','until','while','if','then','than','that','there','here','its','it','is','am','i','we','us','me','my','mine','ours','yours','theirs','hers','his','itself','myself','ourselves','yourself','themselves']);
const COMMON_NOUNS = new Set(['monday','tuesday','wednesday','thursday','friday','saturday','sunday','january','february','march','april','june','july','august','september','october','november','december','google','gmail','slack','linkedin','zoom','stripe','drive','docs','meet','outlook','apple','amazon','notion','asana','trello','salesforce','hubspot','microsoft','team','network','dashboard','inbox','brief','review','sync','task','tasks','deck','project','projects','update','updates','meeting','meetings','call','calls','week','month','year','today','tomorrow','yesterday','q1','q2','q3','q4','crm','ceo','cto','vp','hr','eng','design','marketing','sales','product','engineering','finance','legal','operations','support','client','clients','vendor','vendors','partner','partners','colleague','colleagues','friend','friends','mentor','investor','recruiter']);
function namesInText(text) {
  const names = [];
  const words = String(text || '').split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const clean = w => w.replace(/[^A-Za-z-]/g, '');
    const w = clean(words[i]);
    if (!w || w.length < 2) continue;
    if (!/^[A-Z]/.test(w) || BRIEF_STOP.has(w.toLowerCase()) || COMMON_NOUNS.has(w.toLowerCase())) continue;
    let candidate = w;
    const nextW = words[i + 1] ? clean(words[i + 1]) : '';
    if (nextW && nextW.length > 1 && /^[A-Z]/.test(nextW) && !BRIEF_STOP.has(nextW.toLowerCase())) {
      candidate = w + ' ' + nextW;
      i++;
    }
    names.push(candidate);
  }
  return names;
}
function briefPasses(briefText, list, contacts, ownName) {
  const names = namesInText(briefText);
  if (!names.length) return true;
  const listed = new Set();
  for (const c of [...(list || []), ...(contacts || [])]) {
    if (c.name) listed.add(String(c.name).toLowerCase());
    if (c.company) listed.add(String(c.company).toLowerCase());
    if (c.email) listed.add(String(c.email).toLowerCase());
  }
  const own = String(ownName || '').toLowerCase();
  for (const n of names) {
    const lw = n.toLowerCase();
    const first = lw.split(' ')[0];
    if (own && (own === lw || own.split(' ')[0] === first)) continue;
    let onList = false;
    for (const L of listed) { if (L === lw || L.split(' ')[0] === first) { onList = true; break; } }
    if (onList) continue;
    return false; // the brief names someone who is not on the list -> never show it
  }
  return true;
}

const views = {
  home() {
    const c = h('div', {});
    c.append(h('h2', { style: 'margin:0 0 2px' }, `Hi ${(STATE.user.name || '').split(' ')[0] || 'there'}`));
    c.append(h('div', { class: 'home-date' }, new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })));
    const live = h('div', { class: 'live-line' }, 'Loading…');
    c.append(live);
    const brief = h('div', { class: 'ai-brief' }, [h('span', { class: 'ai-tag' }, '✦ AI network brief'), h('div', {}, 'Analyzing your network…')]);
    c.append(brief);
    const cols = h('div', { class: 'home-cols' });
    c.append(cols);
    const nextCard = h('div', { class: 'card', id: 'whatsnext' }, [h('div', { class: 'card-head-spread' }, [h('h2', { style: 'margin:0' }, ['What to do next', h('span', { class: 'count-pill' }, '0')]), h('a', { class: 'small', href: '#people' }, 'See all →')]), h('div', { class: 'empty' }, 'Loading…')]);
    const keyCard = h('div', { class: 'card' }, [h('div', { class: 'card-head-spread' }, [h('h2', { style: 'margin:0' }, 'Key relationships'), h('a', { class: 'small', href: '#people' }, 'See everyone →')]), h('div', { class: 'empty' }, 'Loading…')]);
    cols.append(nextCard, keyCard);
    const reload = () => Promise.all([api('/api/dashboard'), api('/api/contacts').catch(() => [])])
      .then(([d, contacts]) => apply(d, contacts))
      .catch(e => {
        brief.replaceChildren(h('span', { class: 'ai-tag' }, '✦ AI network brief'), h('div', {}, 'Could not load the dashboard: ' + esc(e.message)));
        live.textContent = 'Could not load the dashboard.';
        nextCard.querySelectorAll('.step').forEach(o => o.remove());
        const nxt = nextCard.querySelector('.empty') || nextCard.appendChild(h('div', { class: 'empty' }, ''));
        nxt.replaceChildren('Could not load. ', h('button', { class: 'btn btn-ghost btn-small', onclick: reload }, 'Retry'));
        keyCard.querySelectorAll('.key-group, .empty').forEach(o => o.remove());
        keyCard.append(h('div', { class: 'empty' }, ['Could not load. ', h('button', { class: 'btn btn-ghost btn-small', onclick: reload }, 'Retry')]));
      });
    const draftForAnswer = (draft, ans) => {
      const body = (draft || '').replace(/^Let's talk this through before we decide\.\s*/i, '');
      if (ans === 'Yes') return "Yes \u2014 I'd like to go ahead.\n\n" + body;
      if (ans === 'No') return "No \u2014 I'd rather not for now.\n\n" + body;
      return "Let's talk this through before we decide.\n\n" + body;
    };
    const stepRow = s => {
      const row = h('div', { class: 'step' + (s.key ? ' key' : '') });
      const toggle = () => {
        const wasOpen = row.classList.contains('open');
        nextCard.querySelectorAll('.step.open').forEach(o => o.classList.remove('open'));
        if (!wasOpen) { row.classList.add('open'); renderBody(); }
        head.setAttribute('aria-expanded', row.classList.contains('open') ? 'true' : 'false');
      };
      const head = h('div', { class: 'step-head', tabindex: '0', role: 'button', 'aria-expanded': 'false', onclick: toggle, onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } } }, [
        h('div', { class: 'step-main' }, [
          h('div', { class: 'step-title' }, [esc(s.title), s.key ? h('span', { class: 'star' }, ' ★') : null]),
          h('div', { class: 'step-sub' }, [esc(s.name), s.company ? ' · ' + esc(s.company) : '', s.category ? ' · ' + esc(s.category) : ''].join('')),
        ]),
        h('span', { class: 'chev' }, '▾'),
      ]);
      const body = h('div', { class: 'step-body' });
      row.append(head, body);
      function renderBody() {
        body.innerHTML = '';
        body.append(h('div', { class: 'step-why' }, [
          esc(s.why + ' '),
          h('a', { href: '#contacts/' + encodeURIComponent(s.email || ''), onclick: e => { e.stopPropagation(); } }, 'See full analysis →'),
        ]));
        let ans = 'Talk first';
        let ta;
        if (s.decision) {
          const seg = h('div', { class: 'decision' }, [
            h('div', { class: 'decision-lbl' }, 'Your answer'),
            h('div', { class: 'decision-opts' }, ['Talk first', 'Yes', 'No'].map(o => h('button', { class: 'opt' + (o === 'Talk first' ? ' active' : ''), onclick: () => { ans = o; seg.querySelectorAll('.opt').forEach(b => b.classList.toggle('active', b.textContent === o)); ta.value = draftForAnswer(s.draft, ans); } }, o))),
            h('div', { class: 'decision-note' }, 'This is only a draft — you choose what to send.'),
          ]);
          body.append(seg);
        }
        ta = h('textarea', { class: 'draft', rows: 5 });
        ta.value = draftForAnswer(s.draft, ans);
        body.append(ta);
        const note = h('div', { class: 'draft-note' });
        body.append(h('div', { class: 'step-actions' }, [
          h('button', { class: 'btn btn-primary btn-small', onclick: async e => {
            const btn = e.target;
            btn.disabled = true; btn.textContent = 'Sending…';
            const subj = String(s.title || '').replace(/^(Reply to|Follow up on your promise to|Reconnect with)\s+/i, '');
            try {
              await api('/api/email/send', { method: 'POST', body: JSON.stringify({ to: s.email || '', subject: 'Re: ' + subj, body: ta.value, threadId: s.thread_id || null }) });
              note.innerHTML = '';
              note.append(h('div', { class: 'draft-kept sent' }, '✓ Sent \u2014 it is now in your Gmail Sent folder.'));
              if (s.id) { try { await api('/api/suggestions/' + s.id, { method: 'POST', body: JSON.stringify({ action: 'done' }) }); } catch (e2) {} }
              setTimeout(reload, 900);
            } catch (err) {
              btn.disabled = false; btn.textContent = 'Send';
              note.innerHTML = '';
              if (err.message === 'need_scope') note.append(h('div', { class: 'draft-kept warn' }, [h('div', {}, 'Decorum needs permission to send email. Grant it once with Google — it adds only send access.'), h('div', { class: 'row', style: 'gap:8px;margin-top:8px;justify-content:flex-start' }, [h('a', { class: 'btn btn-ghost btn-small', href: '/api/auth/google' }, 'Allow send access')])]));
              else note.append(h('div', { class: 'draft-kept warn' }, 'Could not send: ' + esc(err.message)));
            }
          } }, 'Send'),
          h('button', { class: 'btn btn-ghost btn-small', onclick: async e => { try { await navigator.clipboard.writeText(ta.value); e.target.textContent = 'Copied ✓'; } catch (err) { e.target.textContent = 'Copy failed'; } } }, 'Copy draft'),
          h('button', { class: 'btn btn-ghost btn-small', onclick: async () => { await api('/api/suggestions/' + s.id, { method: 'POST', body: JSON.stringify({ action: 'snooze' }) }); reload(); } }, 'Snooze a week'),
          h('button', { class: 'btn btn-ghost btn-small', onclick: async () => { await api('/api/suggestions/' + s.id, { method: 'POST', body: JSON.stringify({ action: 'not-needed' }) }); reload(); } }, 'Not needed'),
        ]));
        body.append(note);
      }
      return row;
    };
    const apply = (d, contacts) => {
      const readable = parseBrief(d.brief);
      brief.replaceChildren(h('span', { class: 'ai-tag' }, '✦ AI network brief'));
      if (!d.aiReady) brief.append(h('div', {}, 'AI analysis is not configured yet.'));
      else if (readable && briefPasses(readable, d.stale, contacts, STATE.user && STATE.user.name)) brief.append(h('div', {}, readable));
      else brief.append(h('div', { class: 'brief-fallback' }, [h('span', {}, 'Your brief isn\'t ready yet'), h('button', { class: 'btn btn-ghost btn-small', onclick: refreshBrief }, 'Try again'), d.briefError ? h('span', { class: 'muted', style: 'font-size:12px' }, esc(d.briefError)) : null, (!d.briefError && d.brief) ? h('span', { class: 'muted', style: 'font-size:12px;display:block;margin-top:6px' }, 'The brief is ready but mentions someone outside your attention list, so it stays hidden for now.') : null]));
      if (d.stats.contacts === 0) live.textContent = d.syncing ? 'Syncing your inbox — your network will appear in a moment…' : (STATE && STATE.user ? 'No contacts yet — Decorum is watching your Gmail and will fill this in as mail arrives.' : 'No contacts yet — sign in with Google to sync your network.');
      else live.textContent = d.stats.stale > 0
        ? `${d.stats.stale} key relationship${d.stats.stale === 1 ? ' needs' : 's need'} you`
        : 'Your key relationships are in good shape';
      nextCard.querySelector('.count-pill').textContent = d.stats.stale;
      nextCard.querySelectorAll('.step, .empty').forEach(o => o.remove());
      if (!d.steps.length) nextCard.append(h('div', { class: 'empty' }, 'Nothing needs you right now.'));
      else for (const s of d.steps) nextCard.append(stepRow(s));
      keyCard.innerHTML = '<div class="card-head-spread"><h2 style="margin:0">Key relationships</h2><a class="small" href="#people">See everyone →</a></div>';
      if (!d.keyRelationships.length) keyCard.append(h('div', { class: 'empty' }, 'No key relationships yet \u2014 open a contact and mark \u2605 Key.'));
      if (d.syncing && !apply._pollTimer) apply._pollTimer = setTimeout(() => { apply._pollTimer = null; reload(); }, 20000);
      for (const g of d.keyRelationships) {
        keyCard.append(h('div', { class: 'key-group' }, [
          h('div', { class: 'key-cat' }, esc(g.category)),
          ...g.people.map(p => h('div', { class: 'key-person', tabindex: '0', role: 'button', onclick: () => { location.hash = 'contacts/' + encodeURIComponent(p.email); }, onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); location.hash = 'contacts/' + encodeURIComponent(p.email); } } }, [
            avatar(p.name),
            h('div', { class: 'key-main' }, [h('div', { class: 'key-name' }, esc(p.name)), h('div', { class: 'key-sub' }, esc([p.role, p.company].filter(Boolean).join(' · ')) || '\u2014')]),
            h('span', { class: 'key-status ' + (p.status === 'Needs you' ? 'need' : p.status === 'Steady' ? 'warm' : 'cold') }, esc(p.status)),
          ])),
        ]));
      }
    };
    const refreshBrief = async () => {
      brief.replaceChildren(h('span', { class: 'ai-tag' }, '✦ AI network brief'), h('div', {}, 'Analyzing your network…'));
      try {
        const [d, contacts] = await Promise.all([api('/api/dashboard?brief=refresh'), api('/api/contacts').catch(() => [])]);
        apply(d, contacts);
      } catch (e) { brief.replaceChildren(h('span', { class: 'ai-tag' }, '✦ AI network brief'), h('div', {}, 'Could not load the dashboard: ' + esc(e.message))); }
    };
    reload();
    return c;
  },
  people() {
    const c = h('div', {});
    c.append(h('h2', { style: 'margin:0 0 4px' }, 'People'),
      h('div', { class: 'muted small', style: 'margin-bottom:16px' }, 'Categories and importance come from your email. Open a person to change them.'));
    const cats = ['All', 'Client', 'Investor', 'Partner', 'Advisor', 'Vendor', 'Peer'];
    let activeCat = 'All';
    const keyOnly = { v: false };
    const pillRow = h('div', { class: 'pill-tabs', style: 'margin:12px 0 4px' }, cats.map(cat => h('button', { class: 'pill' + (cat === 'All' ? ' active' : ''), onclick: e => { activeCat = cat; pillRow.querySelectorAll('.pill').forEach(p => p.classList.toggle('active', p.textContent === cat)); load(); } }, cat)));
    c.append(pillRow);
    const keyBox = h('label', { class: 'key-check' }, [
      h('input', { type: 'checkbox', onchange: () => { keyOnly.v = keyBox.querySelector('input').checked; load(); } }),
      h('span', {}, 'Key only'),
    ]);
    c.append(h('div', { class: 'spread', style: 'margin:8px 0 14px' }, [keyBox]));
    const count = h('div', { class: 'muted small', style: 'margin:0 0 10px' }, '');
    c.append(count);
    const list = h('div', { class: 'card', style: 'padding:0 10px 6px' }, [h('div', { class: 'empty' }, [h('span', { class: 'spinner' }), 'Loading people…'])]);
    c.append(list);
    async function load() {
      const q = STATE.search || '';
      list.innerHTML = '<div class="empty"><span class="spinner"></span>Loading people…</div>';
      try {
        let rows = await api('/api/contacts' + (q ? '?q=' + encodeURIComponent(q) : ''));
        if (activeCat !== 'All') rows = rows.filter(r => r.category === activeCat);
        if (keyOnly.v) rows = rows.filter(r => r.importance === 'Key');
        count.textContent = rows.length === 1 ? '1 person' : rows.length + ' people';
        list.innerHTML = '';
        if (!rows.length) { list.append(h('div', { class: 'empty' }, 'No one matches these filters.')); return; }
        list.append(h('div', { class: 'people-head' }, ['Person', 'Category', 'Importance', 'Status', 'Last contact', 'Suggested next step'].map(x => h('div', {}, x))));
        for (const r of rows) list.append(peopleRowFull(r));
      } catch (e) { list.innerHTML = ''; list.append(h('div', { class: 'empty' }, 'Error: ' + esc(e.message))); }
    }
    window.__peopleLoad = load;
    load();
    return c;
  },
  contact() {
    const email = ROUTE.email;
    const c = h('div', {});
    const backFrom = (window.__prevHash || '').replace(/^#\/?/, '').split('/')[0];
    const backLabel = ({ people: 'People', email: 'Email', settings: 'Settings', contacts: 'Contacts', thread: 'Back', conversations: 'Back' }[backFrom] || 'Home');
    c.append(h('button', { class: 'back', onclick: () => { location.hash = 'people'; } }, '← ' + backLabel));
    const body = h('div', {}, [h('div', { class: 'empty' }, [h('span', { class: 'spinner' }), 'Building profile…'])]);
    c.append(body);
    const reload = () => {
      body.innerHTML = '<div class="empty"><span class="spinner"></span>Building profile…</div>';
      api('/api/contacts/detail?email=' + encodeURIComponent(email)).then(d => {
        const ct = d.contact;
        lastContact = email;
        body.innerHTML = '';
        const head = h('div', { class: 'contact-head' }, [
          avatar(ct.name, 58),
          h('div', { style: 'flex:1;min-width:0' }, [
            h('h1', {}, esc(ct.name || ct.email)),
            h('div', { class: 'sub' }, [esc(ct.email), (ct.company ? ' · ' + esc(ct.company) : '') + (ct.role ? ' · ' + esc(ct.role) : '')].join('')),
            h('div', { class: 'chips' }, [['Category', ct.category], ['Importance', ct.importance], ['Status', ct.status]].map(([k, v]) => h('span', { class: 'chip' }, [h('b', {}, k + ': '), esc(v || '—')]))),
          ]),
        ]);
        body.append(head);
        const main = h('div', { class: 'ct-main' });
        const side = h('div', { class: 'ct-side' });
        body.append(h('div', { class: 'ct-cols' }, [main, side]));
        // ---- main: suggested next step ----
        if (ct.step && ct.step.id) {
          const step = ct.step;
          let ans = 'Talk first';
          let ta;
          const draftForAnswer = (draft, a) => {
            const b = (draft || '').replace(/^Let's talk this through before we decide\.\s*/i, '');
            if (a === 'Yes') return "Yes \u2014 I'd like to go ahead.\n\n" + b;
            if (a === 'No') return "No \u2014 I'd rather not for now.\n\n" + b;
            return "Let's talk this through before we decide.\n\n" + b;
          };
          const note = h('div', { class: 'draft-note' });
          const stepCard = h('div', { class: 'card' }, [
            h('h2', {}, 'Suggested next step'),
            h('div', { class: 'step-sentence' }, esc(step.sentence)),
            h('div', { class: 'step-actions', style: 'margin-top:10px' }, [
              h('button', { class: 'btn btn-primary btn-small', onclick: () => {
                stepCard.querySelector('.draft-wrap').style.display = 'block';
                stepCard.querySelector('.step-actions').style.display = 'none';
                if (ct.decision) stepCard.querySelector('.decision').style.display = 'block';
              } }, 'Write the reply'),
              h('button', { class: 'btn btn-ghost btn-small', onclick: async () => { await api('/api/suggestions/' + step.id, { method: 'POST', body: JSON.stringify({ action: 'snooze' }) }); reload(); } }, 'Snooze a week'),
              h('button', { class: 'btn btn-ghost btn-small', onclick: async () => { await api('/api/suggestions/' + step.id, { method: 'POST', body: JSON.stringify({ action: 'not-needed' }) }); reload(); } }, 'Not needed'),
            ]),
            h('div', { class: 'draft-wrap', style: 'display:none' }, [
              ct.decision ? h('div', { class: 'decision' }, [
                h('div', { class: 'decision-lbl' }, 'Your answer'),
                h('div', { class: 'decision-opts' }, ['Talk first', 'Yes', 'No'].map(o => h('button', { class: 'opt' + (o === 'Talk first' ? ' active' : ''), onclick: e => { ans = o; e.target.parentElement.querySelectorAll('.opt').forEach(b => b.classList.toggle('active', b.textContent === o)); ta.value = draftForAnswer(ct.draft, ans); } }, o))),
                h('div', { class: 'decision-note' }, 'This is only a draft — you choose what to send.'),
              ]) : null,
              ta = h('textarea', { class: 'draft', rows: 5 }),
              h('div', { class: 'step-actions', style: 'margin-top:10px' }, [
                h('button', { class: 'btn btn-primary btn-small', onclick: async e => {
                  const btn = e.target;
                  btn.disabled = true; btn.textContent = 'Sending…';
                  const rawSubj = String(ct.latest_subject || '').replace(/^(Re|Fwd|FW|RE|FWD):\s*/i, '').trim();
                  const subj = rawSubj ? 'Re: ' + rawSubj : 'Re: ' + String(ct.name || 'there');
                  try {
                    await api('/api/email/send', { method: 'POST', body: JSON.stringify({ to: ct.email || '', subject: subj, body: ta.value, threadId: ct.latest_thread || null }) });
                    note.innerHTML = '';
                    note.append(h('div', { class: 'draft-kept sent' }, '✓ Sent \u2014 it is now in your Gmail Sent folder.'));
                    if (step.id) { try { await api('/api/suggestions/' + step.id, { method: 'POST', body: JSON.stringify({ action: 'done' }) }); } catch (e2) {} }
                    setTimeout(reload, 900);
                  } catch (err) {
                    btn.disabled = false; btn.textContent = 'Send';
                    note.innerHTML = '';
                    if (err.message === 'need_scope') note.append(h('div', { class: 'draft-kept warn' }, [h('div', {}, 'Decorum needs permission to send email. Grant it once with Google — it adds only send access.'), h('div', { class: 'row', style: 'gap:8px;margin-top:8px;justify-content:flex-start' }, [h('a', { class: 'btn btn-ghost btn-small', href: '/api/auth/google' }, 'Allow send access')])]));
                    else note.append(h('div', { class: 'draft-kept warn' }, 'Could not send: ' + esc(err.message)));
                  }
                } }, 'Send'),
                h('button', { class: 'btn btn-ghost btn-small', onclick: async () => { await api('/api/suggestions/' + step.id, { method: 'POST', body: JSON.stringify({ action: 'snooze' }) }); reload(); } }, 'Snooze a week'),
                h('button', { class: 'btn btn-ghost btn-small', onclick: async () => { await api('/api/suggestions/' + step.id, { method: 'POST', body: JSON.stringify({ action: 'not-needed' }) }); reload(); } }, 'Not needed'),
              ]),
              note,
            ]),
          ]);
          if (ta) ta.value = draftForAnswer(ct.draft, ans);
          main.append(stepCard);
        }
        // ---- main: relationship analysis ----
        const anaCard = h('div', { class: 'card' }, [h('h2', {}, 'Relationship analysis')]);
        main.append(anaCard);
        anaCard.append(h('div', { class: 'ana-base' }, `Based on ${ct.email_count} emails`));
        const score = Math.max(0, Math.min(100, ct.score || 0));
        const scoreTier = score >= 65 ? 'good' : score >= 40 ? 'warm' : 'cool';
        const scoreWord = score >= 65 ? 'Strong' : score >= 40 ? 'Warm' : 'Cool';
        const lastTxt = ct.last_contact_days == null ? 'never contacted' : (ct.last_contact_days === 0 ? 'contacted today' : 'last contact ' + ct.last_contact_days + (ct.last_contact_days === 1 ? ' day' : ' days') + ' ago');
        anaCard.append(h('div', { class: 'meter' }, [
          h('div', { class: 'meter-head' }, [h('span', { class: 'meter-title' }, 'Relationship meter'), h('span', { class: 'meter-score' }, score + '/100')]),
          h('div', { class: 'meter-track' }, [h('div', { class: 'meter-fill ' + scoreTier, style: 'width:' + score + '%' }, '')]),
          h('div', { class: 'meter-lbl' }, scoreWord + ' · ' + lastTxt),
        ]));
        if (ct.email_count < 3) {
          anaCard.append(h('div', { class: 'muted small' }, 'There is too little email to analyze yet.'));
        } else {
          if (ct.ai_summary) anaCard.append(h('p', { class: 'ana-sum' }, esc(sentenceLimit(ct.ai_summary, 3))));
          else anaCard.append(h('div', { class: 'muted small' }, 'Not analyzed yet.'));
          if (ct.points && ct.points.length) {
            anaCard.append(h('div', { class: 'points' }, ct.points.map(pt => h('div', { class: 'point' }, [
              h('span', { class: 'point-label' }, esc(pt.label)),
              h('span', { class: 'point-text' }, esc(pt.text + ' ')),
              h('a', { class: 'point-src', href: '#thread/' + encodeURIComponent(pt.thread_id), onclick: e => { e.stopPropagation(); } }, 'from the email →'),
            ]))));
          }
        }
        if (d.aiPending && !d.insight) anaCard.append(h('div', { class: 'muted small', style: 'margin-top:10px' }, 'Analyzing this relationship in the background — refresh in a minute to see it.'));
        if (d.insight) {
          const ins = d.insight;
          main.append(h('div', { class: 'card' }, [
            h('span', { class: 'ai-tag' }, '✦ Relationship insight'),
            h('div', { class: 'insight-box' }, [
              ins.health ? h('p', { style: 'margin:0 0 8px' }, esc(ins.health)) : null,
              ins.strengths && ins.strengths.length ? h('p', { style: 'margin:4px 0' }, [h('b', {}, 'Working well: '), esc(ins.strengths.join(' · '))]) : null,
              ins.risks && ins.risks.length ? h('p', { style: 'margin:4px 0' }, [h('b', {}, 'Watch out: '), esc(ins.risks.join(' · '))]) : null,
              ins.next_step ? h('p', { style: 'margin:8px 0 0' }, [h('b', {}, 'Suggested next step: '), esc(ins.next_step)]) : null,
            ]),
          ]));
        }
        // ---- main: conversations ----
        const convCard = h('div', { class: 'card' }, [h('h2', {}, 'Conversations')]);
        main.append(convCard);
        if (!d.history.length) convCard.append(h('div', { class: 'empty' }, 'No conversations found.'));
        for (const i of d.history) convCard.append(h('div', { class: 'conv-row', tabindex: '0', role: 'button', onclick: () => { location.hash = 'thread/' + encodeURIComponent(i.thread_id); }, onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); location.hash = 'thread/' + encodeURIComponent(i.thread_id); } } }, [
          h('div', { class: 'conv-main' }, [
            h('div', { class: 'conv-subj' }, esc(i.subject)),
            i.summary ? h('div', { class: 'conv-sum' }, esc(sentenceLimit(i.summary, 1))) : null,
          ]),
          h('div', { class: 'conv-date' }, fmtDate(i.last_date) + (i.direction === 'out' ? ' · you wrote' : '')),
        ]));
        // ---- side: menus ----
        const catOpts = ['Auto', 'Client', 'Investor', 'Partner', 'Advisor', 'Vendor', 'Peer'];
        const impOpts = ['Auto', 'Key', 'Active', 'Occasional'];
        const freqOpts = ['Auto', 'Weekly', 'Monthly', 'Quarterly', 'Yearly', 'Rarely'];
        const menu = (label, opts, cur, onpick) => h('label', { class: 'field' }, [
          h('span', { class: 'field-lbl' }, label),
          h('select', { onchange: async e => { const sel = e.target; const prev = sel.value; try { await onpick(sel.value); } catch (err) { alert('Could not save: ' + err.message); sel.value = prev; } } }, opts.map(o => h('option', { value: o, selected: o === (cur || 'Auto') ? 'selected' : null }, o === 'Auto' ? 'Auto (Decorum)' : o))),
        ]);
        const menusCard = h('div', { class: 'card' }, [
          h('h2', {}, 'Settings'),
          menu('Category', catOpts, ct.user_category, async v => { await api('/api/contacts/prefs', { method: 'POST', body: JSON.stringify({ email, category: v === 'Auto' ? null : v }) }); reload(); }),
          menu('Importance', impOpts, ct.user_importance, async v => { await api('/api/contacts/prefs', { method: 'POST', body: JSON.stringify({ email, importance: v === 'Auto' ? null : v }) }); reload(); }),
          menu('Keep in touch', freqOpts, ct.user_frequency, async v => { await api('/api/contacts/prefs', { method: 'POST', body: JSON.stringify({ email, frequency: v === 'Auto' ? null : v }) }); reload(); }),
          h('div', { class: 'muted small', style: 'margin-top:8px' }, 'Your choice always wins over automatic analysis.'),
        ]);
        side.append(menusCard);
        // ---- side: open loops ----
        const loopsCard = h('div', { class: 'card' }, [h('h2', {}, 'Open loops')]);
        const hasLoops = ct.loops && (ct.loops.owes.length || ct.loops.waiting.length || ct.loops.promises.length);
        if (!hasLoops) loopsCard.append(h('div', { class: 'muted small', style: 'padding:4px 0' }, 'Nothing open right now.'));
        else {
          if (ct.loops.owes.length) {
            loopsCard.append(h('div', { class: 'loop-h' }, 'You owe a reply'));
            for (const l of ct.loops.owes) loopsCard.append(loopRow(l, 'owe'));
          }
          if (ct.loops.promises.length) {
            loopsCard.append(h('div', { class: 'loop-h' }, 'You promised'));
            for (const l of ct.loops.promises) loopsCard.append(loopRow(l, 'promise'));
          }
          if (ct.loops.waiting.length) {
            loopsCard.append(h('div', { class: 'loop-h' }, 'Waiting for'));
            for (const l of ct.loops.waiting) loopsCard.append(loopRow(l, 'wait'));
          }
        }
        side.append(loopsCard);
        // ---- side: notes ----
        let taNotes;
        const notesCard = h('div', { class: 'card' }, [
          h('h2', {}, 'Notes'),
          taNotes = h('textarea', { class: 'draft', rows: 4, placeholder: 'Anything worth remembering about this relationship…' }),
          h('div', { style: 'margin-top:10px' }, [
            h('button', { class: 'btn btn-primary btn-small', onclick: async e => { e.target.disabled = true; try { await api('/api/contacts/notes', { method: 'POST', body: JSON.stringify({ email, notes: taNotes.value }) }); e.target.textContent = 'Saved ✓'; } catch (err) { alert(err.message); } setTimeout(() => { e.target.textContent = 'Save note'; e.target.disabled = false; }, 1800); } }, 'Save note'),
          ]),
        ]);
        taNotes.value = ct.notes || '';
        side.append(notesCard);

      }).catch(e => { body.innerHTML = ''; body.append(h('div', { class: 'empty' }, ['Error: ' + esc(e.message), h('button', { class: 'btn btn-ghost btn-small', style: 'margin-left:10px', onclick: reload }, 'Retry')])); });
    };
    reload();
    return c;
  },
  email() {
    const openTid = ROUTE.thread || null;
    const draftForAnswer = (draft, ans) => {
      const b = (draft || '').replace(/^Let's talk this through before we decide\.\s*/i, '');
      if (ans === 'Yes') return "Yes \u2014 I'd like to go ahead.\n\n" + b;
      if (ans === 'No') return "No \u2014 I'd rather not for now.\n\n" + b;
      return "Let's talk this through before we decide.\n\n" + b;
    };
    const c = h('div', {});
    c.append(h('div', { class: 'spread', style: 'margin:0 0 4px' }, [
      h('h2', { style: 'margin:0' }, 'Email'),
    ]),
    h('div', { class: 'muted small', style: 'margin-bottom:14px' }, 'Threads with people you also wrote to — newsletters and no-reply senders are hidden.'));
    const wrap = h('div', { class: 'email-wrap' });
    c.append(wrap);
    const list = h('div', { class: 'card email-list' }, [h('div', { class: 'empty' }, [h('span', { class: 'spinner' }), 'Loading threads…'])]);
    const threadPane = h('div', { class: 'card email-thread' }, [h('div', { class: 'empty' }, 'Pick a conversation on the left.')]);
    const contactPane = h('div', { class: 'card email-contact' }, [h('div', { class: 'empty' }, 'Open a conversation to see the person behind it.')]);
    wrap.append(list, threadPane, contactPane);
    api('/api/conversations').then(rows => {
      list.innerHTML = '';
      if (!rows.length) { list.append(h('div', { class: 'empty' }, 'No conversations yet — sync will bring them in.')); return; }
      for (const i of rows) {
        const sel = openTid && i.thread_id === openTid;
        list.append(h('div', { class: 'conv-row' + (sel ? ' sel' : ''), onclick: () => { location.hash = 'thread/' + encodeURIComponent(i.thread_id); } }, [
          h('div', { class: 'conv-main' }, [
            h('div', { class: 'conv-subj' }, esc(i.subject)),
            i.summary ? h('div', { class: 'conv-sum' }, esc(i.summary)) : null,
          ]),
          h('div', { class: 'conv-side' }, [
            h('div', { class: 'conv-date' }, relTime(i.last_date)),
            h('span', { class: 'conv-badge ' + (i.direction === 'in' ? 'need' : 'ok') }, i.direction === 'in' ? 'Needs a reply' : 'You wrote'),
          ]),
        ]));
      }
    }).catch(e => { list.innerHTML = ''; list.append(h('div', { class: 'empty' }, 'Error: ' + esc(e.message))); });

    function loadThread(tid) {
      threadPane.innerHTML = '<div class="empty"><span class="spinner"></span>Loading thread…</div>';
      contactPane.innerHTML = '<div class="empty"><span class="spinner"></span>Loading contact…</div>';
      api('/api/thread?thread_id=' + encodeURIComponent(tid)).then(d => {
        const other = (d.participants || []).find(e => e && e !== (STATE.user || {}).email) || '';
        threadPane.innerHTML = '';
        threadPane.append(h('h2', {}, esc(d.subject || '(no subject)')),
          h('div', { class: 'muted small', style: 'margin-bottom:12px' }, d.messages.length + ' message' + (d.messages.length === 1 ? '' : 's')),
          ...d.messages.slice().reverse().map(m => h('div', { class: 'tl-item' }, [
            h('div', { class: 'tl-date' }, [fmtDate(m.internal_date), h('span', { style: 'margin-left:8px;opacity:.8' }, esc(m.from_name || m.from_addr))]),
            h('div', { class: 'tl-subj' }, esc(m.subject || '(no subject)')),
            h('div', { class: 'email-body' }, esc(m.body || m.snippet || '')),
          ])));
        renderContact(other);
      }).catch(e => { threadPane.innerHTML = ''; threadPane.append(h('div', { class: 'empty' }, 'Error: ' + esc(e.message))); });
    }
    function renderContact(email) {
      if (!email) { contactPane.innerHTML = ''; contactPane.append(h('div', { class: 'empty' }, 'No other participant.')); return; }
      api('/api/contacts/detail?email=' + encodeURIComponent(email)).then(d => {
        const ct = d.contact;
        contactPane.innerHTML = '';
        contactPane.append(h('div', { class: 'ec-head' }, [
          avatar(ct.name, 46),
          h('div', { style: 'min-width:0' }, [
            h('div', { class: 'ec-name' }, esc(ct.name || ct.email)),
            h('div', { class: 'ec-sub' }, esc([ct.role, ct.company].filter(Boolean).join(' · ')) || '—'),
          ]),
        ]));
        contactPane.append(h('div', { class: 'chips' }, [
          ct.category ? h('span', { class: 'chip cat-' + ct.category.toLowerCase() }, esc(ct.category)) : null,
          ct.importance ? h('span', { class: 'chip imp-' + ct.importance.toLowerCase() }, esc(ct.importance)) : null,
          ct.status ? h('span', { class: 'chip st-' + ct.status.toLowerCase().replace(/\s+/g, '-') }, esc(ct.status)) : null,
        ]));
        contactPane.append(h('a', { class: 'ec-link', href: '#contacts/' + encodeURIComponent(ct.email || email) }, 'Open full profile →'));
        if (ct.step && ct.step.id) {
          const step = ct.step;
          let ans = 'Talk first';
          let ta;
          contactPane.append(h('div', { class: 'ec-block' }, [
            h('div', { class: 'ec-lbl' }, 'What this needs'),
            h('div', { class: 'step-sentence' }, esc(step.sentence)),
          ]));
          if (ct.decision) contactPane.append(h('div', { class: 'decision' }, [
            h('div', { class: 'decision-lbl' }, 'Your answer'),
            h('div', { class: 'decision-opts' }, ['Talk first', 'Yes', 'No'].map(o => h('button', { class: 'opt' + (o === 'Talk first' ? ' active' : ''), onclick: e => { ans = o; e.target.parentElement.querySelectorAll('.opt').forEach(b => b.classList.toggle('active', b.textContent === o)); ta.value = draftForAnswer(ct.draft, ans); } }, o))),
            h('div', { class: 'decision-note' }, 'This is only a draft — you choose what to send.'),
          ]));
          ta = h('textarea', { class: 'draft', rows: 5 });
          ta.value = draftForAnswer(ct.draft, ans);
          const note = h('div', { class: 'draft-note' });
          contactPane.append(h('div', { class: 'ec-block' }, [
            h('div', { class: 'ec-lbl' }, 'Suggested reply'),
            ta,
            h('div', { class: 'step-actions' }, [
              h('button', { class: 'btn btn-primary btn-small', onclick: async e => {
                const btn = e.target;
                btn.disabled = true; btn.textContent = 'Sending…';
                const subj = String(step.title || ct.name || '').replace(/^(Reply to|Follow up on your promise to|Reconnect with)\s+/i, '');
                try {
                  await api('/api/email/send', { method: 'POST', body: JSON.stringify({ to: ct.email || email, subject: 'Re: ' + subj, body: ta.value, threadId: openTid }) });
                  note.innerHTML = '';
                  note.append(h('div', { class: 'draft-kept sent' }, '✓ Sent \u2014 it is now in your Gmail Sent folder.'));
                } catch (err) {
                  btn.disabled = false; btn.textContent = 'Send';
                  note.innerHTML = '';
                  if (err.message === 'need_scope') note.append(h('div', { class: 'draft-kept warn' }, [h('div', {}, 'Decorum needs permission to send email. Grant it once with Google — it adds only send access.'), h('div', { class: 'row', style: 'gap:8px;margin-top:8px;justify-content:flex-start' }, [h('a', { class: 'btn btn-ghost btn-small', href: '/api/auth/google' }, 'Allow send access')])]));
                  else note.append(h('div', { class: 'draft-kept warn' }, 'Could not send: ' + esc(err.message)));
                }
              } }, 'Send'),
              h('button', { class: 'btn btn-ghost btn-small', onclick: async e => { try { await navigator.clipboard.writeText(ta.value); e.target.textContent = 'Copied ✓'; } catch (err) { e.target.textContent = 'Copy failed'; } } }, 'Copy draft'),
              h('button', { class: 'btn btn-ghost btn-small', onclick: async e => { try { await navigator.clipboard.writeText(ta.value); e.target.textContent = 'Saved ✓'; } catch (err) { e.target.textContent = 'Save failed'; } } }, 'Save draft'),
            ]),
            note,
          ]));
        } else {
          contactPane.append(h('div', { class: 'ec-block' }, [
            h('div', { class: 'ec-lbl' }, 'Suggested next step'),
            h('div', { class: 'muted small' }, 'Nothing needed right now.'),
          ]));
        }
      }).catch(e => { contactPane.innerHTML = ''; contactPane.append(h('div', { class: 'empty' }, 'Error: ' + esc(e.message))); });
    }
    if (openTid) loadThread(openTid);
    return c;
  },
  settings() {
    const c = h('div', {});
    c.append(h('h2', { style: 'margin:0 0 4px' }, 'Settings'),
      h('div', { class: 'muted small', style: 'margin-bottom:16px' }, 'Everything is handled automatically — sync, profiles, and suggestions.'),
      h('div', { class: 'card' }, [
        h('div', { class: 'spread' }, [
          h('div', {}, [
            h('div', { style: 'font-weight:600;font-size:15px' }, esc(STATE.user.name || STATE.user.email)),
            h('div', { class: 'muted small', style: 'margin-top:3px' }, 'Signed in as ' + esc(STATE.user.email)),
            h('div', { class: 'sync-line' }, ['Last automatic sync: ', h('b', {}, relTime(STATE.user.last_sync)), STATE.syncing ? ' · syncing now…' : '']),
          ]),
          h('div', {}, [
            h('button', { class: 'btn btn-primary', onclick: async e => { e.target.disabled = true; e.target.innerHTML = '<span class="spinner"></span>Syncing…'; try { const out = await api('/api/sync', { method: 'POST' }); e.target.textContent = out.newMsgs ? `Synced · ${out.newMsgs} new messages` : 'All caught up ✓'; } catch (err) { e.target.textContent = 'Failed: ' + err.message; } setTimeout(() => { e.target.textContent = 'Sync now'; e.target.disabled = false; }, 2500); } }, 'Sync now'),
          ]),
        ]),
        h('div', { class: 'muted small', style: 'margin-top:14px;line-height:1.6' }, 'Decorum reads your Gmail (read-only) to build contacts and conversation context. New mail is picked up automatically when you open the app and on a background schedule. AI analysis never writes to your inbox.'),
        h('div', { style: 'margin-top:16px;border-top:1px solid var(--line);padding-top:14px' }, [
          h('button', { class: 'btn btn-danger btn-small', onclick: async () => { await api('/api/auth/logout', { method: 'POST' }); location.reload(); } }, 'Sign out'),
        ]),
      ]));
    return c;
  },
};

function contactRow(c, mini = false) {
  const sub = [c.company, c.role].filter(Boolean).join(' · ') || c.rel_type || 'No context yet — opening will build it';
  const row = h('div', { class: 'contact-row', onclick: () => { location.hash = 'contacts/' + encodeURIComponent(c.email); } }, [
    avatar(c.name),
    h('div', { class: 'contact-main' }, [
      h('div', { class: 'contact-name' }, [esc(c.name || c.email), c.is_key ? h('span', { class: 'star' }, ' ★') : null]),
      h('div', { class: 'contact-sub' }, esc(sub)),
    ]),
    !mini ? h('div', { class: 'score-pill ' + scorePill(c.score) }, c.score) : null,
    h('div', { class: 'last-tag' }, [
      c.needs_attention ? h('span', { class: 'need-dot', title: 'Needs attention' }, '●') : null,
      relTime(c.last_contact_at),
    ]),
  ]);
  return row;
}

function peopleRowFull(c) {
  const roleCo = [c.role, c.company].filter(Boolean).join(' · ');
  const sub = roleCo || c.rel_type || 'No context yet — opening will build it';
  const nextTxt = c.next_step ? c.next_step : (c.analyzed ? 'No next step yet' : 'Not analyzed yet');
  const stCls = String(c.status || '').toLowerCase().replace(/\s+/g, '-');
  return h('div', { class: 'people-row', onclick: () => { location.hash = 'contacts/' + encodeURIComponent(c.email); } }, [
    h('div', { class: 'pr-person' }, [avatar(c.name, 38), h('div', { style: 'min-width:0' }, [
      h('div', { class: 'contact-name' }, [esc(c.name || c.email), c.is_key ? h('span', { class: 'star' }, ' ★') : null]),
      h('div', { class: 'contact-sub' }, esc(sub)),
    ])]),
    h('div', { class: 'pr-cell' }, esc(c.category)),
    h('div', { class: 'pr-cell pr-imp-' + (c.importance || '').toLowerCase() }, esc(c.importance)),
    h('div', { class: 'pr-cell pr-st-' + stCls }, esc(c.status)),
    h('div', { class: 'pr-cell' }, relTime(c.last_contact_at)),
    h('div', { class: 'pr-cell pr-next' }, nextTxt),
  ]);
}

function loopRow(l, kind) {
  const icon = kind === 'owe' ? '↩' : kind === 'promise' ? '✋' : '⏳';
  const open = () => { location.hash = 'thread/' + encodeURIComponent(l.thread_id); };
  return h('div', { class: 'loop-row', tabindex: '0', role: 'button', onclick: open, onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } }, [
    h('span', { class: 'loop-ic' }, icon),
    h('div', { class: 'loop-main' }, [
      h('div', { class: 'loop-subj' }, esc(l.subject || '(no subject)')),
      h('div', { class: 'loop-date' }, relTime(l.last_date)),
    ]),
  ]);
}
function sentenceLimit(text, max) {
  const t = String(text || '').trim();
  if (!t) return '';
  const parts = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  return parts.slice(0, max).join(' ').trim();
}

function afterRender() {
  // noop hook for future
}

async function boot() {
  try {
    STATE = await api('/api/state');
  } catch (e) { STATE = { user: null, oauthConfigured: false }; }
  render();
  let lastHash = location.hash;
  window.__prevHash = '';
  window.addEventListener('hashchange', () => { window.__prevHash = lastHash; lastHash = location.hash; render(); });
}
boot();
