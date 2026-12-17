// Loaded with `node -r` in tests: answers every Google and Gemini call from a
// local JSON file, so no test ever touches a real mailbox.
const fs = require('fs');
const FILE = process.env.FAKE_MAIL;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status });
const mail = () => JSON.parse(fs.readFileSync(FILE)).sort((a, b) => b.date - a.date);
const b64 = s => Buffer.from(s).toString('base64url');
const toGmail = m => ({ id: m.id, threadId: m.thread, internalDate: String(m.date), snippet: m.body.slice(0, 80), payload: { mimeType: 'text/plain',
  headers: Object.entries({ From: m.from, To: m.to, Subject: m.subject, 'Message-ID': `<${m.id}@mail.example>`, ...(m.headers || {}) }).map(([name, value]) => ({ name, value })), body: { data: b64(m.body) } } });
function gemini(body) {
  const sys = body.systemInstruction.parts[0].text, input = JSON.parse(body.contents[0].parts[0].text);
  if (/summarize email threads/.test(sys)) return { items: input.map(t => {
    const last = t.messages[t.messages.length - 1], asks = /\?|once i have/i.test(last.text), promised = last.from === 'me' && /I'll send/i.test(last.text);
    return { thread_id: t.thread_id, summary: last.text.split('\n').filter(x => x && !/^hi\b/i.test(x))[0] || 'Brief exchange.', topics: [], next_action: asks || promised ? 'Answer about ' + t.subject : null, owner: promised ? 'me' : asks ? (last.from === 'me' ? 'them' : 'me') : 'none' };
  }) };
  if (/contact profiles/.test(sys)) return { company: null, role: null, rel_type: /Studio|Photography/.test(JSON.stringify(input.signoff || '')) ? 'vendor' : /Loomwork|Harbor/.test(JSON.stringify(input.signoff || '')) ? 'client' : 'other', summary: `${input.name} is in your professional network.`, tags: [] };
  return { health: 'In regular contact.', strengths: [], risks: [], next_step: null, score_delta: 0 };
}
globalThis.fetch = async (url, o = {}) => {
  const u = new URL(url), all = mail();
  if (u.host === 'generativelanguage.googleapis.com') return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(gemini(JSON.parse(o.body))) }] } }] });
  if (u.host === 'oauth2.googleapis.com') return json({ access_token: 'fake', expires_in: 3600 });
  if (u.pathname.endsWith('/profile')) return json({ historyId: String(1000 + all.length) });
  if (u.pathname.endsWith('/history')) return json({ history: [{ messagesAdded: all.map(m => ({ message: { id: m.id } })) }] });
  if (u.pathname.endsWith('/messages/send')) {
    const { raw, threadId } = JSON.parse(o.body), text = Buffer.from(raw, 'base64url').toString();
    fs.appendFileSync(FILE + '.sent', JSON.stringify(text) + '\n');
    const hdr = n => (text.match(new RegExp('^' + n + ': (.*)$', 'm')) || [])[1]?.trim();
    const id = 'sent' + all.length;
    fs.writeFileSync(FILE, JSON.stringify([...all, { id, thread: threadId || id, date: Date.now(), from: 'Alex Morgan <owner@example.com>', to: hdr('To'), subject: hdr('Subject'), body: Buffer.from(text.split('\r\n\r\n')[1], 'base64').toString() }]));
    return json({ id, threadId: threadId || id });
  }
  const one = u.pathname.match(/\/messages\/(.+)$/);
  if (one) { const m = all.find(x => x.id === one[1]); return m ? json(toGmail(m)) : json({}, 404); }
  return json({ messages: all.map(m => ({ id: m.id })) });
};
