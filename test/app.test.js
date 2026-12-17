const test = require('node:test'), assert = require('node:assert/strict');
const { start, PEOPLE, OWNER, DAY, signed, peopleFrom } = require('./harness');
const now = Date.now();
const mk = (id, thread, ago, from, to, subject, body, headers) => ({ id, thread, date: now - ago * DAY, from, to, subject, body, headers });
async function withApp(mail, opts, fn) { const a = await start(mail, opts); try { await fn(a); } finally { a.stop(); } }
const bySig = rows => Object.fromEntries(rows.map(r => [r.email, r]));
function checkEveryone(rows) {
  assert.equal(rows.length, PEOPLE.length);
  const m = bySig(rows);
  for (const p of PEOPLE) { assert.ok(m[p[3]], p[0] + ' is missing'); assert.deepEqual([m[p[3]].name, m[p[3]].role, m[p[3]].company], p.slice(0, 3)); }
}

test('signature decides the contact: emails sent from the owner to themselves', () => withApp(peopleFrom(OWNER), {}, async a => { await a.sync(); checkEveryone(await a.people()); }));
test('signature decides the contact: many people sharing one address', () => withApp(peopleFrom('shared@example.net'), {}, async a => { await a.sync(); checkEveryone(await a.people()); }));
test('background check separates people exactly like a full sync', () => withApp([], {}, async a => { await a.sync(); a.setMail(peopleFrom('shared@example.net')); await a.watch(); checkEveryone(await a.people()); }));
test('signatures without an email address still make separate contacts', () => withApp(peopleFrom('shared@example.net').map(m => ({ ...m, body: m.body.split('\n').slice(0, -1).join('\n') })), {}, async a => {
  await a.sync(); assert.deepEqual((await a.people()).map(r => r.name).sort(), PEOPLE.map(p => p[0]).sort());
}));
test('one person writing from two addresses is one contact', () => withApp([mk('a', 'A', 3, 'Ana <ana.home@mail.example>', OWNER, 'One', signed(['Ana Cruz', 'Manager', 'Acme', 'ana@acme.example'], 'Hello.')), mk('b', 'B', 2, 'Ana Cruz <ana@acme.example>', OWNER, 'Two', 'A short note.')], {}, async a => {
  await a.sync(); const r = await a.people(); assert.equal(r.length, 1); assert.equal(r[0].msgs_in, 2);
}));
test('changing one setting saves it, and only it', () => withApp(peopleFrom('shared@example.net'), {}, async a => {
  await a.sync(); const email = PEOPLE[0][3];
  for (const b of [{ category: 'Partner' }, { importance: 'Key' }, { frequency: 'Monthly' }]) assert.equal((await a.api('/api/contacts/prefs', { email, ...b })).status, 200);
  const c = a.db.prepare('SELECT * FROM contacts WHERE email=?').get(email);
  assert.deepEqual([c.user_category, c.user_importance, c.user_frequency, c.is_key], ['Partner', 'Key', 'Monthly', 1]);
}));
test('notes, Key and choices survive new email and a full re-import', () => withApp(peopleFrom('shared@example.net'), {}, async a => {
  await a.sync(); const email = PEOPLE[0][3];
  await a.api('/api/contacts/notes', { email, notes: 'Met in Lisbon' }); await a.api('/api/contacts/key', { email });
  const m = peopleFrom('shared@example.net'); a.setMail([...m, { ...m[0], id: 'new', thread: 'new', date: Date.now() }]); await a.sync();
  const check = () => { const c = a.db.prepare('SELECT * FROM contacts WHERE email=?').get(email); assert.deepEqual([c.notes, c.is_key, c.msgs_in], ['Met in Lisbon', 1, 2]); };
  check(); a.db.prepare("DELETE FROM kv WHERE k LIKE 'data_version%'").run(); await a.sync(); check();
}));
test('a thread describes its newest message', () => withApp([mk('a', 'T', 3, 'Lee Park <lee@acme.example>', OWNER, 'Contract', 'Can you confirm?'), mk('b', 'T', 2, `Alex <${OWNER}>`, 'Lee Park <lee@acme.example>', 'Re: Contract', 'Yes, confirmed.')], {}, async a => {
  await a.sync(); const i = a.db.prepare('SELECT * FROM interactions').get(); assert.deepEqual([i.direction, i.body, i.msg_count], ['out', 'Yes, confirmed.', 2]);
  assert.notEqual((await a.people())[0].status, 'Needs you');
}));
test('people at large companies stay, newsletters and no-reply senders do not', () => withApp([
  mk('g', 'G', 1, 'Ana Cruz <ana@google.com>', OWNER, 'Project plan', 'Hi,\nLet us meet.\n\nBest,\nAna Cruz\nManager\nGoogle'),
  mk('i', 'I', 1, 'Omar Aziz <omar@acme.example>', OWNER, 'Invoice for December', 'The invoice is attached.\n\nThanks,\nOmar Aziz\nAccounts\nAcme'),
  mk('w', 'W', 1, 'Jill at Weekly <jill@weekly.example>', OWNER, 'Ideas', 'Our tips. Unsubscribe here.'),
  mk('l', 'L', 1, 'Kim <kim@list.example>', OWNER, 'Offer', 'Buy now.\n\nBest,\nKim Dale\nSales\nList Co', { 'List-Unsubscribe': '<mailto:x@list.example>' }),
  mk('n', 'N', 1, 'Robot <no-reply@app.example>', OWNER, 'Alert', 'Something happened.')], {}, async a => {
  await a.sync(); assert.deepEqual((await a.people()).map(r => r.name).sort(), ['Ana Cruz', 'Omar Aziz']);
  assert.equal(a.db.prepare("SELECT from_addr f FROM messages WHERE msg_id='g'").get().f, 'ana@google.com');
}));
test('the owner\'s own signature never becomes a contact', () => withApp([mk('a', 'A', 1, `Alex Morgan <${OWNER}>`, OWNER, 'Note to self', 'Buy milk.\n\nBest,\nAlex Morgan\nCEO\nAlex Co')], {}, async a => { await a.sync(); assert.equal((await a.people()).length, 0); }));
test('needs you, categories and statuses agree everywhere', () => withApp(peopleFrom(OWNER), { ai: true }, async a => {
  await a.sync(); const m = bySig(await a.people()); const needs = PEOPLE.filter(p => m[p[3]].status === 'Needs you').map(p => p[0]);
  assert.deepEqual(needs, ['Priya Raman', 'Daniel Reyes', 'Elena Duarte', 'Maya Okafor']);
  const conv = (await a.api('/api/conversations')).body; assert.equal(conv.filter(c => c.needs === 'reply').length, 4); assert.equal(conv.length, 11);
  const cat = n => m[PEOPLE.find(p => p[0] === n)[3]].category;
  assert.deepEqual(['Elena Duarte', 'Ravi Menon', 'Daniel Reyes', 'Sam Whitaker', 'Priya Raman', 'Maya Okafor'].map(cat), ['Investor', 'Investor', 'Partner', 'Advisor', 'Client', 'Vendor']);
}));
test('a reply goes to the real address, stays in the thread and clears the status', () => withApp(peopleFrom('shared@example.net'), { ai: true }, async a => {
  await a.sync(); const email = PEOPLE[1][3];
  assert.equal((await a.api('/api/email/send', { to: email, subject: 'Re: January workshop', body: 'January 21 works.', threadId: 't1' })).status, 200);
  const raw = a.sent()[0]; assert.match(raw, /^To: shared@example\.net\r$/m); assert.match(raw, /^In-Reply-To: <m1@mail\.example>\r$/m);
  await a.sync(); const m = bySig(await a.people()); assert.equal(m[email].msgs_out, 1); assert.equal(m[PEOPLE[0][3]].msgs_out, 0);
  assert.equal(m[email].status, 'Steady'); assert.equal((await a.people()).length, 11);
}));
test('drafts are really saved', () => withApp(peopleFrom(OWNER), {}, async a => { await a.sync(); const email = PEOPLE[0][3]; await a.api('/api/drafts', { email, threadId: 't0', body: 'Draft text' }); assert.equal((await a.api(`/api/drafts?email=${email}&thread_id=t0`)).body.body, 'Draft text'); }));

test('common signature styles are read correctly', () => withApp([
  'Hello\n\nThanks,\nTom\n\n--\nTom Lindqvist\nEngineering Manager | Harbor & Co\n+44 20 7946 0000\ntom@harbor.example',
  'See you.\n\nBest\nAna Cruz, PhD\nHead of Sales at Acme\nM: +1 555 010 0000',
  'Ok\n\n--\nPriya Raman | Founder | Loomwork | priya@loomwork.example',
  'Hi\n\nKind regards,\n\nLi Wei\nDirector, Product\nOrbit\n\n--\nThis message is confidential and intended only for the addressee.',
].map((b, i) => mk('s' + i, 's' + i, 1, 'x <shared@example.net>', OWNER, 'S', b)), {}, async a => {
  await a.sync(); assert.deepEqual((await a.people()).map(r => [r.name, r.role, r.company].join(' / ')).sort(), ['Ana Cruz / Head of Sales / Acme', 'Li Wei / Director, Product / Orbit', 'Priya Raman / Founder / Loomwork', 'Tom Lindqvist / Engineering Manager / Harbor & Co']);
}));

test('every contact page has settings already chosen, and saving one leaves the others automatic', () => withApp([...peopleFrom(OWNER), ...[400, 310, 220, 130, 40].map((d, i) => mk('q' + i, 'q' + i, d, 'x <shared@example.net>', OWNER, 'Catch-up', signed(['Ana Cruz', 'Manager', 'Acme', 'ana@acme.example'], 'Hello.')))], {}, async a => {
  await a.sync();
  for (const p of await a.people()) { const c = (await a.api('/api/contacts/detail?email=' + p.email)).body.contact; assert.ok(c.category && c.importance && c.frequency, p.name); assert.equal(c.user_category + c.user_importance + c.user_frequency, ''); }
  const get = async () => (await a.api('/api/contacts/detail?email=ana@acme.example')).body.contact;
  assert.equal((await get()).frequency, 'Quarterly'); assert.notEqual((await get()).status, 'Needs you');
  await a.api('/api/contacts/prefs', { email: 'ana@acme.example', frequency: 'Monthly' });
  const c = await get(); assert.deepEqual([c.frequency, c.status, c.user_category, c.user_importance], ['Monthly', 'Needs you', '', '']);
}));
