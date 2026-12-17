const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const OWNER = 'owner@example.com', DAY = 86400e3;
// name, role, company, signature email, subject, text
const PEOPLE = [
  ['Priya Raman', 'Founder', 'Loomwork', 'priya.raman@loomwork.example', 'Retainer for next year', 'This all looks good. Could we split the retainer payment across two quarters?'],
  ['Daniel Reyes', 'Head of Partnerships', 'Northgate Labs', 'daniel.reyes@northgatelabs.example', 'January workshop', 'We are holding the room. Does January 21 work for you?'],
  ['Elena Duarte', 'Partner', 'Brightline Capital', 'elena.duarte@brightlinecapital.example', 'Year-end update', 'Could you send me your update when it is ready?'],
  ['Maya Okafor', 'Design Lead', 'Fernhill Studio', 'maya.okafor@fernhillstudio.example', 'Rebrand brief', 'Once I have your brief, I can send a quote and a timeline.'],
  ['Sam Whitaker', 'Independent Advisor', 'Whitaker Advisory', 'sam@whitakeradvisory.example', 'Q1 planning call', 'The second week of January is perfect for our planning call.'],
  ['Ravi Menon', 'Principal', 'Oakline Ventures', 'ravi.menon@oaklineventures.example', 'Thanks for the numbers', 'Thank you for the quarterly numbers. We have no questions for now.'],
  ['Aisha Bello', 'Program Director', 'Civic Foundry', 'aisha.bello@civicfoundry.example', 'Workshop outline', "I like the structure. I'll send you my edits next week."],
  ['Jonas Weber', 'Photographer', 'Jonas Weber Photography', 'jonas@jonasweberphoto.example', 'Portrait session', 'The final photos are ready. My invoice will follow next month.'],
  ['Grace Lin', 'Editor', 'Fieldnote Press', 'grace.lin@fieldnotepress.example', 'Good to meet you', 'It was good to meet you at the publishing breakfast.'],
  ['Nadia Haddad', 'Chief Operating Officer', 'Crestway', 'nadia.haddad@crestway.example', 'Our joint program', "The first phase went well. There's nothing urgent from our side."],
  ['Tom Lindqvist', 'Engineering Manager', 'Harbor & Co', 'tom.lindqvist@harborandco.example', 'Moving to a new team', "A quick update: I'm moving to a new engineering team next month."],
];
const signed = (p, text) => `Hi Alex,\n\n${text ?? p[5]}\n\nBest regards,\n\n${p[0]}\n${p[1]}\n${p[2]}\n${p[3]}`;
const peopleFrom = addr => PEOPLE.map((p, i) => ({ id: 'm' + i, thread: 't' + i, date: Date.now() - 2 * DAY + i * 60e3, from: `${p[0]} <${addr}>`, to: OWNER, subject: p[4], body: signed(p) }));
let nextPort = 4300 + (process.pid % 500);
async function start(mail, { ai = false, server = process.env.SERVER || path.join(__dirname, '..', 'server.js'), port = nextPort++, before } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decorum-test-')), file = path.join(dir, 'mail.json');
  const setMail = m => fs.writeFileSync(file, JSON.stringify(m)); setMail(mail);
  let log = '';
  const run = async () => {
    const proc = spawn(process.execPath, ['-r', path.join(__dirname, 'fake-google.js'), server], { env: { PATH: process.env.PATH, PORT: port, DATA_DIR: dir, FAKE_MAIL: file, TOKEN_ENCRYPTION_KEY: 'test', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', APP_BASE_URL: 'http://localhost:' + port, ...(ai ? { GEMINI_API_KEY: 'fake' } : {}) } });
    proc.stdout.on('data', d => { log += d; }); proc.stderr.on('data', d => { log += d; });
    for (let i = 0; i < 60 && !log.includes('listening'); i++) await new Promise(r => setTimeout(r, 100));
    await new Promise(r => setTimeout(r, 1700));
    return proc;
  };
  let proc = await run();
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update('test').digest(), iv), enc = Buffer.concat([c.update('refresh'), c.final()]);
  db.prepare('INSERT INTO users(google_sub,email,name,refresh_enc,created,last_sync) VALUES(?,?,?,?,?,?)').run('u', OWNER, 'Alex Morgan', [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.'), Date.now(), Date.now());
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('token', 'u', Date.now());
  const api = async (p, body) => { const r = await fetch(`http://localhost:${port}${p}`, { method: body ? 'POST' : 'GET', headers: { cookie: 'nr_sess=token' }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  return { api, db, setMail, port, log: () => log, sync: () => api('/api/sync', {}), people: async () => (await api('/api/contacts')).body,
    // the background check that runs every 90 seconds, triggered by opening the app
    watch: async () => { db.prepare('UPDATE users SET last_sync=?').run(Date.now() - 10 * 60e3); await api('/api/state'); await new Promise(r => setTimeout(r, 1500)); },
    sent: () => fs.existsSync(file + '.sent') ? fs.readFileSync(file + '.sent', 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [], stop: () => proc.kill() };
}
module.exports = { start, PEOPLE, OWNER, DAY, signed, peopleFrom };
