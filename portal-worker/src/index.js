// Owner communications portal API. Every /api/* call needs a valid Cloudflare Access login.
const enc = new TextEncoder(), dec = new TextDecoder();
const MAX_SENDS_PER_HOUR = 30;

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (m, s = 400) => json({ error: m }, s);
const u8ToB64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const b64 = str => u8ToB64(enc.encode(str));
const b64url = str => b64(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const dev = env => env.ENVIRONMENT === 'dev';

let jwksCache = { t: 0, keys: null };
async function verifyAccess(req, env) {
  if (dev(env)) return { email: 'dev@local' };
  const tok = req.headers.get('Cf-Access-Jwt-Assertion');
  if (!tok || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !env.ADMIN_EMAILS) return null; // fail closed
  const parts = tok.split('.'); if (parts.length !== 3) return null;
  let head, pay; try { head = JSON.parse(dec.decode(fromB64url(parts[0]))); pay = JSON.parse(dec.decode(fromB64url(parts[1]))); } catch { return null; }
  if (head.alg !== 'RS256') return null;
  if (!jwksCache.keys || Date.now() - jwksCache.t > 3600e3) {
    const r = await fetch(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`); if (!r.ok) return null;
    jwksCache = { t: Date.now(), keys: (await r.json()).keys || [] };
  }
  const jwk = jwksCache.keys.find(k => k.kid === head.kid); if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64url(parts[2]), enc.encode(parts[0] + '.' + parts[1])))) return null;
  if (!pay.exp || pay.exp < Date.now() / 1000) return null;
  if (pay.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return null;
  if (![].concat(pay.aud || []).includes(env.ACCESS_AUD)) return null;
  const allow = env.ADMIN_EMAILS.toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
  if (!allow.includes(String(pay.email || '').toLowerCase())) return null;
  return pay;
}

function mime(fromName, fromEmail, to, subject, body) {
  const clean = s => String(s).replace(/[\r\n"<>]+/g, ' ').trim();
  const lines = b64(body.replace(/\r?\n/g, '\r\n')).match(/.{1,76}/g) || [''];
  return ['From: ' + clean(fromName) + ' <' + clean(fromEmail) + '>', 'To: ' + clean(to), 'Subject: =?UTF-8?B?' + b64(clean(subject)) + '?=',
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', ...lines].join('\r\n');
}
async function gmailSend(env, to, subject, body) {
  const tokenUrl = dev(env) && env.GOOGLE_TOKEN_URL ? env.GOOGLE_TOKEN_URL : 'https://oauth2.googleapis.com/token';
  const apiBase = dev(env) && env.GMAIL_API_BASE ? env.GMAIL_API_BASE : 'https://gmail.googleapis.com';
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) throw new Error('Gmail is not connected yet (missing secrets).');
  const tr = await fetch(tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token' }) });
  if (!tr.ok) throw new Error('Google sign-in failed (' + tr.status + '). The refresh token may have been revoked.');
  const { access_token } = await tr.json();
  const raw = b64url(mime(env.FROM_NAME || 'On The Rise Ventures', env.FROM_EMAIL, to, subject, body));
  const r = await fetch(apiBase + '/gmail/v1/users/me/messages/send', { method: 'POST', headers: { authorization: 'Bearer ' + access_token, 'content-type': 'application/json' }, body: JSON.stringify({ raw }) });
  if (!r.ok) throw new Error('Gmail refused the message (' + r.status + ').');
  return (await r.json()).id;
}

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '$' + Number(n || 0).toLocaleString('en-US');
const b64urlBytes = u8 => u8ToB64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function sign(env, id, opt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.REPLY_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64urlBytes(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(id + '.' + opt)))).slice(0, 32);
}
const ctEq = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
const page = (title, inner, status = 200) => new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>body{margin:0;background:#f4f5f7;font:16px/1.5 system-ui,sans-serif;color:#14202e}main{max-width:520px;margin:6vh auto;padding:0 16px}.c{background:#fff;border:1px solid #dde2e8;border-radius:14px;padding:24px}h1{font-size:21px;margin:0 0 8px}table{width:100%;border-collapse:collapse;margin:12px 0}td{padding:6px 0;border-bottom:1px solid #eef0f3}td:last-child{text-align:right}input[type=text],input:not([type]){width:100%;box-sizing:border-box;padding:12px;font-size:18px;border:1px solid #dde2e8;border-radius:10px}.l{display:block;font-weight:600;margin:14px 0 6px}.k{display:flex;gap:10px;align-items:flex-start;font-size:13.5px;color:#5d6b7b;margin-top:12px}.k input{margin-top:3px}.e{color:#b3392f;margin:10px 0 0}.sig{font:italic 30px 'Snell Roundhand','Brush Script MT',cursive;border-bottom:1px solid #14202e;display:inline-block;padding:0 10px 2px;margin:4px 0}button{width:100%;background:#d9822b;border:0;border-radius:10px;padding:13px;font-size:16px;font-weight:700;cursor:pointer;color:#1b1206;margin-top:12px}.m{color:#5d6b7b;font-size:14px}</style></head><body><main><div class="c">${inner}</div><p class="m">On The Rise Ventures</p></main></body></html>`,
  { status, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" } });

const sha256 = async t => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(t)))).map(x => x.toString(16).padStart(2, '0')).join('');
const etTime = t => new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'long' });
const CONSENT = 'By typing my name and selecting "Sign and approve", I approve this and authorize the work described. I agree that my typed name is my electronic signature and has the same effect as a handwritten signature.';

function receiptText(row, id, d, o, q) {
  const r = d.reply;
  return `Electronic approval receipt\n\nAircraft: ${row.tail}\nItem: ${d.title || ''}\nSelection: ${o.label}${o.sub ? ' (' + o.sub + ')' : ''}\n${q ? 'Approved quote total: ' + money(q.total) + '\n' : ''}\nSigned by: ${r.signer} (typed electronic signature)\nDate and time: ${etTime(r.t)} (${new Date(r.t).toISOString()} UTC)\nIP address: ${r.ip || 'unknown'}\nReference: ${id}-${(r.hash || '').slice(0, 12)}\n`;
}

async function replyRoute(req, env, url) {
  const bad = () => page('Link not valid', '<h1>This link is not valid</h1><p>It may have been copied incompletely. Please reply to the email instead.</p>', 404);
  const m = url.pathname.match(/^\/r\/([A-Za-z0-9_-]{3,40})\/([a-e])\/([A-Za-z0-9_-]{20,64})$/);
  if (!m || !env.REPLY_SECRET || (req.method !== 'GET' && req.method !== 'POST')) return bad();
  const [, id, opt, sig] = m;
  if (!ctEq(sig, await sign(env, id, opt))) return bad();
  const row = await env.DB.prepare('SELECT tail,data FROM events WHERE id=?').bind(id).first(); if (!row) return bad();
  const d = JSON.parse(row.data), o = (d.options || []).find(x => x.id === opt); if (!o) return bad();
  const q = d.quote && d.quote.total > 0 ? d.quote : null;
  if (d.reply) {
    const chosen = (d.options || []).find(x => x.id === d.reply.choice), r = d.reply;
    return page('Already recorded', `<h1>Already recorded</h1><p>We already have your answer for <b>${esc(row.tail)}</b>: <b>${esc(chosen ? chosen.label : '')}</b>${r.signer ? `, signed by <b>${esc(r.signer)}</b> on ${esc(etTime(r.t))}` : ''}. Nothing more to do.</p>`);
  }
  const summary = (q ? '<table>' + (q.items || []).map(i => `<tr><td>${esc(i.d)}</td><td>${money(i.a)}</td></tr>`).join('') + `<tr><td><b>Quote total</b></td><td><b>${money(q.total)}</b></td></tr></table>` + (q.valid ? `<p class="m">Quote valid through ${esc(q.valid)}.</p>` : '') : '') +
    `<p><b>${esc(o.label)}</b>${o.sub ? '<br>' + esc(o.sub) : ''}${o.price != null && !q ? '<br>' + money(o.price) : ''}</p>`;
  const form = (err, val) => `<h1>${esc(row.tail)}: ${q ? 'approve quote' : 'confirm choice'}</h1><p>${esc(d.title || '')}</p>${summary}
<form method="post"><label class="l" for="signer">Type your full name to sign</label><input id="signer" name="signer" required minlength="2" maxlength="100" autocomplete="name" value="${esc(val || '')}">
<label class="k"><input type="checkbox" name="agree" value="yes" required> <span>${esc(CONSENT)}</span></label>${err ? `<p class="e">${esc(err)}</p>` : ''}
<button type="submit">Sign and approve</button></form><p class="m">The date, time and your IP address are recorded with your signature, and a receipt is emailed to you.</p>`;
  if (req.method === 'GET') return page('Sign and approve', form());
  let f; try { f = await req.formData(); } catch { return page('Sign and approve', form('Please try again.'), 400); }
  const signer = String(f.get('signer') || '').replace(/\s+/g, ' ').trim();
  if (signer.length < 2 || signer.length > 100) return page('Sign and approve', form('Please type your full name.', signer), 400);
  if (f.get('agree') !== 'yes') return page('Sign and approve', form('Please tick the box to agree.', signer), 400);
  const t = Date.now();
  d.reply = { choice: opt, t, via: 'link', signer, agreed: true, ip: req.headers.get('CF-Connecting-IP') || null, ua: String(req.headers.get('User-Agent') || '').slice(0, 200),
    hash: await sha256(JSON.stringify({ id, tail: row.tail, title: d.title || '', option: { id: o.id, label: o.label, sub: o.sub || '', price: o.price == null ? null : o.price }, quote: q, consent: CONSENT })) };
  const r = await env.DB.prepare('UPDATE events SET data=? WHERE id=? AND data=?').bind(JSON.stringify(d), id, row.data).run();
  if (!(r.meta && r.meta.changes === 1)) return page('Already recorded', '<h1>Already recorded</h1><p>We already have an answer for this. Nothing more to do.</p>');
  const rec = receiptText(row, id, d, o, q);
  try { await gmailSend(env, env.NOTIFY_EMAIL || env.FROM_EMAIL, 'Owner approved: ' + row.tail + ' (signed by ' + signer + ')', rec + '\nOpen the portal to see it in the timeline.'); } catch (e) { /* saved; notice is best effort */ }
  if (d.to) { try { await gmailSend(env, d.to, 'Receipt: your approval for ' + row.tail, rec + '\nKeep this email for your records. Reply to it if anything looks wrong.'); } catch (e) { /* best effort */ } }
  return page('Signed', `<h1>Signed and approved</h1><p>Thank you. Your approval for <b>${esc(row.tail)}</b> is recorded.</p><p class="sig">${esc(signer)}</p><p class="m">Signed ${esc(etTime(t))}<br>Reference ${esc(id)}-${esc(d.reply.hash.slice(0, 12))}<br>A receipt has been emailed to you.</p>`);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/r/')) return replyRoute(req, env, url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    const who = await verifyAccess(req, env);
    if (!who) return fail('Not signed in', 401);
    if (req.method !== 'GET' && req.headers.get('x-requested-with') !== 'otrv-portal') return fail('Bad request', 400);
    const db = env.DB, p = url.pathname;

    if (req.method === 'GET' && p === '/api/state') {
      const d = await db.prepare('SELECT data FROM doc WHERE id=1').first();
      const e = await db.prepare('SELECT id,tail,t,data FROM events ORDER BY t').all();
      return json({ doc: d ? JSON.parse(d.data) : null, events: e.results, user: who.email });
    }
    if (req.method === 'PUT' && p === '/api/doc') {
      const txt = await req.text(); if (txt.length > 1e6) return fail('Too large', 413);
      let o; try { o = JSON.parse(txt); } catch { return fail('Bad JSON'); }
      if (!o || !Array.isArray(o.ac)) return fail('Bad document');
      await db.prepare('INSERT INTO doc(id,data,updated) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated=excluded.updated').bind(txt, Date.now()).run();
      return json({ ok: true });
    }
    let m;
    if (req.method === 'PUT' && (m = p.match(/^\/api\/events\/([A-Za-z0-9_-]{3,40})$/))) {
      const txt = await req.text(); if (txt.length > 6e4) return fail('Too large', 413);
      let o; try { o = JSON.parse(txt); } catch { return fail('Bad JSON'); }
      if (!o || typeof o.tail !== 'string' || o.tail.length > 20 || typeof o.t !== 'number' || typeof o.data !== 'object') return fail('Bad event');
      await db.prepare('INSERT INTO events(id,tail,t,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET tail=excluded.tail,t=excluded.t,data=excluded.data').bind(m[1], o.tail, o.t, JSON.stringify(o.data)).run();
      return json({ ok: true });
    }
    if (req.method === 'POST' && p === '/api/send') {
      let o; try { o = await req.json(); } catch { return fail('Bad JSON'); }
      if (!o || typeof o.tail !== 'string' || typeof o.subject !== 'string' || typeof o.body !== 'string' || !o.subject.trim() || !o.body.trim() || o.subject.length > 200 || o.body.length > 20000) return fail('Bad message');
      const d = await db.prepare('SELECT data FROM doc WHERE id=1').first(); if (!d) return fail('No saved data yet', 409);
      const ac = (JSON.parse(d.data).ac || []).find(a => a.tail === o.tail);
      const to = ac && String(ac.email || '').trim();
      if (!to || !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(to)) return fail('That aircraft has no valid owner email on file.');
      const now = Date.now();
      const c = await db.prepare('SELECT COUNT(*) AS c FROM sends WHERE t>?').bind(now - 3600e3).first();
      if (c.c >= MAX_SENDS_PER_HOUR) return fail('Hourly send limit reached.', 429);
      let body = o.body; const ev = o.event && typeof o.event === 'object' ? o.event : null;
      const withOpts = ev && Array.isArray(ev.options) && ev.options.length;
      if (withOpts) {
        if (!env.REPLY_SECRET) return fail('REPLY_SECRET is not set on the Worker.', 500);
        if (!/^[A-Za-z0-9_-]{3,40}$/.test(o.eventId || '')) return fail('Bad event id');
        const u = new URL(req.url), origin = dev(env) ? u.origin : 'https://' + u.host, links = [];
        for (const op of ev.options.slice(0, 5)) {
          if (!/^[a-e]$/.test(op.id)) return fail('Bad option');
          links.push('  ' + String(op.label).slice(0, 80) + (op.sub ? ' - ' + String(op.sub).slice(0, 120) : '') + '\n  ' + origin + '/r/' + o.eventId + '/' + op.id + '/' + await sign(env, o.eventId, op.id));
        }
        body += '\n\nOne-click approval (no login needed):\n\n' + links.join('\n\n');
      }
      let id; try { id = await gmailSend(env, to, o.subject, body); } catch (e) { return fail(e.message, 502); }
      if (withOpts) await db.prepare('INSERT OR IGNORE INTO events(id,tail,t,data) VALUES(?,?,?,?)').bind(o.eventId, o.tail, now, JSON.stringify(Object.assign({}, ev, { kind: 'out', title: ev.title || o.subject, to }))).run();
      await db.prepare('INSERT INTO sends(t,tail,to_email,gmail_id) VALUES(?,?,?,?)').bind(now, o.tail, to, id).run();
      return json({ ok: true, id, t: now, to });
    }
    return fail('Not found', 404);
  }
};
