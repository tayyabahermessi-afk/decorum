// Decorum: personal CRM that builds itself from your Gmail.
// Google OAuth (env-configured) + Gmail API (read-only) + Gemini analysis everywhere.
// Multi-user: each signed-in Google account gets its own CRM, synced automatically.
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

// ---------------- data dir + db ----------------
function resolveDataDir() {
  const candidates = [process.env.DATA_DIR, '/data', path.join(os.tmpdir(), 'decorum-data')].filter(Boolean);
  for (const d of candidates) {
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; }
    catch (e) { console.warn('data dir unusable:', d, e.message); }
  }
  return '/tmp/decorum-data';
}
const DATA = resolveDataDir();
// $DATA_DIR/app.db is the one path the runtime replicates; refuse to run
// anywhere else without saying so loudly in the log.
if (process.env.DATA_DIR && DATA !== process.env.DATA_DIR) console.error('WARNING: DATA_DIR set to', process.env.DATA_DIR, 'but using', DATA, '- data will NOT persist');
console.log('Decorum data dir:', DATA, process.env.DATA_DIR ? '(runtime persistent)' : '(temporary)');
try {
  const marker = path.join(DATA, 'persist-marker.txt');
  const prior = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim() : '';
  console.log('persist marker:', prior ? 'FOUND from ' + prior : 'ABSENT (fresh volume)');
  console.log('DATA_DIR env =', JSON.stringify(process.env.DATA_DIR || null));
  fs.writeFileSync(marker, new Date().toISOString());
  console.log('data dir contents:', fs.readdirSync(DATA).join(', '));
} catch (e) { console.warn('persist check failed', e.message); }
const db = new DatabaseSync(path.join(DATA, 'app.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS users (google_sub TEXT PRIMARY KEY, email TEXT, name TEXT, picture TEXT, refresh_enc TEXT, created INTEGER, last_sync INTEGER, sync_error TEXT);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, google_sub TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS contacts (user_sub TEXT, email TEXT, name TEXT, company TEXT, role TEXT, rel_type TEXT, ai_summary TEXT, tags TEXT, score INTEGER DEFAULT 50, score_reason TEXT, last_contact_at INTEGER DEFAULT 0, first_seen_at INTEGER DEFAULT 0, msgs_in INTEGER DEFAULT 0, msgs_out INTEGER DEFAULT 0, threads INTEGER DEFAULT 0, ai_profile_at INTEGER DEFAULT 0, ai_insight TEXT, ai_insight_at INTEGER DEFAULT 0, updated INTEGER, PRIMARY KEY (user_sub, email));
CREATE TABLE IF NOT EXISTS messages (msg_id TEXT PRIMARY KEY, user_sub TEXT, thread_id TEXT, internal_date INTEGER, from_addr TEXT, from_name TEXT, to_addrs TEXT, subject TEXT, body TEXT, snippet TEXT);
CREATE TABLE IF NOT EXISTS interactions (user_sub TEXT, thread_id TEXT, subject TEXT, first_date INTEGER, last_date INTEGER, msg_count INTEGER DEFAULT 0, direction TEXT, participants TEXT, body TEXT, snippet TEXT, ai_summary TEXT, ai_topics TEXT, ai_next TEXT, summarized_at INTEGER DEFAULT 0, updated INTEGER, PRIMARY KEY (user_sub, thread_id));
CREATE TABLE IF NOT EXISTS suggestions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_sub TEXT, contact_email TEXT, kind TEXT, text TEXT, created INTEGER, done INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
`);
try { db.exec('ALTER TABLE suggestions ADD COLUMN sig TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE contacts ADD COLUMN is_key INTEGER DEFAULT 0'); } catch (e) {}
try { db.exec('ALTER TABLE suggestions ADD COLUMN snoozed_until INTEGER DEFAULT 0'); } catch (e) {}
try { db.exec('ALTER TABLE contacts ADD COLUMN user_category TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE contacts ADD COLUMN user_importance TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE contacts ADD COLUMN user_frequency TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE contacts ADD COLUMN notes TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE users ADD COLUMN history_id TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE contacts ADD COLUMN sig_name TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE contacts ADD COLUMN sig_role TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE contacts ADD COLUMN sig_company TEXT'); } catch (e) {}
try { db.exec('ALTER TABLE contacts ADD COLUMN sig_at INTEGER DEFAULT 0'); } catch (e) {}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_sug_sig ON suggestions(user_sub, sig)'); } catch (e) {}
for (const sql of [
  'CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_sub, internal_date)',
  'CREATE INDEX IF NOT EXISTS idx_interactions_user ON interactions(user_sub, last_date)',
  'CREATE INDEX IF NOT EXISTS idx_contacts_user ON contacts(user_sub, last_contact_at)',
  'CREATE INDEX IF NOT EXISTS idx_sug_user ON suggestions(user_sub, done)',
]) { try { db.exec(sql); } catch (e) {} }
console.log('boot db: users', db.prepare('SELECT COUNT(*) n FROM users').get().n, '| msgs', db.prepare('SELECT COUNT(*) n FROM messages').get().n, '| contacts', db.prepare('SELECT COUNT(*) n FROM contacts').get().n);

// ---------------- config ----------------
const APP_BASE_URL = (process.env.APP_BASE_URL || 'https://decorum.apps.argus.hermessi.com').replace(/\/$/, '');
// Decorum uses its OWN Google OAuth client (credentials in oauth-config.json),
// with the redirect URI registered directly on this app — no shared client,
// no relay bridge. Env vars still override if ever set.
let _oauthFile = null;
try { _oauthFile = JSON.parse(fs.readFileSync(path.join(__dirname, 'oauth-config.json'), 'utf8')); } catch (e) {}
// The config file is Decorum's own client and always wins. The container's
// GOOGLE_CLIENT_* env vars belong to the shared client (Declutter's), so they
// are only a fallback when no config file exists.
const CLIENT_ID = (_oauthFile && _oauthFile.clientId) || process.env.GOOGLE_CLIENT_ID || '';
const CLIENT_SECRET = (_oauthFile && _oauthFile.clientSecret) || process.env.GOOGLE_CLIENT_SECRET || '';
const OAUTH_REDIRECT = (process.env.OAUTH_REDIRECT_URI || (_oauthFile && _oauthFile.redirectUri) || (APP_BASE_URL + '/api/auth/callback')).replace(/\/$/, '');
const TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY || (_oauthFile && _oauthFile.tokenKey) || '';
const AI_KEY = process.env.GEMINI_API_KEY || process.env.GEMYNI || process.env.AI_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || 'gemini-3.5-flash-lite';
const COOKIE_SECURE = !APP_BASE_URL.includes('localhost');
console.log('OAuth client:', CLIENT_ID ? CLIENT_ID.slice(0, 18) + '...' : 'MISSING', '| redirect:', OAUTH_REDIRECT);
const encKeyBytes = () => crypto.createHash('sha256').update(TOKEN_ENCRYPTION_KEY).digest();
function encrypt(plain) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', encKeyBytes(), iv); const e = Buffer.concat([c.update(plain, 'utf8'), c.final()]); 
return `${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${e.toString('base64')}`; }
function decrypt(blob) { const [ivB, tagB, eB] = blob.split('.'); const d = crypto.createDecipheriv('aes-256-gcm', encKeyBytes(), Buffer.from(ivB, 'base64')); d.setAuthTag(Buffer.from(tagB, 'base64')); return Buffer.concat([d.update(Buffer.from(eB, 'base64')), d.final()]).toString('utf8'); }
const oauthConfigured = () => Boolean(CLIENT_ID && CLIENT_SECRET && TOKEN_ENCRYPTION_KEY && OAUTH_REDIRECT);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------- sessions ----------------
const SESSION_COOKIE = 'nr_sess', STATE_COOKIE = 'nr_state';
function getCookie(req, name) { const m = (req.headers.cookie || '').match(new RegExp('(?:^|; )' + name + '=([^;]+)')); return m ? decodeURIComponent(m[1]) : null; }
function sessionUser(req) {
  const t = getCookie(req, SESSION_COOKIE);
  if (!t) return null;
  const s = db.prepare('SELECT google_sub FROM sessions WHERE token=?').get(t);
  if (!s) return null;
  return db.prepare('SELECT google_sub,email,name,picture,last_sync,sync_error FROM users WHERE google_sub=?').get(s.google_sub) || null;
}
const sessionCookie = token => `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; ${COOKIE_SECURE ? 'Secure; ' : ''}SameSite=Lax; Max-Age=${365 * 86400}`;

// ---------------- Google OAuth ----------------
function authUrl(state) {
  const p = new URLSearchParams({
    client_id: CLIENT_ID, redirect_uri: OAUTH_REDIRECT, response_type: 'code',
    scope: 'openid email profile https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
    access_type: 'offline', prompt: 'select_account consent', include_granted_scopes: 'true', state
  });
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + p.toString();
}
async function exchangeCode(code) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: OAUTH_REDIRECT, grant_type: 'authorization_code' }) });
  if (!r.ok) throw new Error('token exchange ' + r.status + ': ' + (await r.text()).slice(0, 300));
  const t = await r.json();
  const info = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: 'Bearer ' + t.access_token } });
  const u = await info.json();
  if (!t.refresh_token) {
    const existing = db.prepare('SELECT refresh_enc FROM users WHERE google_sub=?').get(u.sub || '');
    if (!existing) throw new Error('no refresh token returned');
    db.prepare('UPDATE users SET email=?, name=?, picture=? WHERE google_sub=?').run(u.email || '', u.name || u.email || '', u.picture || '', u.sub);
    return { sub: u.sub || '', email: u.email || '', name: u.name || u.email || '' };
  }
  db.prepare('INSERT INTO users(google_sub,email,name,picture,refresh_enc,created) VALUES(?,?,?,?,?,?) ON CONFLICT(google_sub) DO UPDATE SET email=excluded.email,name=excluded.name,picture=excluded.picture,refresh_enc=excluded.refresh_enc')
    .run(u.sub || '', u.email || '', u.name || u.email || '', u.picture || '', encrypt(t.refresh_token), Date.now());
  return { sub: u.sub || '', email: u.email || '', name: u.name || u.email || '' };
}
async function gmailAccessToken(sub) {
  const u = db.prepare('SELECT refresh_enc FROM users WHERE google_sub=?').get(sub);
  if (!u) throw new Error('not connected');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ refresh_token: decrypt(u.refresh_enc), client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'refresh_token' }) });
  if (!r.ok) throw new Error('refresh ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const t = await r.json();
  return t.access_token;
}
async function gmailFetch(sub, url) {
  const token = await gmailAccessToken(sub);
  const r = await fetch('https://gmail.googleapis.com' + url, { headers: { authorization: 'Bearer ' + token } });
  if (!r.ok) throw new Error('Gmail ' + r.status + ': ' + (await r.text()).slice(0, 200));
  return r.json();
}
async function gmailSend(sub, { to, subject, body, threadId }) {
  const token = await gmailAccessToken(sub);
  const subjectClean = String(subject || '').replace(/[\r\n]+/g, ' ').trim();
  const bodyB64 = Buffer.from(String(body || ''), 'utf8').toString('base64');
  const raw = [
    'To: ' + String(to).trim(),
    'Subject: ' + subjectClean,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    bodyB64
  ].join('\r\n');
  const payload = { raw: b64url(Buffer.from(raw, 'utf8')) };
  if (threadId) payload.threadId = String(threadId);
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const txt = await r.text();
  if (!r.ok) {
    if (r.status === 403 && /insufficient|permission|scope/i.test(txt)) {
      const err = new Error('need_scope');
      err.needScope = true;
      throw err;
    }
    throw new Error('Gmail send ' + r.status + ': ' + txt.slice(0, 200));
  }
  return JSON.parse(txt);
}

// ---------------- AI ----------------
function aiReady() { return Boolean(AI_KEY); }
async function callAI(system, user, retries = 3) {
  if (!aiReady()) throw new Error('no AI key configured');
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(AI_MODEL)}:generateContent?key=${encodeURIComponent(AI_KEY)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } }) });
      if (!r.ok) {
        const t = await r.text(); lastErr = new Error('AI ' + r.status + ': ' + (t.slice(0, 200)));
        if (r.status === 429 || r.status === 503 || r.status >= 500) { await sleep(1500 * (i + 1)); continue; }
        throw lastErr;
      }
      const j = await r.json();
      return (j.candidates?.[0]?.content?.parts?.map(x => x.text).join('') || '').trim();
    } catch (e) { lastErr = e; if (i < retries) await sleep(1000 * (i + 1)); }
  }
  throw lastErr;
}
function parseJSON(text) {
  if (!text) return null;
  let t = text.trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(t); } catch (e) { const m = t.match(/(\{[\s\S]*\}|\[[\s\S]*\])/); if (m) try { return JSON.parse(m[1]); } catch (e2) {} }
  return null;
}
async function aiJSON(system, user, retries = 3) {
  const out = await callAI(system, user, retries);
  const j = parseJSON(out);
  if (!j) throw new Error('AI returned unparsable JSON');
  return j;
}

// ---------------- Gmail helpers ----------------
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
function headersOf(m) { const h = {}; for (const x of (m.payload?.headers || [])) h[x.name.toLowerCase()] = x.value; return h; }
function bodyText(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) return Buffer.from(payload.body.data, 'base64url').toString('utf8');
  if (payload.mimeType === 'text/html' && payload.body?.data) return Buffer.from(payload.body.data, 'base64url').toString('utf8')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|tr|li|h[1-6]|blockquote|section|table)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>');
  if (payload.parts) return payload.parts.map(bodyText).join('\n');
  return '';
}
function stripQuoted(body) {
  const lines = String(body || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (const l of lines) {
    if (/^\s*>/.test(l)) break;
    if (/^On .+wrote:\s*$/i.test(l.trim())) break;
    if (/^-{2,}\s*(Original|Forwarded)\s+Message\s*-{2,}/i.test(l.trim())) break;
    if (/^Begin forwarded message\s*:?/i.test(l.trim())) break;
    if (/^From:\s.+/i.test(l.trim()) && out.length > 2) break;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').slice(0, 4000);
}
function parseAddr(v) {
  const s = String(v || '');
  const m = s.match(/^(.*)<([^>]+)>$/);
  if (m) return { name: m[1].replace(/"/g, '').trim(), email: m[2].trim().toLowerCase() };
  const bare = s.match(EMAIL_RE);
  return { name: '', email: bare ? bare[0].toLowerCase() : '' };
}
function addrsFrom(v) { return String(v || '').split(',').map(parseAddr).filter(x => x.email && EMAIL_RE.test(x.email)); }
function cleanSubject(s) { return String(s || '(no subject)').replace(/^(re|fwd|fw|antwort|aw|sv|rv)\s*:\s*/i, '').trim(); }
function relDays(ms) { return Math.max(0, Math.floor((Date.now() - ms) / 86400e3)); }

// ---------------- display filters (no storage changes) ----------------
// Decorum shows only real network: conversations with people the user has also
// written to, hiding newsletters, promotions, receipts and no-reply senders.
// All filtering happens at display/API time; nothing is deleted from storage.
const NO_REPLY_RE = /no-?reply|donotreply|noreply|newsletter|marketing|promos?@|promotions?@|billing@|orders?@|receipts?@|invoices?@|support@|info@|help@|service@|account@|updates?@|notifications?@|alerts?@|team@|automated|mailer|mailblast|emailblast|events?@|news@|offers?@|security@|dispatch@|mailing@|digest@|unsubscribe/i;
const PROMO_SUBJECT_RE = /unsubscribe|newsletter|promotion|promotional|promo code|limited time|act now|don't miss|hurry|weekly digest|daily digest|receipt|invoice|statement|order confirmation|order #|shipping confirmation|billing statement|payment confirmation|you're almost|you're in|free gift|free trial|free sample|special offer|exclusive offer|flash sale|big sale|save \d+|\d+% off|last chance|final call|new arrivals/i;
const PROMO_TOPIC_RE = /\b(newsletter|promotion|promo|discount|coupon|voucher|receipt|invoice|unsubscribe|subscription|billing|payment|sponsor|marketing|advertis\w*)\b/i;
// Bulk / product / automated senders. These are companies mailing a list, not
// people in your network, so they never become contacts.
const BULK_LOCAL_RE = /^(learn|hello|hi|hey|news|digest|product|community|education|academy|tips|insights|welcome|onboarding|reply|replies|notify|notification|notifications|reminder|reminders|do-?not-?reply|postmaster|bounce|mail|email|contact|sales|careers|jobs|press|feedback|survey|research|webinar|events?|invite|invites|member|members|subscriptions?|renewal|expiry|expire)$/i;
const BULK_DOMAIN_RE = /(^|\.)(send|mail|email|mailer|smtp|mg|sg|sendgrid|mailgun|mandrill|sparkpost|postmark|amazonses|notifications?|notify|reply|bounces?|news|updates?|marketing|campaigns?|links?|track|em)\./i;
const BULK_BRAND_RE = /(^|[.@])(zapier|calendly|mailchimp|hubspot|intercom|substack|medium|linkedin|slack|notion|figma|canva|atlassian|asana|trello|monday|airtable|stripe|quickbooks|xero|zoom|docusign|dropbox|box|loom|miro|typeform|surveymonkey|eventbrite|meetup|producthunt|github|gitlab|google|microsoft|apple|amazon|meta|facebook|instagram|twitter|\bx\b|tiktok|youtube|spotify|netflix|uber|lyft|doordash|grubhub|booking|airbnb|expedia|indeed|glassdoor|coursera|udemy|duolingo|grammarly|openai|anthropic)\./i;
function isBulkSender(email, name) {
  const e = String(email || '').toLowerCase().trim();
  if (!e || !e.includes('@')) return false;
  const [local, domain = ''] = e.split('@');
  if (BULK_LOCAL_RE.test(local)) return true;
  if (BULK_DOMAIN_RE.test(domain)) return true;
  if (BULK_BRAND_RE.test(domain)) return true;
  if (/^(team|the )?\w+ (team|support|community|news|updates?)$/i.test(String(name || '').trim())) return true;
  return false;
}
function isNoReplyEmail(email, name) {
  if (isBulkSender(email, name)) return true;
  return NO_REPLY_RE.test((String(email || '') + ' ' + String(name || '')).toLowerCase());
}
function isPromoInteraction(i) {
  if (PROMO_SUBJECT_RE.test(String(i.subject || ''))) return true;
  const parts = JSON.parse(i.participants || '[]');
  if (parts.some(e => isNoReplyEmail(e, ''))) return true;
  if (PROMO_TOPIC_RE.test(String(i.ai_topics || ''))) return true;
  if (PROMO_TOPIC_RE.test(String(i.ai_summary || ''))) return true;
  return false;
}
function userWroteSet(sub) { return new Set(db.prepare('SELECT email FROM contacts WHERE user_sub=? AND msgs_out>0').all(sub).map(r => r.email)); }
// People this user shares at least one genuine (non-promotional) thread with.
const _realPeopleCache = new Map();
function realPeopleSet(sub) {
  const cached = _realPeopleCache.get(sub);
  if (cached && Date.now() - cached.at < 15e3) return cached.set;
  const set = new Set();
  const rows = db.prepare('SELECT subject, participants, ai_topics, ai_summary FROM interactions WHERE user_sub=?').all(sub);
  for (const i of rows) {
    if (isPromoInteraction(i)) continue;
    let parts; try { parts = JSON.parse(i.participants || '[]'); } catch (e) { continue; }
    for (const e of parts) if (e && !isNoReplyEmail(e, '') && !isBulkSender(e, '')) set.add(String(e).toLowerCase());
  }
  _realPeopleCache.set(sub, { at: Date.now(), set });
  return set;
}
function realContact(c, wrote, people) {
  if (isNoReplyEmail(c.email, c.name)) return false;
  // Signed off with their own name: that is a person writing to you.
  if (c.sig_name && !isGreetingName(c.sig_name)) return true;
  if (wrote && wrote.has(c.email)) return true;          // you have written to them
  const set = people || realPeopleSet(c.user_sub);
  return set.has(String(c.email || '').toLowerCase());   // or you share a real thread
}
function realInteractions(sub, wrote) {
  return db.prepare('SELECT thread_id,subject,participants,direction,last_date,msg_count,ai_summary,ai_topics,ai_next,snippet FROM interactions WHERE user_sub=?').all(sub)
    .filter(i => !isPromoInteraction(i));
}
// One shared rule for the card, the list and the contact status: someone needs
// attention if the user owes them a reply, or promised them something, or the
// contact is overdue (last contact > 30 days).
// ---------------- signature contacts ----------------
// For emails from the signature-sender address(es), the real contact is the
// person named in the email signature, not the From address. Every distinct
// signature becomes its own contact. Applied during sync for new messages and
// idempotently over existing rows; nothing else is deleted.
const SIGNATURE_CONTACT_FROM = ['anum.tayyaba98@gmail.com', 'anjum.tayyaba98@gmail.com'];
const GREETING_NAMES = new Set(['hi', 'hello', 'hey', 'heya', 'yo', 'dear', 'thanks', 'thank', 'regards', 'cheers', 'hi there', 'hello there', 'good morning', 'good afternoon', 'good evening', 'team', 'all', 'everyone', 'dear all', 'dear team', 'salam', 'assalam', 'assalam o alaikum', 'asalam']);
function isGreetingName(name) {
  return GREETING_NAMES.has(String(name || '').trim().toLowerCase().replace(/[,.!?;:]+$/g, ''));
}
const isSignatureSender = email => SIGNATURE_CONTACT_FROM.includes(String(email || '').toLowerCase());
function extractSignatureContact(body, fallbackName) {
  const raw = String(body || '');
  // auto-generated mail has no person signature; do not parse it
  if (/you received this email|you are receiving this email|this email was sent to|don't want to receive|manage your preferences|report this event|google llc|calendly|unsubscribe/i.test(raw)) {
    return { name: String(fallbackName || '').trim(), email: '', role: '', company: '', fromBody: false };
  }
  const lines = raw.replace(/\r/g, '').split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (/^[-\u2014\u2013]{2,}\s*$/.test(t)) { start = i + 1; break; }
    if (/^(best|kind|warm|regards|best regards|kind regards|warm regards|thanks|thank you|cheers|sincerely|yours|yours truly|many thanks|with thanks|thanks and best|all the best|regards,|thanks,)[,.!\s]*$/i.test(t)) { start = i + 1; break; }
    if (/^sent from (my |an? )?(iphone|ipad|android|mobile|galaxy|tablet|device)/i.test(t)) { start = i + 1; break; }
  }
  let region;
  if (start >= 0) {
    region = lines.slice(start);
    // drop the blank lines that usually separate the closing from the name,
    // so the first real line is the person's name
    while (region.length && !region[0].trim()) region.shift();
  }
  else {
    // no signature marker: only trust a block that ends with real contact info
    const nonEmpty = [];
    for (const l of lines) if (l.trim()) nonEmpty.push(l.trim());
    const tail = nonEmpty.slice(-5);
    if (tail.some(l => /@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|^\+?[\d\s().-]{7,}$|linkedin|https?:\/\//i.test(l.trim()))) region = tail;
    else return { name: String(fallbackName || '').trim(), email: '', role: '', company: '', fromBody: false };
  }
  let name = '', email = '', role = '', company = '';
  for (const l of region) {
    const t = l.trim();
    if (!t) continue;
    const m = t.match(EMAIL_RE);
    if (m) { if (!email) email = m[0].toLowerCase(); continue; }
    if (/^(https?:\/\/|www\.)/i.test(t)) continue;
    if (/^\+?[\d\s().-]{7,}$/.test(t)) continue;
    if (/^(linkedin|twitter|facebook|instagram|skype|zoom|@)/i.test(t)) continue;
    if (/^(p\.?s\.?|ps:|note:|office|address|email|phone|mobile|tel\.?|fax|web|website|follow us)/i.test(t)) continue;
    if (/^(date|subject|from|to|cc|bcc|sent|reply-to|message-id|attachments?|references?|mime-version|content-type|begin forwarded|forwarded message)[:\s]/i.test(t)) continue;
    const clean = t.replace(/^[,.!?;:\-\u2014\u2013\s]+/, '').replace(/[,.!?;:]+$/, '').trim();
    if (!clean || !/[A-Za-z]{2,}/.test(clean) || /^\d/.test(clean)) continue;
    if (/^(all the best|best regards|kind regards|warm regards|many thanks|with thanks|thanks and best|sent from my)/i.test(clean)) continue;
    if (!name) {
      if (isGreetingName(clean)) continue;                     // never a person's name
      if (clean.split(/\s+/).length > 4) continue;            // a person's name is short
      if (/[,.!?;:]/.test(clean.replace(/[,.;:]+$/, ''))) continue; // no mid-line punctuation
      name = clean;
      continue;
    }
    if (!role) {
      // role line: "Head of Sales, Northpeak" -> role + company
      const parts = clean.split(',').map(x => x.trim()).filter(Boolean);
      role = parts[0] || '';
      if (parts.length > 1) company = parts.slice(1).join(', ');
      else if (!company) { /* single token: could be company on its own line, keep as role */ }
      continue;
    }
    if (!company && role) company = clean;
  }
  if (isGreetingName(name)) name = '';
  return { name: name || String(fallbackName || '').trim(), email, role, company, fromBody: Boolean(name) };
}
function threadCounterpart(sub, threadId, userEmail) {
  // The real person behind a mailbox-sender message: the newest message in the
  // thread from anyone who is not the user and not a shared mailbox sender.
  const rows = db.prepare('SELECT from_addr, from_name, internal_date FROM messages WHERE user_sub=? AND thread_id=? ORDER BY internal_date DESC').all(sub, threadId);
  for (const r of rows) {
    const e = String(r.from_addr || '').toLowerCase();
    if (!e) continue;
    if (e === String(userEmail || '').toLowerCase()) continue;
    if (SIGNATURE_CONTACT_FROM.includes(e)) continue;
    if (isNoReplyEmail(e, r.from_name)) continue;
    return { email: r.from_addr, name: r.from_name || '' };
  }
  return null;
}
async function applySignatureContacts(sub) {
  const user = db.prepare('SELECT * FROM users WHERE google_sub=?').get(sub);
  // canonical key for signers whose signature carries no distinct email
  const RAW_CANON = 'anjum.tayyaba98@gmail.com';
  // repair: undo earlier greedy rewrites that pointed at non-people
  // (newsletter/no-reply/auto addresses and the user's own address)
  const bad = db.prepare('SELECT email FROM contacts WHERE user_sub=?').all(sub).map(r => r.email).filter(e => isNoReplyEmail(e, '') || (user && e === user.email));
  for (const be of bad) {
    db.prepare('DELETE FROM contacts WHERE user_sub=? AND email=?').run(sub, be);
    db.prepare('UPDATE messages SET from_addr=?, from_name=? WHERE user_sub=? AND from_addr=?').run(RAW_CANON, '', sub, be);
    const ints = db.prepare('SELECT thread_id, participants FROM interactions WHERE user_sub=? AND participants LIKE ?').all(sub, '%' + be + '%');
    for (const i of ints) {
      let parts; try { parts = JSON.parse(i.participants); } catch (e) { continue; }
      const next = parts.filter(a => String(a).toLowerCase() !== be);
      if (next.length !== parts.length) db.prepare('UPDATE interactions SET participants=? WHERE user_sub=? AND thread_id=?').run(JSON.stringify(next), sub, i.thread_id);
    }
  }
  const places = SIGNATURE_CONTACT_FROM.map(() => '?').join(',');
  const msgs = db.prepare(`SELECT msg_id, thread_id, from_addr, from_name, body, internal_date FROM messages WHERE user_sub=? AND lower(from_addr) IN (${places}) ORDER BY internal_date ASC`).all(sub, ...SIGNATURE_CONTACT_FROM);
  if (!msgs.length) return 0;
  const identities = new Map(); // target email -> { name, role, company, fromBody }
  const threadSigner = new Map(); // thread_id -> that thread's signer email
  let changed = 0;
  let fetchBudget = 30;
  for (const m of msgs) {
    let sig = extractSignatureContact(m.body, m.from_name);
    if ((!sig.name && !sig.email) && user && fetchBudget > 0) {
      // stored body lacks a readable signature -> re-fetch the full message
      fetchBudget--;
      try {
        const full = await gmailFetch(sub, `/gmail/v1/users/me/messages/${m.msg_id}?format=full`);
        const body = stripQuoted(bodyText(full.payload)) || full.snippet || '';
        const sig2 = extractSignatureContact(body, m.from_name);
        if (sig2.name || sig2.email) { sig = sig2; db.prepare('UPDATE messages SET body=? WHERE msg_id=?').run(String(body).slice(0, 4000), m.msg_id); }
      } catch (e) { console.warn('signature refetch failed', m.msg_id, e.message); }
    }
    const goodEmail = sig.email && sig.email !== m.from_addr && sig.email !== (user && user.email) && !isNoReplyEmail(sig.email, '');
    let target = goodEmail ? sig.email : null;
    if (!target) {
      // No distinct signature email: the contact is whoever else is in this thread.
      const cp = threadCounterpart(sub, m.thread_id, user && user.email);
      if (!cp || !cp.email) continue;
      target = cp.email;
      if (!sig.name && cp.name) sig.name = cp.name;
    }
    if (!sig.name) {
      const own = db.prepare('SELECT from_name FROM messages WHERE user_sub=? AND from_addr=? AND from_name IS NOT NULL AND from_name!=\'\' ORDER BY internal_date DESC LIMIT 1').get(sub, target);
      if (own && own.from_name) sig.name = own.from_name;
    }
    const idn = { name: sig.name || m.from_name || target, role: sig.role || '', company: sig.company || '', fromBody: Boolean(sig.fromBody) };
    const existing = identities.get(target);
    // for a shared mailbox, real signature names win over From-header fallbacks
    if (!existing || !existing.fromBody || (existing.fromBody && idn.fromBody)) identities.set(target, idn);
    else if (existing.fromBody && !idn.fromBody) { /* keep the real signer */ }
    threadSigner.set(m.thread_id, target);
    console.log('sigdbg', m.msg_id, '| name:', (sig.name || m.from_name || '').slice(0, 40), '| role:', (sig.role || '').slice(0, 40), '| company:', (sig.company || '').slice(0, 40), '| email:', sig.email || '-');
    if (target !== m.from_addr || (sig.name && m.from_name !== sig.name)) {
      db.prepare('UPDATE messages SET from_addr=?, from_name=? WHERE msg_id=?').run(target, sig.name || m.from_name, m.msg_id);
      changed++;
    }
  }
  const rawTargets = [...identities.keys()].filter(k => !SIGNATURE_CONTACT_FROM.includes(k));
  const hasMoved = rawTargets.length > 0;
  // outgoing To: addresses that still carry the raw sender -> every signature person
  for (const raw of SIGNATURE_CONTACT_FROM) {
    const outs = db.prepare('SELECT msg_id, to_addrs FROM messages WHERE user_sub=? AND lower(to_addrs) LIKE ?').all(sub, '%' + raw + '%');
    for (const m of outs) {
      let addrs; try { addrs = JSON.parse(m.to_addrs); } catch (e) { continue; }
      const next = [];
      for (const a of addrs) {
        if (String(a).toLowerCase() === raw) { if (hasMoved) for (const t of rawTargets) if (!next.includes(t)) next.push(t); else next.push(a); }
        else next.push(a);
      }
      if (next.join(',') !== addrs.join(',')) { db.prepare('UPDATE messages SET to_addrs=? WHERE msg_id=?').run(JSON.stringify(next), m.msg_id); changed++; }
    }
    // interaction participants: per-thread signer when known, else every signature person
    const ints = db.prepare('SELECT thread_id, participants FROM interactions WHERE user_sub=? AND participants LIKE ?').all(sub, '%' + raw + '%');
    for (const i of ints) {
      let parts; try { parts = JSON.parse(i.participants); } catch (e) { continue; }
      const signer = threadSigner.get(i.thread_id);
      const repl = signer ? [signer] : rawTargets;
      const next = [];
      for (const a of parts) {
        if (String(a).toLowerCase() === raw) { for (const t of repl) if (!next.includes(t)) next.push(t); }
        else next.push(a);
      }
      if (next.join(',') !== parts.join(',')) { db.prepare('UPDATE interactions SET participants=? WHERE user_sub=? AND thread_id=?').run(JSON.stringify(next), sub, i.thread_id); changed++; }
    }
  }
  // repair: contacts whose name is only a greeting word get a real name from
  // their own messages (From display name or signature), or fall back to email
  const greetRows = db.prepare('SELECT email, name FROM contacts WHERE user_sub=?').all(sub).filter(r => isGreetingName(r.name));
  for (const gr of greetRows) {
    const srcRow = db.prepare('SELECT from_name, body FROM messages WHERE user_sub=? AND from_addr=? AND (from_name IS NOT NULL AND from_name!=\'\') ORDER BY internal_date DESC LIMIT 5').all(sub, gr.email);
    let realName = '';
    for (const m of srcRow) {
      if (!isGreetingName(m.from_name)) { realName = m.from_name; break; }
      const sig = extractSignatureContact(m.body, '');
      if (sig.name && !isGreetingName(sig.name)) { realName = sig.name; break; }
    }
    if (realName) db.prepare('UPDATE contacts SET name=? WHERE user_sub=? AND email=?').run(realName, sub, gr.email);
  }
  // rebuild every signature identity fresh from the rewritten messages
  // (replace the row instead of adding to it, so counts stay exact)
  for (const target of identities.keys()) db.prepare('DELETE FROM contacts WHERE user_sub=? AND email=?').run(sub, target);
  for (const raw of new Set([...SIGNATURE_CONTACT_FROM, RAW_CANON])) db.prepare('DELETE FROM contacts WHERE user_sub=? AND email=?').run(sub, raw);
  for (const [target, idn] of identities) {
    const u = db.prepare('SELECT COUNT(*) n FROM messages WHERE user_sub=? AND from_addr=?').get(sub, target);
    const o = user ? db.prepare('SELECT COUNT(*) n FROM messages WHERE user_sub=? AND from_addr=? AND to_addrs LIKE ?').get(sub, user.email, '%' + target + '%') : { n: 0 };
    const last = db.prepare('SELECT MAX(internal_date) m FROM messages WHERE user_sub=? AND (from_addr=? OR (from_addr=? AND to_addrs LIKE ?))').get(sub, target, user ? user.email : '', '%' + target + '%');
    const first = db.prepare('SELECT MIN(internal_date) m FROM messages WHERE user_sub=? AND (from_addr=? OR (from_addr=? AND to_addrs LIKE ?))').get(sub, target, user ? user.email : '', '%' + target + '%');
    const threads = db.prepare('SELECT COUNT(*) n FROM interactions WHERE user_sub=? AND participants LIKE ?').get(sub, '%' + target + '%');
    const now = Date.now();
    db.prepare(`INSERT INTO contacts(user_sub,email,name,role,company,last_contact_at,first_seen_at,msgs_in,msgs_out,threads,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(user_sub,email) DO UPDATE SET
      name=CASE WHEN length(excluded.name)>0 THEN excluded.name ELSE contacts.name END,
      role=CASE WHEN length(excluded.role)>0 THEN excluded.role ELSE contacts.role END,
      company=CASE WHEN length(excluded.company)>0 THEN excluded.company ELSE contacts.company END,
      last_contact_at=MAX(contacts.last_contact_at,excluded.last_contact_at),
      first_seen_at=CASE WHEN contacts.first_seen_at=0 THEN excluded.first_seen_at ELSE MIN(contacts.first_seen_at,excluded.first_seen_at) END,
      msgs_in=contacts.msgs_in+excluded.msgs_in, msgs_out=contacts.msgs_out+excluded.msgs_out, threads=excluded.threads, updated=excluded.updated`)
      .run(sub, target, idn.name, idn.role, idn.company, last.m || now, first.m || now, u.n, o.n, threads.n, now);
    changed++;
  }
  console.log('signature contacts scan', sub, 'msgs', msgs.length, 'identities', [...identities.keys()].join(', '));
  return changed;
}
function needsAttentionMap(sub) {
  const wrote = userWroteSet(sub);
  const now = Date.now();
  const owes = new Set(), promised = new Set();
  const opens = db.prepare('SELECT participants FROM interactions WHERE user_sub=? AND direction=? AND last_date>?').all(sub, 'in', now - 30 * 86400e3);
  for (const o of opens) for (const e of JSON.parse(o.participants || '[]')) if (wrote.has(e)) owes.add(e);
  const nexts = db.prepare('SELECT participants FROM interactions WHERE user_sub=? AND ai_next IS NOT NULL AND ai_next!=\'\'').all(sub);
  for (const n of nexts) for (const e of JSON.parse(n.participants || '[]')) if (wrote.has(e)) promised.add(e);
  const map = new Map();
  for (const c of db.prepare('SELECT * FROM contacts WHERE user_sub=?').all(sub)) {
    if (!realContact(c, wrote)) continue;
    const overdue = c.last_contact_at && c.last_contact_at < now - 30 * 86400e3;
    if (overdue || owes.has(c.email) || promised.has(c.email)) map.set(c.email, overdue ? 'overdue' : owes.has(c.email) ? 'reply' : 'promise');
  }
  return map;
}

// ---------------- what to do next + key relationships ----------------
function asksDecision(inter) {
  if (!inter) return false;
  const text = [inter.subject, inter.ai_summary, inter.ai_next, inter.snippet].filter(Boolean).join(' \n ');
  if (/we need your decision|your decision (is|was) needed|please (confirm|decide)|awaiting your decision/i.test(text)) return true;
  if (!text.includes('?')) return false;
  return /(do|would|could|can|should|shall|will) (you|we|i)|your decision|let me know|what do you think|is that (ok|okay|fine)|confirm|approve|sign ?off|green light|go ahead|are you (ok|okay|fine|happy|sure)/i.test(text);
}
function draftFor(c, reason, inter, user) {
  const first = (c && c.name ? String(c.name).trim().split(/\s+/)[0] : 'there');
  const next = (inter && inter.ai_next) ? String(inter.ai_next).trim() : '';
  const subj = (inter && inter.subject) ? String(inter.subject).trim() : '';
  const topic = next || subj;
  const sign = (user && user.name) ? '\n\nBest,\n' + user.name : '\n\nBest,';
  let body;
  if (reason === 'reply') body = 'Thanks for your message \u2014 sorry for the slow reply.' + (topic ? '\n\n' + topic + '.' : '');
  else if (reason === 'promise') body = 'Just following up on what we discussed \u2014 I haven\'t forgotten my end.' + (topic ? '\n\n' + topic + '.' : '');
  else if (reason === 'overdue') body = 'It\'s been a while \u2014 how are things' + (c && c.company ? ' at ' + c.company : '') + '?' + (topic ? '\n\n' + topic + '.' : '\n\nWould love to catch up.');
  else if (reason === 'reconnect') body = 'It\'s been a while \u2014 how have you been' + (c && c.company ? ' at ' + c.company : '') + '?' + (topic ? '\n\n' + topic + '.' : '\n\nWould love to catch up.');
  else if (reason === 'followup') body = topic ? topic + '.' : 'Just checking in on our last conversation.';
  else body = topic ? topic + '.' : 'Quick hello \u2014 hope all is well.';
  return 'Hi ' + first + ',' + '\n\n' + body + sign;
}
function buildSteps(sub, user) {
  const now = Date.now();
  const wrote = userWroteSet(sub);
  const attn = needsAttentionMap(sub);
  const contacts = db.prepare('SELECT * FROM contacts WHERE user_sub=?').all(sub).filter(c => realContact(c, wrote));
  const cByEmail = new Map(contacts.map(c => [c.email, c]));
  // keep attention suggestions in sync with the shared rule: drop people who no longer qualify,
  // resurrect dismissed ones who still qualify (user may snooze them again later)
  const attnEmails = Array.from(attn.keys());
  if (attnEmails.length) {
    const ph = attnEmails.map(() => '?').join(',');
    db.prepare(`DELETE FROM suggestions WHERE user_sub=? AND kind='attention' AND contact_email NOT IN (${ph})`).run(sub, ...attnEmails);
    db.prepare(`UPDATE suggestions SET done=0 WHERE user_sub=? AND kind='attention' AND contact_email IN (${ph})`).run(sub, ...attnEmails);
  } else {
    db.prepare(`DELETE FROM suggestions WHERE user_sub=? AND kind='attention'`).run(sub);
  }
  for (const c of contacts) {
    if (!attn.has(c.email)) continue;
    const sig = crypto.createHash('sha1').update(sub + '|attention|' + c.email).digest('hex');
    db.prepare('INSERT OR IGNORE INTO suggestions(user_sub,contact_email,kind,text,created,sig) VALUES(?,?,?,?,?,?)')
      .run(sub, c.email, 'attention', 'Attention needed: ' + (c.name || c.email), now, sig);
  }
  const rows = db.prepare("SELECT * FROM suggestions WHERE user_sub=? AND done=0 AND kind IN ('attention','reconnect','followup','ai') AND (snoozed_until IS NULL OR snoozed_until=0 OR snoozed_until<?)").all(sub, now);
  const steps = [];
  for (const s of rows) {
    const c = s.contact_email ? cByEmail.get(s.contact_email) : null;
    const attnReason = c ? attn.get(c.email) : null;
    if (!attnReason) continue; // shared rule: only people who need you
    let title, reason, why;
    if (s.kind === 'attention' && c) {
      reason = attnReason || 'overdue';
      const nm = c.name || c.email;
      if (reason === 'reply') { title = 'Reply to ' + nm; why = 'You owe ' + nm + ' a reply from your recent exchange.'; }
      else if (reason === 'promise') { title = 'Follow up on your promise to ' + nm; why = 'Your last exchange mentioned a promise that is still open.'; }
      else { title = 'Reconnect with ' + nm; why = 'Last contact was ' + relDays(c.last_contact_at) + ' days ago.'; }
    } else {
      reason = s.kind || 'idea';
      title = s.text;
      why = reason === 'reconnect' ? 'Suggested because it has been a while since you last connected.' : reason === 'followup' ? 'Flagged by the AI summary of your conversations.' : 'A fresh idea generated from your network.';
    }
    let inter = null;
    if (c) inter = db.prepare('SELECT subject, ai_summary, ai_next, snippet FROM interactions WHERE user_sub=? AND participants LIKE ? ORDER BY last_date DESC LIMIT 1').get(sub, '%' + c.email + '%');
    const decision = c ? asksDecision(inter) : false;
    const tags = c ? (Array.isArray(c.tags) ? c.tags : JSON.parse(c.tags || '[]')) : [];
    let draft = draftFor(c, reason, inter, user);
    if (decision) draft = "Let's talk this through before we decide.\n\n" + draft;
    steps.push({
      id: s.id, key: Boolean(c && c.is_key), title, name: c ? (c.name || c.email) : (s.contact_email || ''), email: c ? c.email : s.contact_email,
      company: c ? (c.company || '') : '', category: c ? (c.rel_type || tags[0] || 'Network') : 'Network',
      why, decision, draft, reason, last_contact: c ? (c.last_contact_at || 0) : 0,
    });
  }
  const pri = { reply: 0, promise: 1, overdue: 2, reconnect: 3, followup: 4, idea: 5 };
  steps.sort((a, b) => (b.key ? 1 : 0) - (a.key ? 1 : 0) || ((pri[a.reason] ?? 9) - (pri[b.reason] ?? 9)) || (b.last_contact - a.last_contact));
  return steps.slice(0, 5);
}
function keyRelationshipsFor(sub) {
  const wrote = userWroteSet(sub);
  const attn = needsAttentionMap(sub);
  const now = Date.now();
  const rows = db.prepare('SELECT * FROM contacts WHERE user_sub=? AND is_key=1').all(sub).filter(c => realContact(c, wrote));
  const groups = new Map();
  for (const c of rows) {
    const cat = contactCategory(c);
    const status = attn.has(c.email) ? 'Needs you' : (c.last_contact_at && now - c.last_contact_at <= 14 * 86400e3 ? 'Steady' : 'Going quiet');
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push({ name: c.name || c.email, email: c.email, company: c.company || '', role: c.role || '', status, last_contact_at: c.last_contact_at, score: c.score || 50 });
  }
  for (const [, people] of groups) people.sort((a, b) => (b.status === 'Needs you' ? 1 : 0) - (a.status === 'Needs you' ? 1 : 0) || ((b.last_contact_at || 0) - (a.last_contact_at || 0)));
  return [...groups.entries()].map(([category, people]) => ({ category, people }));
}

const CATEGORIES = ['Client', 'Investor', 'Partner', 'Advisor', 'Vendor', 'Peer'];
const CAT_RE = {
  Client: /client|customer|account\b/i,
  Investor: /investor|invest|venture|ventures|\bvc\b|\bfund\b|capital|angel|portfolio|partners\b|principal|general partner|\bgp\b|\blp\b/i,
  Partner: /partner|partnership|alliance|reseller|channel/i,
  Advisor: /advisor|adviser|mentor|consult|coach|board member|board of|non-?exec/i,
  Vendor: /vendor|supplier|provider|contractor|agency|freelance/i,
};
// A category read straight from the sign-off block: the title and company a
// person writes under their own name is better evidence than anything inferred.
function categoryFromSignoff(c) {
  const role = String(c.sig_role || '');
  const company = String(c.sig_company || '');
  if (!role && !company) return null;
  // Title first: it states the relationship most directly.
  const roleHits = [];
  for (const [cat, re] of Object.entries(CAT_RE)) if (re.test(role)) roleHits.push(cat);
  if (roleHits.length === 1) return roleHits[0];
  if (roleHits.length > 1) return roleHits[0];
  for (const [cat, re] of Object.entries(CAT_RE)) if (re.test(company)) return cat;
  return null;
}
function contactCategory(c) {
  // 1. the user's own choice always wins
  if (c.user_category && CATEGORIES.includes(c.user_category)) return c.user_category;
  // 2. the email sign-off block (role + company they signed with)
  const fromSig = categoryFromSignoff(c);
  if (fromSig) return fromSig;
  // 3. AI relationship type, then any other text we hold
  const rel = String(c.rel_type || '');
  if (CATEGORIES.includes(rel)) return rel;
  const hay = [rel, String(c.role || ''), String(c.company || ''), String(c.ai_summary || ''), ...(JSON.parse(c.tags || '[]'))].filter(Boolean).join(' ');
  for (const [cat, re] of Object.entries(CAT_RE)) if (re.test(hay)) return cat;
  return 'Peer';
}
function contactImportance(c, now) {
  if (c.user_importance) return c.user_importance;
  if (c.is_key) return 'Key';
  return (c.last_contact_at && now - c.last_contact_at < 30 * 86400e3) ? 'Active' : 'Occasional';
}
function contactStatus(c, attn, now) {
  if (attn.has(c.email)) return 'Needs you';
  if (!c.last_contact_at || now - c.last_contact_at > 14 * 86400e3) return 'Going quiet';
  return 'Steady';
}
function topicsFor(sub, email) {
  const set = new Set();
  for (const i of db.prepare('SELECT ai_topics FROM interactions WHERE user_sub=? AND participants LIKE ?').all(sub, '%' + email + '%')) {
    for (const t of JSON.parse(i.ai_topics || '[]')) set.add(String(t).toLowerCase());
  }
  return [...set];
}
function contactNextStep(sub, c) {
  const i = db.prepare('SELECT ai_next, ai_summary FROM interactions WHERE user_sub=? AND participants LIKE ? ORDER BY last_date DESC LIMIT 1').get(sub, '%' + c.email + '%');
  if (i && i.ai_next) return { analyzed: true, next_step: String(i.ai_next) };
  const analyzed = Boolean(c.ai_profile_at || c.ai_summary || (i && (i.ai_summary || i.ai_next)));
  return { analyzed, next_step: '' };
}
// ---------------- contact analysis (profile page) ----------------
function messagesWithContact(sub, email) {
  return db.prepare(`SELECT msg_id, thread_id, internal_date, from_addr, from_name, subject, body, snippet FROM messages WHERE user_sub=? AND (from_addr=? OR instr(to_addrs, ?)) ORDER BY internal_date ASC`).all(sub, email, '"' + email + '"');
}
function realMessagesWithContact(sub, email) {
  const promoThreads = new Set(db.prepare('SELECT thread_id FROM interactions WHERE user_sub=?').all(sub).filter(i => isPromoInteraction(i)).map(i => i.thread_id));
  return messagesWithContact(sub, email).filter(m => !promoThreads.has(m.thread_id));
}
function latestThreadFor(sub, email) {
  const i = db.prepare('SELECT thread_id, subject FROM interactions WHERE user_sub=? AND participants LIKE ? ORDER BY last_date DESC LIMIT 1').get(sub, '%' + email + '%');
  return i ? i.thread_id : null;
}
function sentenceSummary(text, max = 3) {
  const t = String(text || '').trim();
  if (!t) return '';
  const parts = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  return parts.slice(0, max).join(' ').trim();
}
function monthlyEmails(messages, year) {
  const counts = new Array(12).fill(0);
  for (const m of messages) {
    const d = new Date(m.internal_date);
    if (d.getFullYear() === year) counts[d.getMonth()]++;
  }
  return counts;
}
function contactAnalysis(sub, user, c) {
  const now = Date.now();
  const attn = needsAttentionMap(sub);
  const msgs = realMessagesWithContact(sub, c.email);
  const year = new Date().getFullYear();
  const monthly = monthlyEmails(msgs, year);
  const reason = attn.get(c.email) || null;
  const latestTid = latestThreadFor(sub, c.email);
  const points = [];
  // outstanding: what the user owes
  if (reason === 'reply') {
    const t = db.prepare('SELECT thread_id, subject FROM interactions WHERE user_sub=? AND participants LIKE ? AND direction=? ORDER BY last_date DESC LIMIT 1').get(sub, '%' + c.email + '%', 'in');
    if (t) points.push({ kind: 'outstanding', label: 'Outstanding', text: 'You owe ' + (c.name || c.email) + ' a reply to \u201C' + t.subject + '\u201D.', thread_id: t.thread_id });
  } else if (reason === 'promise') {
    const t = db.prepare("SELECT thread_id, subject, ai_next FROM interactions WHERE user_sub=? AND participants LIKE ? AND ai_next IS NOT NULL AND ai_next!='' ORDER BY last_date DESC LIMIT 1").get(sub, '%' + c.email + '%');
    if (t && t.ai_next) points.push({ kind: 'outstanding', label: 'Outstanding', text: 'You said you would: ' + t.ai_next + '.', thread_id: t.thread_id });
  } else if (reason === 'overdue') {
    points.push({ kind: 'outstanding', label: 'Outstanding', text: 'It has been ' + relDays(c.last_contact_at) + ' days since you last connected.', thread_id: latestTid });
  }
  // changing: activity trend
  const cutoff = now - 90 * 86400e3;
  const recent = msgs.filter(m => m.internal_date >= cutoff).length;
  const prior = msgs.filter(m => m.internal_date < cutoff).length;
  const trendThread = msgs.length ? msgs[msgs.length - 1].thread_id : latestTid;
  if (trendThread) {
    const txt = recent > prior ? 'The relationship is becoming more active this quarter.' : (prior > recent ? 'The relationship is quieter than it used to be.' : 'The level of contact is holding steady.');
    points.push({ kind: 'changing', label: 'Changing', text: txt, thread_id: trendThread });
  }
  // why this importance
  const imp = contactImportance(c, now);
  const whyTid = msgs.length ? msgs[msgs.length - 1].thread_id : latestTid;
  if (whyTid) {
    const txt = imp === 'Key' ? 'Key because you marked this person.' : imp === 'Active' ? 'Active because you exchanged email in the last 30 days.' : 'Occasional because contact is infrequent or older than 30 days.';
    points.push({ kind: 'importance', label: 'Why ' + imp, text: txt, thread_id: whyTid });
  }
  return { email_count: msgs.length, monthly, points: points.filter(p => p.thread_id), latest_thread: latestTid };
}
function contactLoops(sub, c) {
  const now = Date.now();
  const loops = { owes: [], waiting: [], promises: [] };
  const rows = db.prepare('SELECT thread_id, subject, direction, last_date, ai_next FROM interactions WHERE user_sub=? AND participants LIKE ? ORDER BY last_date DESC').all(sub, '%' + c.email + '%').filter(i => !isPromoInteraction(i));
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.thread_id)) continue;
    seen.add(r.thread_id);
    if (r.direction === 'in' && now - r.last_date < 30 * 86400e3) loops.owes.push({ thread_id: r.thread_id, subject: r.subject, last_date: r.last_date });
    else if (r.direction === 'out' && now - r.last_date < 30 * 86400e3) {
      if (r.ai_next && String(r.ai_next).trim()) loops.promises.push({ thread_id: r.thread_id, subject: r.ai_next, last_date: r.last_date });
      else loops.waiting.push({ thread_id: r.thread_id, subject: r.subject, last_date: r.last_date });
    }
  }
  return loops;
}
function openSuggestionFor(sub, email) {
  return db.prepare("SELECT * FROM suggestions WHERE user_sub=? AND contact_email=? AND done=0 AND kind IN ('attention','reconnect','followup','ai') AND (snoozed_until IS NULL OR snoozed_until=0 OR snoozed_until<?) ORDER BY id DESC LIMIT 1").get(sub, email, Date.now()) || null;
}
function stepSentenceFor(sub, c) {
  const now = Date.now();
  const attn = needsAttentionMap(sub);
  const reason = attn.get(c.email) || null;
  const nm = c.name || c.email;
  if (!reason) return null; // shared rule: no suggested step unless the person actually needs you
  let sug = openSuggestionFor(sub, c.email);
  if (reason && !sug) {
    const sig = crypto.createHash('sha1').update(sub + '|attention|' + c.email).digest('hex');
    db.prepare('INSERT OR IGNORE INTO suggestions(user_sub,contact_email,kind,text,created,sig) VALUES(?,?,?,?,?,?)')
      .run(sub, c.email, 'attention', 'Attention needed: ' + (c.name || c.email), now, sig);
    sug = openSuggestionFor(sub, c.email);
  }
  if (reason === 'reply' && sug) return { reason: 'reply', sentence: 'Reply to ' + nm + ' \u2014 you owe them an answer from your recent exchange.', id: sug.id };
  if (reason === 'promise' && sug) return { reason: 'promise', sentence: 'Follow up on your promise to ' + nm + '.', id: sug.id };
  if (reason === 'overdue' && sug) return { reason: 'overdue', sentence: 'Reconnect with ' + nm + ' \u2014 it has been ' + relDays(c.last_contact_at) + ' days.', id: sug.id };
  if (sug) return { reason: sug.kind, sentence: String(sug.text || ''), id: sug.id };
  return null;
}

// ---------------- sync ----------------
const syncing = new Set();
function countStats(user) {
  const c = db.prepare('SELECT COUNT(*) n FROM contacts WHERE user_sub=?').get(user.google_sub);
  const i = db.prepare('SELECT COUNT(*) n FROM interactions WHERE user_sub=?').get(user.google_sub);
  const stale = db.prepare('SELECT COUNT(*) n FROM contacts WHERE user_sub=? AND last_contact_at<?').get(user.google_sub, Date.now() - 30 * 86400e3);
  const week = db.prepare('SELECT COUNT(*) n FROM interactions WHERE user_sub=? AND last_date>?').get(user.google_sub, Date.now() - 7 * 86400e3);
  return { contacts: c.n, interactions: i.n, stale: stale.n, thisWeek: week.n };
}
function processMessage(sub, user, full) {
  const h = headersOf(full);
  const dateMs = Number(full.internalDate || (h.date ? Date.parse(h.date) : Date.now()));
  const from = parseAddr(h.from);
  const tos = addrsFrom(h.to), ccs = addrsFrom(h.cc || '');
  const body = stripQuoted(bodyText(full.payload)) || (full.snippet || '');
  // NOTE: emails from the signature-sender address are stored with their raw
  // From address; applySignatureContacts() (run after every sync) reads the
  // signature and becomes the contact, so role/company are never lost.
  const subject = cleanSubject(h.subject);
  db.prepare('INSERT OR IGNORE INTO messages(msg_id,user_sub,thread_id,internal_date,from_addr,from_name,to_addrs,subject,body,snippet) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(full.id, sub, full.threadId, dateMs, from.email, from.name, JSON.stringify([...tos, ...ccs].map(x => x.email)), subject, body.slice(0, 4000), full.snippet || '');
  const others = [];
  if (from.email && from.email !== user.email) others.push({ email: from.email, name: from.name });
  for (const a of [...tos, ...ccs]) if (a.email && a.email !== user.email) others.push({ email: a.email, name: a.name });
  for (const o of others) {
    const dirIn = from.email === o.email;
    let nm = o.name || o.email;
    if (isGreetingName(o.name) && o.email !== user.email) {
      const sig = extractSignatureContact(body, '');
      if (sig.name && !isGreetingName(sig.name)) nm = sig.name;
    }
    const upd = db.prepare(`INSERT INTO contacts(user_sub,email,name,last_contact_at,first_seen_at,msgs_in,msgs_out,updated)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(user_sub,email) DO UPDATE SET
      name=CASE WHEN length(excluded.name)>length(contacts.name) THEN excluded.name ELSE contacts.name END,
      last_contact_at=MAX(contacts.last_contact_at,excluded.last_contact_at),
      first_seen_at=CASE WHEN contacts.first_seen_at=0 THEN excluded.first_seen_at ELSE MIN(contacts.first_seen_at,excluded.first_seen_at) END,
      msgs_in=contacts.msgs_in+excluded.msgs_in, msgs_out=contacts.msgs_out+excluded.msgs_out, updated=excluded.updated`);
    upd.run(sub, o.email, nm || o.email, dateMs, dateMs, dirIn ? 1 : 0, dirIn ? 0 : 1, Date.now());
  }
  // The sign-off block is the authority on who this person is. Read it from
  // every inbound message from a real person and store it verbatim.
  if (from.email && from.email !== user.email && !isNoReplyEmail(from.email, from.name)) {
    try {
      const sg = extractSignatureContact(body, from.name);
      const nm = (sg.name && !isGreetingName(sg.name)) ? sg.name : '';
      if (nm || sg.role || sg.company) {
        db.prepare(`UPDATE contacts SET
          sig_name=CASE WHEN length(?)>0 THEN ? ELSE sig_name END,
          sig_role=CASE WHEN length(?)>0 THEN ? ELSE sig_role END,
          sig_company=CASE WHEN length(?)>0 THEN ? ELSE sig_company END,
          sig_at=? WHERE user_sub=? AND email=?`)
          .run(nm, nm, sg.role || '', sg.role || '', sg.company || '', sg.company || '', dateMs, sub, from.email);
      }
    } catch (e) { console.warn('signoff read failed', full.id, e.message); }
  }
  const int = db.prepare('SELECT * FROM interactions WHERE user_sub=? AND thread_id=?').get(sub, full.threadId);
  const parts = JSON.stringify([...new Set([from.email, ...tos.map(x => x.email), ...ccs.map(x => x.email)].filter(Boolean))]);
  if (int) {
    db.prepare('UPDATE interactions SET subject=?, first_date=MIN(first_date,?), last_date=MAX(last_date,?), msg_count=msg_count+1, direction=?, participants=?, body=?, snippet=?, summarized_at=0, updated=? WHERE user_sub=? AND thread_id=?')
      .run(subject, dateMs, dateMs, from.email === user.email ? 'out' : 'in', parts, body, full.snippet || '', Date.now(), sub, full.threadId);
  } else {
    db.prepare('INSERT INTO interactions(user_sub,thread_id,subject,first_date,last_date,msg_count,direction,participants,body,snippet,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(sub, full.threadId, subject, dateMs, dateMs, 1, from.email === user.email ? 'out' : 'in', parts, body, full.snippet || '', Date.now());
  }
  return true;
}
async function syncUser(sub, trigger, opts = {}) {
  if (syncing.has(sub)) return { started: false, trigger };
  syncing.add(sub);
  const t0 = Date.now();
  try {
    const user = db.prepare('SELECT * FROM users WHERE google_sub=?').get(sub);
    if (!user) throw new Error('user not found');
    let newMsgs = 0, newThreads = 0, pageToken = '', budget = 300;
    let q = 'in:anywhere -in:spam -in:trash';
    while (!opts.sigOnly && budget > 0) {
      const params = new URLSearchParams({ q, maxResults: '100' });
      if (pageToken) params.set('pageToken', pageToken);
      const list = await gmailFetch(sub, `/gmail/v1/users/me/messages?${params.toString()}`);
      const batch = list.messages || [];
      if (!batch.length) break;
      let stop = false;
      for (const m of batch) {
        if (db.prepare('SELECT 1 FROM messages WHERE msg_id=?').get(m.id)) { stop = true; break; }
        try {
          const full = await gmailFetch(sub, `/gmail/v1/users/me/messages/${m.id}?format=full`);
          processMessage(sub, user, full);
          newMsgs++; budget--;
          if (newMsgs % 50 === 0) console.log('sync', sub, 'progress', newMsgs);
        } catch (e) { console.warn('skip msg', m.id, e.message); }
      }
      if (stop) break;
      pageToken = list.nextPageToken || '';
      if (!pageToken) break;
    }
    // targeted backfill: every email from the signature-sender address, even old ones
    try {
      const sigQ = SIGNATURE_CONTACT_FROM.map(a => 'from:' + a).join(' OR ');
      let pt = '', sb = 100, stored = 0;
      while (sb > 0) {
        const params = new URLSearchParams({ q: sigQ, maxResults: '100' });
        if (pt) params.set('pageToken', pt);
        const list = await gmailFetch(sub, `/gmail/v1/users/me/messages?${params.toString()}`);
        const batch = list.messages || [];
        if (!batch.length) break;
        for (const m of batch) {
          if (db.prepare('SELECT 1 FROM messages WHERE msg_id=?').get(m.id)) { stored++; continue; }
          try {
            const full = await gmailFetch(sub, `/gmail/v1/users/me/messages/${m.id}?format=full`);
            processMessage(sub, user, full);
            newMsgs++; sb--;
          } catch (e) { console.warn('backfill skip', m.id, e.message); }
        }
        pt = list.nextPageToken || '';
        if (!pt) break;
      }
      if (stored || newMsgs) console.log('signature backfill', sub, 'stored', newMsgs, 'already', stored);
    } catch (e) { console.warn('signature backfill failed', sub, e.message); }
    const t1 = Date.now();
    console.log('sync fetched', newMsgs, 'messages in', ((t1 - t0) / 1000).toFixed(1), 's');
    db.prepare(`UPDATE contacts SET threads=(SELECT COUNT(*) FROM interactions i WHERE i.user_sub=contacts.user_sub AND i.participants LIKE '%'||contacts.email||'%') WHERE user_sub=?`).run(sub);
    await summarizePending(sub);
    try { await applySignatureContacts(sub); } catch (e) { console.warn('signature contacts failed', sub, e.message); }
    db.prepare('UPDATE users SET last_sync=?, sync_error=NULL WHERE google_sub=?').run(Date.now(), sub);
    db.prepare("DELETE FROM kv WHERE k=?").run('brief_' + sub);
    try { backfillSignoffs(sub); } catch (e) { console.warn('signoff backfill failed', sub, e.message); }
    await analyzeContacts(sub);
    const st = countStats(user);
    console.log('sync done', sub, JSON.stringify(st));
    return { started: true, newMsgs, newThreads, ...st, trigger };
  } catch (e) {
    console.error('sync failed', sub, e.message);
    db.prepare('UPDATE users SET sync_error=? WHERE google_sub=?').run(String(e.message || e).slice(0, 300), sub);
    return { started: true, error: String(e.message || e) };
  } finally { syncing.delete(sub); }
}
// Read the sign-off block of every stored inbound message and fill in
// sig_name / sig_role / sig_company for contacts that have none yet.
function backfillSignoffs(sub) {
  const user = db.prepare('SELECT * FROM users WHERE google_sub=?').get(sub);
  if (!user) return 0;
  const rows = db.prepare('SELECT msg_id, from_addr, from_name, body, internal_date FROM messages WHERE user_sub=? AND from_addr!=? ORDER BY internal_date ASC').all(sub, user.email);
  let n = 0;
  for (const m of rows) {
    if (!m.from_addr || isNoReplyEmail(m.from_addr, m.from_name)) continue;
    let sg;
    try { sg = extractSignatureContact(m.body, m.from_name); } catch (e) { continue; }
    const nm = (sg.name && !isGreetingName(sg.name)) ? sg.name : '';
    if (!nm && !sg.role && !sg.company) continue;
    const res = db.prepare(`UPDATE contacts SET
      sig_name=CASE WHEN length(?)>0 THEN ? ELSE sig_name END,
      sig_role=CASE WHEN length(?)>0 THEN ? ELSE sig_role END,
      sig_company=CASE WHEN length(?)>0 THEN ? ELSE sig_company END,
      sig_at=? WHERE user_sub=? AND email=?`)
      .run(nm, nm, sg.role || '', sg.role || '', sg.company || '', sg.company || '', m.internal_date, sub, m.from_addr);
    if (res.changes) n++;
  }
  const filled = db.prepare('SELECT COUNT(*) n FROM contacts WHERE user_sub=? AND (sig_name IS NOT NULL OR sig_role IS NOT NULL OR sig_company IS NOT NULL)').get(sub);
  console.log('signoff backfill', sub, 'messages read', rows.length, 'contacts with a sign-off', filled.n);
  return n;
}
function startSync(sub, trigger) { _realPeopleCache.delete(sub); if (!syncing.has(sub)) syncUser(sub, trigger).catch(e => console.error('sync async', e.message)); }
async function gmailProfile(sub) {
  const r = await gmailFetch(sub, '/gmail/v1/users/me/profile');
  return r;
}
async function gmailHistory(sub, startHistoryId, pageToken) {
  const params = new URLSearchParams({ startHistoryId: String(startHistoryId), maxResults: '500' });
  params.append('historyTypes', 'messageAdded');
  params.append('historyTypes', 'messageDeleted');
  if (pageToken) params.set('pageToken', pageToken);
  return gmailFetch(sub, '/gmail/v1/users/me/history?' + params.toString());
}
async function watchUser(sub, trigger) {
  if (syncing.has(sub)) return { started: false, trigger };
  const user = db.prepare('SELECT * FROM users WHERE google_sub=?').get(sub);
  if (!user) return { started: false, error: 'user not found' };
  syncing.add(sub);
  const t0 = Date.now();
  try {
    const prof = await gmailProfile(sub);
    const histId = String(prof.historyId || '');
    const prev = String(user.history_id || '');
    let newMsgs = 0;
    if (prev && prev !== histId) {
      let pt = '';
      let pages = 0;
      do {
        const hist = await gmailHistory(sub, prev, pt);
        for (const ev of (hist.history || [])) {
          for (const m of (ev.messagesAdded || [])) {
            const id = m.message && m.message.id;
            if (!id) continue;
            if (db.prepare('SELECT 1 FROM messages WHERE msg_id=?').get(id)) continue;
            try {
              const full = await gmailFetch(sub, '/gmail/v1/users/me/messages/' + id + '?format=full');
              processMessage(sub, user, full);
              newMsgs++;
            } catch (e) { console.warn('watch skip', id, e.message); }
          }
          for (const m of (ev.messagesDeleted || [])) {
            const id = m.message && m.message.id;
            if (!id) continue;
            const row = db.prepare('SELECT from_addr, thread_id FROM messages WHERE msg_id=?').get(id);
            db.prepare('DELETE FROM messages WHERE msg_id=?').run(id);
            if (row) {
              const rem = db.prepare('SELECT COUNT(*) n FROM messages WHERE user_sub=? AND thread_id=?').get(sub, row.thread_id);
              if (rem && rem.n === 0) db.prepare('DELETE FROM interactions WHERE user_sub=? AND thread_id=?').run(sub, row.thread_id);
            }
          }
        }
        pt = hist.nextPageToken || '';
        pages++;
        if (pages > 10) break;
      } while (pt);
    }
    db.prepare('UPDATE users SET history_id=?, last_sync=? WHERE google_sub=?').run(histId, Date.now(), sub);
    if (newMsgs > 0) {
      db.prepare("DELETE FROM kv WHERE k=?").run('brief_' + sub);
      try { await summarizePending(sub); } catch (e) { console.warn('watch summarize failed', sub, e.message); }
      try { backfillSignoffs(sub); } catch (e) { console.warn('watch signoff failed', sub, e.message); }
      try { await analyzeContacts(sub); } catch (e) { console.warn('watch analyze failed', sub, e.message); }
      console.log('watch', sub, 'new', newMsgs, 'history', prev, '->', histId);
    }
    return { started: true, newMsgs, trigger, elapsed: Date.now() - t0 };
  } catch (e) {
    console.error('watch failed', sub, e.message);
    // a 404 means the stored history cursor is too old; drop it so the next
    // pass re-reads from the current mailbox state instead of failing forever
    if (/Gmail 404/.test(String(e.message || ''))) db.prepare('UPDATE users SET history_id=NULL WHERE google_sub=?').run(sub);
    db.prepare('UPDATE users SET sync_error=? WHERE google_sub=?').run(String(e.message || e).slice(0, 300), sub);
    return { started: true, error: String(e.message || e) };
  } finally { syncing.delete(sub); }
}
function startWatch(sub, trigger) { _realPeopleCache.delete(sub); if (!syncing.has(sub)) watchUser(sub, trigger).catch(e => console.error('watch async', e.message)); }
// continuous watch: every 90s check Gmail history for changes and ingest them;
// a full resync only runs if a user has been stale for 24h (rare safety net)
setInterval(() => {
  const users = db.prepare('SELECT google_sub FROM users').all();
  for (const u of users) {
    const row = db.prepare('SELECT last_sync FROM users WHERE google_sub=?').get(u.google_sub);
    if (!row || Date.now() - (row.last_sync || 0) > 24 * 3600e3) startSync(u.google_sub, 'schedule');
    else startWatch(u.google_sub, 'watch');
  }
}, 90e3);

async function analyzeContacts(sub) {
  if (!aiReady()) return;
  const user = db.prepare('SELECT * FROM users WHERE google_sub=?').get(sub);
  if (!user) return;
  const wrote = userWroteSet(sub);
  const people = realPeopleSet(sub);
  const rows = db.prepare('SELECT * FROM contacts WHERE user_sub=? ORDER BY last_contact_at DESC').all(sub)
    .filter(c => realContact(c, wrote, people))
    .slice(0, 12);
  let done = 0;
  for (const c of rows) {
    try {
      const hist = db.prepare('SELECT thread_id, subject, ai_summary, ai_topics, ai_next, snippet, last_date, direction FROM interactions WHERE user_sub=? AND participants LIKE ? ORDER BY last_date DESC LIMIT 12').all(sub, '%' + c.email + '%').filter(i => !isPromoInteraction(i));
      if (!hist.length) continue;
      const now = Date.now();
      if (!c.ai_profile_at || now - c.ai_profile_at > 7 * 86400e3) {
        const p = await contactProfile(user, c, hist);
        const keep = (prev, next) => (next && String(next).trim()) ? next : prev;
        db.prepare('UPDATE contacts SET company=?, role=?, rel_type=?, ai_summary=?, tags=?, ai_profile_at=? WHERE user_sub=? AND email=?').run(keep(c.company, p.company), keep(c.role, p.role), keep(c.rel_type, p.rel_type), keep(c.ai_summary, p.summary), JSON.stringify(Array.isArray(p.tags) && p.tags.length ? p.tags : []), now, sub, c.email);
        done++;
      }
      if (!c.ai_insight_at || now - c.ai_insight_at > 7 * 86400e3) {
        const ins = await relationshipInsight(user, c);
        db.prepare('UPDATE contacts SET ai_insight=?, ai_insight_at=? WHERE user_sub=? AND email=?').run(JSON.stringify(ins), now, sub, c.email);
        done++;
      }
    } catch (e) { console.warn('auto analyze failed', c.email, e.message); }
  }
  console.log('auto analyze done', sub, 'updates', done);
}

// ---------------- AI analysis ----------------
async function summarizePending(sub) {
  if (!aiReady()) return;
  const sys = 'You summarize email threads for a personal CRM. Return ONLY JSON: {"items":[{"thread_id":"<exact id>","summary":"one or two sentences: what was discussed and any decision","topics":["<3-6 short topic tags>"],"next_action":"<one concrete follow-up owed by anyone, or null>"}]}. If a thread has no meaningful content use summary:"Brief exchange." and topics:[].';
  let total = 0;
  for (let batch = 0; batch < 5; batch++) {
    const rows = db.prepare('SELECT thread_id, subject, body, last_date, participants FROM interactions WHERE user_sub=? AND summarized_at=0 ORDER BY last_date DESC LIMIT 8').all(sub);
    if (!rows.length) break;
    const payload = rows.map(r => ({ thread_id: r.thread_id, subject: r.subject, body: (r.body || '').slice(0, 1200), date: new Date(r.last_date).toISOString().slice(0, 10) }));
    try {
      const j = await aiJSON(sys, JSON.stringify(payload));
      const items = Array.isArray(j) ? j : j.items;
      for (const it of (items || [])) {
        if (!it || !it.thread_id) continue;
        const row = rows.find(r => r.thread_id === it.thread_id);
        if (!row) continue;
        db.prepare('UPDATE interactions SET ai_summary=?, ai_topics=?, ai_next=?, summarized_at=? WHERE user_sub=? AND thread_id=?')
          .run(String(it.summary || '').slice(0, 600), JSON.stringify(it.topics || []), it.next_action ? String(it.next_action).slice(0, 400) : null, Date.now(), sub, it.thread_id);
      }
      total += items.length;
    } catch (e) { console.warn('AI summarize failed', sub, e.message); break; }
  }
  if (total) console.log('AI summarized', total, 'threads for', sub);
}
async function contactProfile(user, contact, interactions) {
  const sample = interactions.slice(0, 12).map(i => ({ date: new Date(i.last_date).toISOString().slice(0, 10), subject: i.subject, summary: i.ai_summary || i.snippet || '', topics: i.ai_topics ? JSON.parse(i.ai_topics) : [] }));
  const sys = 'You build contact profiles for a personal CRM from email history. The signoff block (the title and company the person writes under their own name at the end of their emails) is the STRONGEST evidence of who they are and what the relationship is: when a signoff is given, take its role and company as fact and base rel_type on them. Return ONLY JSON: {"company":"company or organization, or null","role":"their role/title, or null","rel_type":"one of client | vendor | partner | colleague | mentor | investor | friend | recruiter | other","summary":"2-3 sentences: who they are and the nature of the relationship","tags":["<3-6 short tags>"]}. Be conservative; use null when unknown.';
  const signoff = (contact.sig_name || contact.sig_role || contact.sig_company)
    ? { name: contact.sig_name || '', role: contact.sig_role || '', company: contact.sig_company || '' } : null;
  const j = await aiJSON(sys, JSON.stringify({ name: contact.sig_name || contact.name, email: contact.email, signoff, interactions: sample }));
  // never let the model contradict what the person signed with
  if (signoff && signoff.role) j.role = signoff.role;
  if (signoff && signoff.company) j.company = signoff.company;
  return j;
}
async function relationshipInsight(user, contact) {
  const hist = db.prepare('SELECT subject, ai_summary, ai_topics, last_date, direction FROM interactions WHERE user_sub=? AND participants LIKE ? ORDER BY last_date DESC LIMIT 10').all(user.google_sub, `%${contact.email}%`).filter(i => !isPromoInteraction(i));
  const sys = 'You are a relationship analyst for a personal CRM. From the email history, return ONLY JSON: {"health":"one sentence on the current state of the relationship","strengths":["..."],"risks":["..."],"next_step":"one concrete, natural way to stay connected, or null","score_delta":<integer -10..10 adjusting the base score>}. Be specific and human.';
  const j = await aiJSON(sys, JSON.stringify({ name: contact.name, email: contact.email, last_contact_days: relDays(contact.last_contact_at), history: hist.map(h => ({ date: new Date(h.last_date).toISOString().slice(0, 10), subject: h.subject, summary: h.ai_summary || '', direction: h.direction })) }));
  return j;
}
function scoreContact(c) {
  let s = 0;
  if (c.last_contact_at) { const d = relDays(c.last_contact_at); s += d <= 7 ? 38 : d <= 30 ? 30 : d <= 90 ? 18 : 8; }
  s += Math.min(25, (c.msgs_in + c.msgs_out) / 2);
  if (c.msgs_in > 0 && c.msgs_out > 0) s += 15;
  s += Math.min(12, c.threads * 2);
  return Math.max(5, Math.min(98, Math.round(s)));
}
function computeScores(sub) {
  const rows = db.prepare('SELECT * FROM contacts WHERE user_sub=?').all(sub);
  for (const c of rows) {
    const s = scoreContact(c);
    db.prepare('UPDATE contacts SET score=? WHERE user_sub=? AND email=?').run(s, sub, c.email);
  }
  return rows.length;
}
async function dashboardBrief(user) {
  const wrote = userWroteSet(user.google_sub);
  const attn = needsAttentionMap(user.google_sub);
  const attnRows = db.prepare('SELECT name,email,last_contact_at,company,rel_type FROM contacts WHERE user_sub=?').all(user.google_sub)
    .filter(c => attn.has(c.email)).sort((a, b) => (a.last_contact_at || 0) - (b.last_contact_at || 0)).slice(0, 12);
  const recent = realInteractions(user.google_sub, wrote).sort((a, b) => b.last_date - a.last_date).slice(0, 8)
    .map(r => ({ subject: r.subject, summary: r.ai_summary || '' }));
  if (!aiReady()) return 'AI analysis is not configured.';
  const sys = 'You are a network intelligence analyst. Write 3-4 concise, warm sentences (no headings, no bullets, no markdown) for a personal CRM dashboard: what is happening in the person\'s professional network right now, who needs attention (only ever people from the needs_attention list, named by their real name), and one gentle suggested priority. Never invent names or people; only use what is provided.';
  const j = await callAI(sys, JSON.stringify({ needs_attention: attnRows.map(s => ({ name: s.name || s.email, email: s.email, company: s.company, rel_type: s.rel_type, last_contact_days: relDays(s.last_contact_at) })), recent }), 2);
  return String(j).replace(/^```|```$/g, '').trim();
}

// ---------------- HTTP ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function send(res, code, body, type = 'text/plain; charset=utf-8') { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); }
function readBody(req) { return new Promise((res, rej) => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) { rej(new Error('too big')); req.destroy(); } }); req.on('end', () => res(b)); req.on('error', rej); }); }
function html() { return fs.readFileSync(path.join(__dirname, 'public', 'index.html')); }
function b64url(s) { return Buffer.from(s).toString('base64url'); }
function unb64url(s) { try { return Buffer.from(s, 'base64url').toString('utf8'); } catch (e) { return ''; } }

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/' || u.pathname === '/index.html') return send(res, 200, html(), 'text/html; charset=utf-8');
    if (u.pathname === '/app.js') return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'app.js')), MIME['.js']);
    if (u.pathname === '/styles.css') return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'styles.css')), MIME['.css']);

    if (u.pathname === '/api/state' && req.method === 'GET') {
      const user = sessionUser(req);
      if (user && Date.now() - (user.last_sync || 0) > 5 * 60e3) startWatch(user.google_sub, 'onopen');
      return send(res, 200, JSON.stringify({ oauthConfigured: oauthConfigured(), aiReady: aiReady(), user, syncing: user ? syncing.has(user.google_sub) : false, now: Date.now() }));
    }
    if (u.pathname === '/api/auth/url' && req.method === 'GET') {
      if (!oauthConfigured()) return send(res, 400, JSON.stringify({ error: 'Google login is not configured yet.' }));
      const st = crypto.randomBytes(16).toString('hex');
      const state = b64url(JSON.stringify({ dest: 'decorum', s: st }));
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': `${STATE_COOKIE}=${st}; Path=/; HttpOnly; ${COOKIE_SECURE ? 'Secure; ' : ''}SameSite=Lax; Max-Age=3600` });
      return res.end(JSON.stringify({ url: authUrl(state) }));
    }
    if (u.pathname === '/api/auth/google' && req.method === 'GET') {
      if (!oauthConfigured()) return send(res, 400, JSON.stringify({ error: 'Google login is not configured yet.' }));
      const s = crypto.randomBytes(16).toString('hex');
      const state = b64url(JSON.stringify({ dest: 'decorum', s }));
      res.writeHead(302, { location: authUrl(state), 'set-cookie': `${STATE_COOKIE}=${s}; Path=/; HttpOnly; ${COOKIE_SECURE ? 'Secure; ' : ''}SameSite=Lax; Max-Age=3600` }); return res.end();
    }
    if (u.pathname === '/api/auth/callback' && req.method === 'GET') {
      console.log('callback hit', 'code=', Boolean(u.searchParams.get('code')), 'error=', u.searchParams.get('error') || '-');
      if (u.searchParams.get('error')) { res.writeHead(302, { location: '/?login_error=' + encodeURIComponent(u.searchParams.get('error')) }); return res.end(); }
      const code = u.searchParams.get('code');
      if (!code) { res.writeHead(302, { location: '/?login_error=missing_code' }); return res.end(); }
      const raw = u.searchParams.get('state') || '';
      let csrf = '';
      try { const st = JSON.parse(unb64url(raw)); if (st && st.s) csrf = st.s; } catch (e) {}
      const saved = getCookie(req, STATE_COOKIE);
      if (!csrf || !saved || csrf !== saved) { res.writeHead(302, { location: '/?login_error=state_mismatch' }); return res.end(); }
      let info;
      try { info = await exchangeCode(code); }
      catch (e) { console.error('login failed', e.message); res.writeHead(302, { location: '/?login_error=' + encodeURIComponent('token_exchange') }); return res.end(); }
      const token = crypto.randomBytes(24).toString('hex');
      db.prepare('INSERT INTO sessions(token,google_sub,created) VALUES(?,?,?)').run(token, info.sub, Date.now());
      console.log('login ok for', info.email);
      startSync(info.sub, 'login');
      res.writeHead(302, { location: '/', 'set-cookie': [sessionCookie(token), `${STATE_COOKIE}=; Path=/; Max-Age=0`] }); return res.end();
    }
    if (u.pathname === '/api/auth/logout' && req.method === 'POST') {
      const t = getCookie(req, SESSION_COOKIE);
      if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(t);
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; ${COOKIE_SECURE ? 'Secure; ' : ''}SameSite=Lax; Max-Age=0` });
      return res.end(JSON.stringify({ ok: true }));
    }
    const user = sessionUser(req);
    if (!user && u.pathname.startsWith('/api/')) return send(res, 401, JSON.stringify({ error: 'Not signed in.' }));

    if (u.pathname === '/api/sync' && req.method === 'POST') {
      if (syncing.has(user.google_sub)) return send(res, 200, JSON.stringify({ started: false, syncing: true }));
      const out = await syncUser(user.google_sub, 'manual');
      return send(res, 200, JSON.stringify(out));
    }
    if (u.pathname === '/api/dashboard' && req.method === 'GET') {
      computeScores(user.google_sub);
      const wrote = userWroteSet(user.google_sub);
      const attn = needsAttentionMap(user.google_sub);
      const real = realInteractions(user.google_sub, wrote);
      const now = Date.now();
      const realContacts = db.prepare('SELECT * FROM contacts WHERE user_sub=?').all(user.google_sub).filter(c => realContact(c, wrote));
      const steps = buildSteps(user.google_sub, user);
      const keyRelationships = keyRelationshipsFor(user.google_sub);
      const st = { contacts: realContacts.length, interactions: real.length, stale: attn.size, thisWeek: real.filter(i => i.last_date > now - 7 * 86400e3).length };
      const staleRows = db.prepare('SELECT * FROM contacts WHERE user_sub=?').all(user.google_sub)
        .filter(c => attn.has(c.email))
        .sort((a, b) => (a.last_contact_at || 0) - (b.last_contact_at || 0))
        .map(c => ({ ...decorate(c), needs_attention: true, needs_reason: attn.get(c.email) }));
      let brief = null;
      let briefError = null;
      const cached = u.searchParams.get('brief') === 'refresh' ? null : db.prepare('SELECT v FROM kv WHERE k=?').get('brief_' + user.google_sub);
      if (cached && Date.now() - Number(cached.v.split('|')[0]) < 10 * 60e3) brief = cached.v.split('|')[1];
      else if (aiReady()) {
        try { brief = await dashboardBrief(user); db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run('brief_' + user.google_sub, Date.now() + '|' + brief); }
        catch (e) { console.warn('brief failed', e.message); briefError = String(e.message || e).slice(0, 200); }
      }
      return send(res, 200, JSON.stringify({ stats: st, brief, briefError, stale: staleRows, steps, keyRelationships, syncing: syncing.has(user.google_sub), aiReady: aiReady() }));
    }
    if (u.pathname === '/api/conversations' && req.method === 'GET') {
      const wroteV = userWroteSet(user.google_sub);
      const realV = realInteractions(user.google_sub, wroteV);
      const q = (u.searchParams.get('q') || '').trim().toLowerCase();
      const list = realV.slice().sort((a, b) => b.last_date - a.last_date).slice(0, 40)
        .filter(i => !q || String(i.subject + ' ' + (i.ai_summary || '')).toLowerCase().includes(q));
      return send(res, 200, JSON.stringify(list.map(i => ({ thread_id: i.thread_id, subject: i.subject, summary: i.ai_summary, topics: JSON.parse(i.ai_topics || '[]'), last_date: i.last_date, direction: i.direction, participants: JSON.parse(i.participants || '[]'), msg_count: i.msg_count }))));
    }
    if (u.pathname === '/api/contacts' && req.method === 'GET') {
      computeScores(user.google_sub);
      const wroteC = userWroteSet(user.google_sub);
      const q = (u.searchParams.get('q') || '').trim().toLowerCase();
      const rows = db.prepare('SELECT * FROM contacts WHERE user_sub=? ORDER BY last_contact_at DESC').all(user.google_sub);
      const attnC = needsAttentionMap(user.google_sub);
      const now = Date.now();
      const topicsCache = new Map();
      const topicSet = email => { if (!topicsCache.has(email)) topicsCache.set(email, topicsFor(user.google_sub, email)); return topicsCache.get(email); };
      let out = rows.filter(c => realContact(c, wroteC)).map(c => {
        const meta = { ...decorate(c), needs_attention: Boolean(attnC.get(c.email)), needs_reason: attnC.get(c.email) || null,
          category: contactCategory(c), importance: contactImportance(c, now), status: contactStatus(c, attnC, now) };
        const ns = contactNextStep(user.google_sub, c);
        meta.analyzed = ns.analyzed; meta.next_step = ns.next_step;
        return meta;
      });
      if (q) out = out.filter(r => {
        const hay = [r.name, r.email, r.company, r.role, r.rel_type, r.ai_summary, ...topicSet(r.email)].join(' ').toLowerCase();
        return hay.includes(q);
      });
      const impRank = { Key: 0, Active: 1, Occasional: 2 };
      out.sort((a, b) => (impRank[a.importance] - impRank[b.importance]) || ((a.status === 'Needs you' ? 0 : 1) - (b.status === 'Needs you' ? 0 : 1)) || ((b.last_contact_at || 0) - (a.last_contact_at || 0)));
      return send(res, 200, JSON.stringify(out));
    }
    if (u.pathname === '/api/contacts/key' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req));
      const email = (b.email || '').toLowerCase();
      const kc = db.prepare('SELECT * FROM contacts WHERE user_sub=? AND email=?').get(user.google_sub, email);
      if (!kc) return send(res, 404, JSON.stringify({ error: 'Contact not found.' }));
      const nv = kc.is_key ? 0 : 1;
      db.prepare('UPDATE contacts SET is_key=? WHERE user_sub=? AND email=?').run(nv, user.google_sub, email);
      return send(res, 200, JSON.stringify({ ok: true, is_key: nv }));
    }
    if (u.pathname === '/api/contacts/prefs' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req));
      const email = (b.email || '').toLowerCase();
      const pc = db.prepare('SELECT * FROM contacts WHERE user_sub=? AND email=?').get(user.google_sub, email);
      if (!pc) return send(res, 404, JSON.stringify({ error: 'Contact not found.' }));
      const sets = [];
      if ('category' in b) { pc.user_category = b.category || null; sets.push('user_category=?'); }
      if ('importance' in b) { pc.user_importance = b.importance || null; sets.push('user_importance=?'); if (b.importance === 'Key') { pc.is_key = 1; sets.push('is_key=1'); } else if (b.importance) { pc.is_key = 0; sets.push('is_key=0'); } }
      if ('frequency' in b) { pc.user_frequency = b.frequency || null; sets.push('user_frequency=?'); }
      if (sets.length) db.prepare(`UPDATE contacts SET ${sets.join(',')}, updated=? WHERE user_sub=? AND email=?`).run(pc.user_category || null, pc.user_importance || null, pc.user_frequency || null, Date.now(), user.google_sub, email);
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (u.pathname === '/api/contacts/notes' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req));
      const email = (b.email || '').toLowerCase();
      const nc = db.prepare('SELECT * FROM contacts WHERE user_sub=? AND email=?').get(user.google_sub, email);
      if (!nc) return send(res, 404, JSON.stringify({ error: 'Contact not found.' }));
      db.prepare('UPDATE contacts SET notes=?, updated=? WHERE user_sub=? AND email=?').run(String(b.notes || '').slice(0, 4000), Date.now(), user.google_sub, email);
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (u.pathname === '/api/thread' && req.method === 'GET') {
      const tid = (u.searchParams.get('thread_id') || '').trim();
      if (!tid) return send(res, 400, JSON.stringify({ error: 'Missing thread_id.' }));
      const owned = db.prepare('SELECT 1 FROM interactions WHERE user_sub=? AND thread_id=?').get(user.google_sub, tid);
      if (!owned) return send(res, 404, JSON.stringify({ error: 'Thread not found.' }));
      const msgs = db.prepare('SELECT msg_id, from_addr, from_name, internal_date, subject, body, snippet FROM messages WHERE user_sub=? AND thread_id=? ORDER BY internal_date ASC').all(user.google_sub, tid);
      const int = db.prepare('SELECT subject, participants FROM interactions WHERE user_sub=? AND thread_id=?').get(user.google_sub, tid);
      return send(res, 200, JSON.stringify({ thread_id: tid, subject: int ? int.subject : '', participants: int ? JSON.parse(int.participants || '[]') : [], messages: msgs }));
    }
    if (u.pathname === '/api/contacts/by-email' && req.method === 'GET') {
      const email = (u.searchParams.get('email') || '').toLowerCase();
      const c = db.prepare('SELECT * FROM contacts WHERE user_sub=? AND email=?').get(user.google_sub, email);
      if (!c) return send(res, 404, JSON.stringify({ error: 'Contact not found.' }));
      const attnB = needsAttentionMap(user.google_sub);
      const nowB = Date.now();
      const nsB = contactNextStep(user.google_sub, c);
      return send(res, 200, JSON.stringify({ ...decorate(c), needs_attention: Boolean(attnB.get(c.email)), needs_reason: attnB.get(c.email) || null, category: contactCategory(c), importance: contactImportance(c, nowB), status: contactStatus(c, attnB, nowB), analyzed: nsB.analyzed, next_step: nsB.next_step }));
    }
    if (u.pathname === '/api/contacts/detail' && req.method === 'GET') {
      const email = (u.searchParams.get('email') || '').toLowerCase();
      const c = db.prepare('SELECT * FROM contacts WHERE user_sub=? AND email=?').get(user.google_sub, email);
      if (!c) return send(res, 404, JSON.stringify({ error: 'Contact not found.' }));
      const hist = db.prepare('SELECT * FROM interactions WHERE user_sub=? AND participants LIKE ? ORDER BY last_date DESC').all(user.google_sub, `%${email}%`).filter(i => !isPromoInteraction(i));
      let insight = null;
      if (c.ai_insight) { try { insight = JSON.parse(c.ai_insight); } catch (e) { console.warn('bad ai_insight', email, e.message); insight = null; } }
      const needProfile = !c.ai_profile_at || Date.now() - c.ai_profile_at > 7 * 86400e3;
      const needInsight = aiReady() && (!c.ai_insight_at || Date.now() - c.ai_insight_at > 7 * 86400e3);
      let aiPending = false;
      if (aiReady() && (needProfile || needInsight)) {
        aiPending = true;
        (async () => {
          try {
            if (needInsight) {
              const ins = await relationshipInsight(user, c);
              db.prepare('UPDATE contacts SET ai_insight=?, ai_insight_at=? WHERE user_sub=? AND email=?').run(JSON.stringify(ins), Date.now(), user.google_sub, email);
            }
            if (needProfile) {
              const p = await contactProfile(user, c, hist);
              const keep = (prev, next) => (next && String(next).trim()) ? next : prev;
              let tags = c.tags ? JSON.parse(c.tags) : [];
              if (Array.isArray(p.tags) && p.tags.length) tags = p.tags;
              db.prepare('UPDATE contacts SET company=?, role=?, rel_type=?, ai_summary=?, tags=?, ai_profile_at=? WHERE user_sub=? AND email=?').run(keep(c.company, p.company), keep(c.role, p.role), keep(c.rel_type, p.rel_type), keep(c.ai_summary, p.summary), JSON.stringify(tags), Date.now(), user.google_sub, email);
            }
          } catch (e) { console.warn('background ai failed', email, e.message); }
        })();
      }
      const attnD = needsAttentionMap(user.google_sub);
      const nowD = Date.now();
      const nsD = contactNextStep(user.google_sub, c);
      const analysis = contactAnalysis(user.google_sub, user, c);
      const loops = contactLoops(user.google_sub, c);
      const step = stepSentenceFor(user.google_sub, c);
      const latest = db.prepare('SELECT thread_id, subject, ai_summary, ai_next, snippet FROM interactions WHERE user_sub=? AND participants LIKE ? ORDER BY last_date DESC LIMIT 1').get(user.google_sub, '%' + c.email + '%');
      let draft = null;
      let decision = false;
      if (step) {
        const reason = (step.reason === 'attention') ? 'overdue' : step.reason;
        draft = draftFor(c, reason, latest, user);
        decision = asksDecision(latest);
        if (decision) draft = "Let's talk this through before we decide.\n\n" + draft;
      }
      return send(res, 200, JSON.stringify({ contact: { ...decorate(c), needs_attention: Boolean(attnD.get(c.email)), needs_reason: attnD.get(c.email) || null, category: contactCategory(c), importance: contactImportance(c, nowD), status: contactStatus(c, attnD, nowD), analyzed: nsD.analyzed, next_step: nsD.next_step, user_category: c.user_category || '', user_importance: c.user_importance || '', user_frequency: c.user_frequency || '', notes: c.notes || '', is_key: c.is_key ? 1 : 0, email_count: analysis.email_count, monthly: analysis.monthly, points: analysis.points, latest_thread: analysis.latest_thread, latest_subject: latest ? latest.subject : '', loops, step, draft, decision }, insight, aiPending, history: hist.map(i => ({ thread_id: i.thread_id, subject: i.subject, summary: i.ai_summary, topics: JSON.parse(i.ai_topics || '[]'), next: i.ai_next, last_date: i.last_date, direction: i.direction, msg_count: i.msg_count })) }));
    }
    if (u.pathname === '/api/suggestions' && req.method === 'GET') {
      // engine suggestions: rebuilt from current data, persisted so Done works
      const eng = [];
      const stale = db.prepare('SELECT * FROM contacts WHERE user_sub=? AND last_contact_at<? ORDER BY last_contact_at ASC LIMIT 10').all(user.google_sub, Date.now() - 30 * 86400e3);
      for (const c of stale) eng.push({ contact_email: c.email, kind: 'reconnect', text: `Reconnect with ${c.name || c.email} — last heard from ${relDays(c.last_contact_at)} days ago.` });
      const nexts = db.prepare('SELECT * FROM interactions WHERE user_sub=? AND ai_next IS NOT NULL AND ai_next!=\'\' ORDER BY last_date DESC LIMIT 10').all(user.google_sub);
      for (const i of nexts) eng.push({ contact_email: null, kind: 'followup', text: `Follow up: ${i.ai_next}` });
      const now = Date.now();
      const sigs = [];
      for (const e of eng) {
        const sig = crypto.createHash('sha1').update(user.google_sub + '|' + e.kind + '|' + e.contact_email + '|' + e.text).digest('hex');
        sigs.push(sig);
        db.prepare('INSERT OR IGNORE INTO suggestions(user_sub,contact_email,kind,text,created,sig) VALUES(?,?,?,?,?,?)').run(user.google_sub, e.contact_email, e.kind, e.text.slice(0, 400), now, sig);
      }
      const placeholders = sigs.map(() => '?').join(',');
      if (sigs.length) db.prepare(`DELETE FROM suggestions WHERE user_sub=? AND kind IN ('reconnect','followup') AND done=0 AND sig NOT IN (${placeholders})`).run(user.google_sub, ...sigs);
      const rows = db.prepare("SELECT * FROM suggestions WHERE user_sub=? AND kind IN ('reconnect','followup','ai') ORDER BY done ASC, id DESC LIMIT 18").all(user.google_sub);
      return send(res, 200, JSON.stringify(rows.map(s => ({ id: s.id, contact_email: s.contact_email, kind: s.kind, text: s.text, done: s.done, created: s.created, ai: s.kind === 'ai' }))));
    }
    if (u.pathname === '/api/suggestions/regenerate' && req.method === 'POST') {
      const sys = 'You suggest actions for a personal CRM. Return ONLY JSON: {"suggestions":[{"text":"one concrete suggestion for staying connected with someone in this network","contact_email":"the person\'s email if this suggestion names one, else null","kind":"reconnect | followup | idea"}]} with exactly 3 items. Make them specific and low-effort.';
      const top = db.prepare('SELECT * FROM contacts WHERE user_sub=? ORDER BY last_contact_at DESC LIMIT 8').all(user.google_sub);
      const j = await aiJSON(sys, JSON.stringify(top.map(c => ({ name: c.name, email: c.email, company: c.company, rel_type: c.rel_type, last_contact_days: relDays(c.last_contact_at) }))), 2);
      db.prepare('DELETE FROM suggestions WHERE user_sub=? AND kind=?').run(user.google_sub, 'ai');
      for (const s of (j.suggestions || [])) db.prepare('INSERT INTO suggestions(user_sub,contact_email,kind,text,created) VALUES(?,?,?,?,?)').run(user.google_sub, s.contact_email || null, s.kind || 'idea', String(s.text || '').slice(0, 400), Date.now());
      const out = db.prepare('SELECT * FROM suggestions WHERE user_sub=? AND kind=? ORDER BY id DESC').all(user.google_sub, 'ai');
      return send(res, 200, JSON.stringify(out.map(s => ({ id: s.id, contact_email: s.contact_email, kind: s.kind, text: s.text, done: s.done, created: s.created, ai: true }))));
    }
    if (u.pathname.startsWith('/api/suggestions/') && req.method === 'POST') {
      const id = Number(u.pathname.split('/')[3]);
      const b = JSON.parse(await readBody(req));
      const owned = db.prepare('SELECT id, kind FROM suggestions WHERE id=? AND user_sub=?').get(id, user.google_sub);
      if (!owned) return send(res, 404, JSON.stringify({ error: 'Not found.' }));
      const isAttn = owned.kind === 'attention';
      if (b.action === 'done') {
        if (isAttn) db.prepare('UPDATE suggestions SET snoozed_until=? WHERE id=?').run(Date.now() + 7 * 86400e3, id);
        else db.prepare('UPDATE suggestions SET done=1, snoozed_until=0 WHERE id=?').run(id);
      }
      if (b.action === 'not-needed') {
        if (isAttn) db.prepare('UPDATE suggestions SET snoozed_until=? WHERE id=?').run(Date.now() + 30 * 86400e3, id);
        else db.prepare('UPDATE suggestions SET done=1, snoozed_until=0 WHERE id=?').run(id);
      }
      if (b.action === 'undone') db.prepare('UPDATE suggestions SET done=0, snoozed_until=0 WHERE id=?').run(id);
      if (b.action === 'snooze') db.prepare('UPDATE suggestions SET snoozed_until=? WHERE id=?').run(Date.now() + 7 * 86400e3, id);
      return send(res, 200, JSON.stringify({ ok: true }));
    }
    if (u.pathname === '/api/email/send' && req.method === 'POST') {
      const b = JSON.parse((await readBody(req)) || '{}');
      const to = String(b.to || '').trim();
      const subject = String(b.subject || '').trim();
      const body = String(b.body || '');
      if (!EMAIL_RE.test(to)) return send(res, 400, JSON.stringify({ error: 'A valid recipient email is required.' }));
      if (!subject) return send(res, 400, JSON.stringify({ error: 'A subject is required.' }));
      if (!body.trim()) return send(res, 400, JSON.stringify({ error: 'The message body is empty.' }));
      try {
        const sent = await gmailSend(user.google_sub, { to, subject, body, threadId: b.threadId ? String(b.threadId) : null });
        try {
          const full = await gmailFetch(user.google_sub, `/gmail/v1/users/me/messages/${sent.id}?format=full`);
          processMessage(user.google_sub, user, full);
          console.log('sent', sent.id, '->', to, 'mirrored locally');
        } catch (e) { console.warn('send: local mirror skipped', e.message); }
        return send(res, 200, JSON.stringify({ ok: true, messageId: sent.id, threadId: sent.threadId || b.threadId || null }));
      } catch (e) {
        if (e.needScope) return send(res, 403, JSON.stringify({ error: 'need_scope', message: 'Decorum needs your permission to send email. Re-authorize with Google to grant it.' }));
        throw e;
      }
    }
    return send(res, 404, 'not found');
  } catch (e) {
    console.error('route error', u.pathname, e);
    send(res, 500, JSON.stringify({ error: String(e.message || e) }));
  }
});

function decorate(c) {
  // The sign-off block outranks the From header and anything AI inferred.
  const name = (c.sig_name && !isGreetingName(c.sig_name)) ? c.sig_name : (isGreetingName(c.name) ? (c.email || '') : c.name);
  const role = c.sig_role || c.role || '';
  const company = c.sig_company || c.company || '';
  return { ...c, name, role, company, signoff: (c.sig_name || c.sig_role || c.sig_company) ? { name: c.sig_name || '', role: c.sig_role || '', company: c.sig_company || '' } : null,
    tags: JSON.parse(c.tags || '[]'), last_contact_days: c.last_contact_at ? relDays(c.last_contact_at) : null, score: c.score || scoreContact(c) };
}

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log('Decorum listening on', PORT));
setTimeout(() => {
  const users = db.prepare('SELECT google_sub FROM users').all();
  for (const u of users) {
    applySignatureContacts(u.google_sub).catch(e => console.warn('signature contacts startup failed', u.google_sub, e.message));
    if (!syncing.has(u.google_sub)) syncUser(u.google_sub, 'sig-backfill', { sigOnly: true }).catch(e => console.warn('signature backfill startup failed', u.google_sub, e.message));
  }
}, 1500);
