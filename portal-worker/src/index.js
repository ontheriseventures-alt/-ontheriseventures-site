// Owner communications portal API. Every /api/* call needs a valid Cloudflare Access login.
import { buildQuotePdf, buildAuthorizationPdf } from './pdf.js';
import { fileToDrive } from './drive.js';
const enc = new TextEncoder(), dec = new TextDecoder();
const MAX_SENDS_PER_HOUR = 30;

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (m, s = 400) => json({ error: m }, s);
const u8ToB64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const b64 = str => u8ToB64(enc.encode(str));
const b64url = str => b64(str).replace(/[+/=]/g, c => (c === '+' ? '-' : c === '/' ? '_' : ''));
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

function mime(fromName, fromEmail, to, subject, body, atts, html) {
  const clean = s => String(s).replace(/[\r\n"<>]+/g, ' ').trim();
  const textPart = (type, s) => [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', ...(b64(s.replace(/\r?\n/g, '\r\n')).match(/.{1,76}/g) || [''])];
  const head = ['From: ' + clean(fromName) + ' <' + clean(fromEmail) + '>', 'To: ' + clean(to), 'Subject: =?UTF-8?B?' + b64(clean(subject)) + '?=', 'MIME-Version: 1.0'];
  // With html, the same message goes out twice: formatted, and plain for mail apps that cannot show it.
  let content = textPart('text/plain', body);
  if (html) {
    const alt = 'otrv_alt_' + crypto.randomUUID().replace(/-/g, '');
    content = [`Content-Type: multipart/alternative; boundary="${alt}"`, '', `--${alt}`, ...content, `--${alt}`, ...textPart('text/html', html), `--${alt}--`];
  }
  if (!atts || !atts.length) return [...head, ...content].join('\r\n');
  const bd = 'otrv_' + crypto.randomUUID().replace(/-/g, '');
  const parts = [];
  for (const att of atts) {
    const fn = clean(att.name).replace(/[^\w .,()$-]/g, '_');
    parts.push(`--${bd}`, `Content-Type: ${att.type}; name="${fn}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${fn}"`, '', ...(u8ToB64(att.bytes).match(/.{1,76}/g) || []));
  }
  return [...head, `Content-Type: multipart/mixed; boundary="${bd}"`, '',
    `--${bd}`, ...content, ...parts, `--${bd}--`, ''].join('\r\n');
}
// One Google access token serves both Gmail and Drive (the refresh token carries both scopes).
async function googleToken(env) {
  const tokenUrl = dev(env) && env.GOOGLE_TOKEN_URL ? env.GOOGLE_TOKEN_URL : 'https://oauth2.googleapis.com/token';
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) throw new Error('Gmail is not connected yet (missing secrets).');
  const tr = await fetch(tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token' }) });
  if (!tr.ok) throw new Error('Google sign-in failed (' + tr.status + '). The refresh token may have been revoked.');
  return (await tr.json()).access_token;
}
async function gmailSend(env, token, to, subject, body, attach, html) {
  const apiBase = dev(env) && env.GMAIL_API_BASE ? env.GMAIL_API_BASE : 'https://gmail.googleapis.com';
  const raw = b64url(mime(env.FROM_NAME || 'On The Rise Ventures', env.SENDER_EMAIL || env.FROM_EMAIL, to, subject, body, attach, html));
  const r = await fetch(apiBase + '/gmail/v1/users/me/messages/send', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ raw }) });
  if (!r.ok) throw new Error('Gmail refused the message (' + r.status + ').');
  return (await r.json()).id;
}

// Work at or above this amount needs the owner's signed approval. Below it, an authorization can go out as a notice. Set AUTH_WITHOUT_APPROVAL_LIMIT to change it.
const authLimit = env => { const n = Number(env.AUTH_WITHOUT_APPROVAL_LIMIT); return n > 0 ? n : 5000; };

// Files the admin uploads (vendor quotes, supporting detail). The type comes from the extension, and the first bytes must match it.
const FILE_TYPES = { pdf: ['application/pdf', '%PDF'], png: ['image/png', '\x89PNG'], jpg: ['image/jpeg', '\xff\xd8\xff'], jpeg: ['image/jpeg', '\xff\xd8\xff'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'PK\x03\x04'], xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'PK\x03\x04'],
  doc: ['application/msword', '\xd0\xcf\x11\xe0'], xls: ['application/vnd.ms-excel', '\xd0\xcf\x11\xe0'] };
const MAX_FILES = 5, MAX_FILE = 6e6, MAX_TOTAL = 8e6;
function readAttachments(list) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > MAX_FILES) throw new Error('Attach up to ' + MAX_FILES + ' files.');
  let total = 0;
  return list.map(f => {
    const name = String(f && f.name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f"<>:*?|]/g, '_').trim().slice(-100), ext = (name.split('.').pop() || '').toLowerCase();
    const kind = FILE_TYPES[ext]; if (!name || !kind) throw new Error('"' + (name || 'file') + '" is not a type that can be attached (PDF, image, Word or Excel).');
    let bytes; try { bytes = Uint8Array.from(atob(String(f.data || '')), c => c.charCodeAt(0)); } catch { throw new Error('Could not read "' + name + '".'); }
    if (!bytes.length) throw new Error('"' + name + '" is empty.');
    if (bytes.length > MAX_FILE) throw new Error('"' + name + '" is over 6 MB.');
    if (String.fromCharCode(...bytes.subarray(0, kind[1].length)) !== kind[1]) throw new Error('"' + name + '" is not really a ' + ext.toUpperCase() + ' file.');
    if ((total += bytes.length) > MAX_TOTAL) throw new Error('Attachments are over 8 MB in total.');
    return { name, bytes, type: kind[0] };
  });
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
  return `Electronic approval receipt\n\nAircraft: ${row.tail}\nItem: ${d.title || ''}\nSelection: ${o.label}${o.sub ? ' (' + o.sub + ')' : ''}\n${q ? (d.authorization && d.authorization.noApproval ? 'Authorized total (auto-approved under ' + money(d.authorization.limit) + '): ' : 'Approved quote total: ') + money(q.total) + '\n' : ''}\nSigned by: ${r.signer} (typed electronic signature)\nDate and time: ${etTime(r.t)} (${new Date(r.t).toISOString()} UTC)\nIP address: ${r.ip || 'unknown'}\nReference: ${id}-${(r.hash || '').slice(0, 12)}\n`;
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
  const opt1 = d.authorization && d.authorization.noApproval;
  const form = (err, val) => `<h1>${esc(row.tail)}: ${opt1 ? 'approve work order authorization' : q ? 'approve quote' : 'confirm choice'}</h1><p>${esc(d.title || '')}</p>${opt1 ? `<p class="m">This work is under ${esc(money(d.authorization.limit))}, so it was auto-approved and will go ahead either way. Your approval is optional.</p>` : ''}${summary}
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
  let gt = null; try { gt = await googleToken(env); } catch (e) { /* receipts are best effort */ }
  if (gt) try { await gmailSend(env, gt, env.NOTIFY_EMAIL || env.FROM_EMAIL, 'Owner approved: ' + row.tail + ' (signed by ' + signer + ')', rec + '\nOpen the portal to see it in the timeline.'); } catch (e) { /* saved; notice is best effort */ }
  if (gt && d.to) { try { await gmailSend(env, gt, d.to, 'Receipt: your approval for ' + row.tail, rec + '\nKeep this email for your records. Reply to it if anything looks wrong.'); } catch (e) { /* best effort */ } }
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
      return json({ doc: d ? JSON.parse(d.data) : null, events: e.results, user: who.email, authLimit: authLimit(env) });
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
      const prev = await db.prepare('SELECT data FROM events WHERE id=?').bind(m[1]).first();
      if (prev) { try { const pd = JSON.parse(prev.data); if (pd.authorization && !o.data.authorization) o.data.authorization = pd.authorization; } catch {} } // never lose the authorization record
      await db.prepare('INSERT INTO events(id,tail,t,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET tail=excluded.tail,t=excluded.t,data=excluded.data').bind(m[1], o.tail, o.t, JSON.stringify(o.data)).run();
      return json({ ok: true });
    }
    if (req.method === 'POST' && p === '/api/send') {
      if (+req.headers.get('content-length') > 12e6) return fail('Too large', 413);
      let o; try { o = await req.json(); } catch { return fail('Bad JSON'); }
      if (!o || typeof o.tail !== 'string' || typeof o.subject !== 'string' || typeof o.body !== 'string' || !o.subject.trim() || !o.body.trim() || o.subject.length > 200 || o.body.length > 20000) return fail('Bad message');
      const d = await db.prepare('SELECT data FROM doc WHERE id=1').first(); if (!d) return fail('No saved data yet', 409);
      const ac = (JSON.parse(d.data).ac || []).find(a => a.tail === o.tail);
      const to = ac && String(ac.email || '').trim();
      if (!to || !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(to)) return fail('That aircraft has no valid owner email on file.');
      const now = Date.now();
      const c = await db.prepare('SELECT COUNT(*) AS c FROM sends WHERE t>?').bind(now - 3600e3).first();
      if (c.c >= MAX_SENDS_PER_HOUR) return fail('Hourly send limit reached.', 429);
      if (!/^[A-Za-z0-9_-]{3,40}$/.test(o.eventId || '')) return fail('Bad event id');
      let body = o.body; const ev = o.event && typeof o.event === 'object' ? o.event : null, auto = o.mode === 'authorize';
      const withOpts = ev && Array.isArray(ev.options) && ev.options.length;
      let optHtml = null;
      if (withOpts) {
        if (!env.REPLY_SECRET) return fail('REPLY_SECRET is not set on the Worker.', 500);
        if (!/^[A-Za-z0-9_-]{3,40}$/.test(o.eventId || '')) return fail('Bad event id');
        const u = new URL(req.url), origin = dev(env) ? u.origin : 'https://' + u.host, links = [], anchors = [];
        for (const op of ev.options.slice(0, 5)) {
          if (!/^[a-e]$/.test(op.id)) return fail('Bad option');
          const name = String(op.label).slice(0, 80) + (op.sub ? ' - ' + String(op.sub).slice(0, 120) : '');
          const url = origin + '/r/' + o.eventId + '/' + op.id + '/' + await sign(env, o.eventId, op.id);
          links.push('  ' + name + '\n  ' + url);
          anchors.push(`<p style="margin:0 0 12px"><a href="${esc(url)}">${esc(name)}</a></p>`);
        }
        const intro = auto ? 'Optional: you can approve this work order authorization, but you do not have to. It is already auto-approved (no login needed):' : 'One-click approval (no login needed):';
        body += '\n\n' + intro + '\n\n' + links.join('\n\n');
        optHtml = `<p style="white-space:pre-wrap">${esc(o.body)}</p><p>${intro}</p>${anchors.join('')}`;
      }
      let files; try { files = readAttachments(o.attachments); } catch (e) { return fail(e.message); }
      const day = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      const fmtDay = iso => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', dateStyle: 'long' });
      const fmt2 = n => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const cleanItems = qi => {
        if (!Array.isArray(qi) || !qi.length || qi.length > 8 || qi.some(i => !i || typeof i.d !== 'string' || i.d.length > 200 || typeof i.a !== 'number' || !isFinite(i.a) || i.a < 0 || i.a > 1e7)) return null;
        const items = qi.map(i => ({ d: i.d, a: Math.round(i.a * 100) / 100 }));
        return { items, total: Math.round(items.reduce((t, i) => t + i.a, 0) * 100) / 100 };
      };
      // The PDF is built here from the data (never trust a file from the browser), attached, and a copy is filed in Drive.
      let pdf = null, quote = null, authorization = null;
      if (auto) {
        // Authorization with no owner approval: only allowed under the limit, and the limit is enforced here, not in the page.
        if (!/^[A-Za-z0-9_-]{3,40}$/.test(o.eventId || '')) return fail('Bad event id');
        const au = ev && ev.auth, ci = au && cleanItems(au.items);
        if (!ci || !(ci.total > 0)) return fail('Add at least one line item with an amount.');
        const lim = authLimit(env);
        if (ci.total >= lim) return fail('This is ' + fmt2(ci.total) + '. Work of ' + money(lim) + ' or more needs the owner\'s approval: use Schedule maintenance to send a quote for approval.', 422);
        const start = /^\d{4}-\d{2}-\d{2}$/.test(au.start || '') ? au.start : '', days = Math.round(Number(au.days));
        if (!start || !(days >= 1 && days <= 365)) return fail('Add a planned start date and number of days.');
        const number = 'WOA-' + o.tail + '-' + day.replace(/-/g, '') + '-' + o.eventId.replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase();
        const bytes = buildAuthorizationPdf({ number, tail: o.tail, owner: ac.owner, date: fmtDay(day), window: fmtDay(start) + ' for ' + days + ' day' + (days > 1 ? 's' : ''), description: String(au.desc || '').slice(0, 4000),
          items: ci.items, total: ci.total, fmt: fmt2, noApproval: true, limit: lim, issuedBy: who.email });
        pdf = { name: `${o.tail} Work Order Authorization ${day} (auto-approved ${lim % 1000 === 0 ? 'under' + lim / 1000 + 'k' : 'under' + lim}).pdf`, bytes, type: 'application/pdf' };
        quote = { items: ci.items, total: ci.total, valid: '' };
        authorization = { t: now, number, name: pdf.name, by: who.email, noApproval: true, limit: lim, total: ci.total, start, days, drive: null, driveError: null };
      } else if (ev && ev.quote) {
        const ci = cleanItems(ev.quote.items); if (!ci) return fail('Bad quote');
        const valid = /^\d{4}-\d{2}-\d{2}$/.test(ev.quote.valid || '') ? ev.quote.valid : '';
        quote = { items: ci.items, total: ci.total, valid };
        const bytes = buildQuotePdf({ tail: o.tail, owner: ac.owner, date: fmtDay(day), valid: valid && fmtDay(valid), description: String(ev.desc || '').slice(0, 4000), items: ci.items, total: ci.total,
          fmt: fmt2, windows: withOpts ? ev.options.slice(0, 5).map(op => String(op.label).slice(0, 40) + (op.sub ? ': ' + String(op.sub).slice(0, 120) : '')) : [] });
        pdf = { name: `${o.tail} Quote ${day} ($${ci.total.toFixed(2)}).pdf`, bytes, type: 'application/pdf' };
      }
      const atts = (pdf ? [pdf] : []).concat(files);
      if (atts.length) body += '\n\nAttached: ' + atts.map(x => x.name).join(', ');
      const html = optHtml && `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${optHtml}${atts.length ? '<p>Attached: ' + esc(atts.map(x => x.name).join(', ')) + '</p>' : ''}</body></html>`;
      let token, id;
      try { token = await googleToken(env); id = await gmailSend(env, token, to, o.subject, body, atts, html); } catch (e) { return fail(e.message, 502); }
      // The email is out. Filing in Drive is best effort: a Drive problem must not hide that the owner was emailed.
      let drive = null, driveError = null;
      if (pdf) { try { drive = await fileToDrive(env, token, o.tail, pdf.name, pdf.bytes); } catch (e) { driveError = e.message; } }
      if (authorization) { authorization.drive = drive; authorization.driveError = driveError; }
      const filesOut = [];
      for (const f of files) {
        const r = { name: f.name, size: f.bytes.length, drive: null, driveError: null };
        try { r.drive = await fileToDrive(env, token, o.tail, `${o.tail} Supporting ${day} - ${f.name}`, f.bytes, f.type); } catch (e) { r.driveError = e.message; }
        filesOut.push(r);
      }
      const extra = {};
      if (quote) extra.quote = quote;
      if (pdf && !auto) Object.assign(extra, { attachment: pdf.name, drive, driveError });
      if (authorization) extra.authorization = authorization;
      if (filesOut.length) extra.files = filesOut;
      // The Worker records the email in the log itself, in the same request that sent it, so a closed tab can never leave a sent email unlogged.
      await db.prepare('INSERT OR IGNORE INTO events(id,tail,t,data) VALUES(?,?,?,?)').bind(o.eventId, o.tail, now, JSON.stringify(Object.assign({ body: o.body }, ev, extra, { kind: 'out', title: (ev && ev.title) || o.subject, to }))).run();
      await db.prepare('INSERT INTO sends(t,tail,to_email,gmail_id) VALUES(?,?,?,?)').bind(now, o.tail, to, id).run();
      return json({ ok: true, id, t: now, to, quote, attachment: pdf && !auto ? pdf.name : null, drive: auto ? null : drive, driveError: auto ? null : driveError, authorization, files: filesOut });
    }
    if (req.method === 'POST' && p === '/api/authorization') {
      let o; try { o = await req.json(); } catch { return fail('Bad JSON'); }
      if (!o || !/^[A-Za-z0-9_-]{3,40}$/.test(o.eventId || '')) return fail('Bad event id');
      const row = await db.prepare('SELECT id,tail,t,data FROM events WHERE id=?').bind(o.eventId).first(); if (!row) return fail('Quote not found', 404);
      const d = JSON.parse(row.data);
      if (!d.quote || !d.reply || !d.reply.signer || !d.reply.choice) return fail('The owner has not signed an approval for this quote yet.', 409);
      if (d.authorization) return json({ ok: true, authorization: d.authorization, existing: true });
      const dd = await db.prepare('SELECT data FROM doc WHERE id=1').first();
      const ac = dd && (JSON.parse(dd.data).ac || []).find(a => a.tail === row.tail);
      const opt = (d.options || []).find(x => x.id === d.reply.choice), r = d.reply, now = Date.now();
      const day = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), number = 'WOA-' + row.tail + '-' + day.replace(/-/g, '') + '-' + o.eventId.replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase();
      const bytes = buildAuthorizationPdf({ number, tail: row.tail, owner: ac && ac.owner, date: new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', dateStyle: 'long' }),
        window: opt ? opt.label + (opt.sub ? ': ' + opt.sub : '') : '', description: String(d.desc || '').slice(0, 4000), items: d.quote.items, total: d.quote.total,
        fmt: n => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), signer: r.signer,
        signLines: ['Signed electronically by ' + r.signer + ' on ' + etTime(r.t), 'IP address: ' + (r.ip || 'unknown'), 'Approval reference: ' + o.eventId + '-' + String(r.hash || '').slice(0, 12), 'The typed name is the owner\'s electronic signature.'] });
      const name = `${row.tail} Work Order Authorization ${day}.pdf`;
      let drive; try { drive = await fileToDrive(env, await googleToken(env), row.tail, name, bytes); } catch (e) { return fail('Could not file it in Drive: ' + e.message, 502); }
      d.authorization = { t: now, number, name, drive, by: who.email };
      const up = await db.prepare('UPDATE events SET data=? WHERE id=? AND data=?').bind(JSON.stringify(d), o.eventId, row.data).run();
      if (!(up.meta && up.meta.changes === 1)) return fail('That quote changed while the authorization was being created. Reload and check Drive before trying again.', 409);
      return json({ ok: true, authorization: d.authorization });
    }
    return fail('Not found', 404);
  }
};
