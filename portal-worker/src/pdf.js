// Minimal dependency-free PDF writer for the maintenance quote (Helvetica, US Letter, auto page breaks).
const W = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,
  1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,
  333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584]; // chars 32..126
const PAGE_W = 612, PAGE_H = 792, MARGIN = 54;

// Helvetica is a WinAnsi font: map to printable ASCII so nothing renders as garbage.
const clean = s => String(s == null ? '' : s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
  .replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/[^\x20-\x7e\n]/g, '?');
const pdfStr = s => '(' + s.replace(/[\\()]/g, '\\$&') + ')';
const textW = (s, size, bold) => { let w = 0; for (const ch of s) { const c = ch.charCodeAt(0); w += (c >= 32 && c <= 126 ? W[c - 32] : 556); } return w * size / 1000 * (bold ? 1.07 : 1); };

function wrap(s, size, maxW) {
  const out = [];
  for (const para of clean(s).split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      let w = word;
      while (textW(w, size) > maxW) { // break an over-long word
        let n = w.length; while (n > 1 && textW(w.slice(0, n), size) > maxW) n--;
        if (line) { out.push(line); line = ''; }
        out.push(w.slice(0, n)); w = w.slice(n);
      }
      const t = line ? line + ' ' + w : w;
      if (line && textW(t, size) > maxW) { out.push(line); line = w; } else line = t;
    }
    out.push(line);
  }
  return out;
}

// Documents are lists of blocks, so a new template is just a new list:
//   {t:'meta', rows:[[label, value]]}  {t:'h', text}  {t:'p', text, small}  {t:'items', items, total, fmt, totalLabel}
//   {t:'sig', name, lines:[]}  {t:'blank', rows:[label]}  (blank = a labelled line to fill in by hand)
export function renderPdf({ title, tail, footer, blocks }) {
  const pages = []; let cur, y;
  const GREY = [0.36, 0.42, 0.48];
  const newPage = () => { cur = []; pages.push(cur); y = PAGE_H - MARGIN; };
  const text = (s, x, size, bold, rgb, align, font) => {
    s = clean(s); const w = textW(s, size, bold); if (align === 'right') x -= w;
    const [r, g, b] = rgb || [0.08, 0.12, 0.18];
    cur.push(`${r} ${g} ${b} rg BT /${font || (bold ? 'F2' : 'F1')} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td ${pdfStr(s)} Tj ET`);
  };
  const rule = (yy, rgb, x1, x2) => { const [r, g, b] = rgb || [0.85, 0.87, 0.9]; cur.push(`${r} ${g} ${b} RG 0.7 w ${x1 || MARGIN} ${yy.toFixed(2)} m ${x2 || PAGE_W - MARGIN} ${yy.toFixed(2)} l S`); };
  const need = h => { if (y - h < MARGIN + 30) newPage(); };
  const para = (s, size, gap, rgb) => { for (const l of wrap(s, size, PAGE_W - 2 * MARGIN)) { need(size + 4); y -= size + 3; text(l, MARGIN, size, false, rgb); } y -= gap || 0; };

  newPage();
  cur.push(`0.85 0.51 0.17 rg ${MARGIN} ${PAGE_H - MARGIN - 4} ${PAGE_W - 2 * MARGIN} 3 re f`);
  y -= 26; text('On The Rise Ventures', MARGIN, 18, true);
  text(title, PAGE_W - MARGIN, 11, true, GREY, 'right');
  y -= 16; text('Aircraft management', MARGIN, 10, false, GREY); y -= 24;

  for (const b of blocks) {
    if (b.t === 'meta') {
      for (const [k, v] of b.rows) { need(20); text(k, MARGIN, 10, false, GREY); text(v, MARGIN + 105, 11, true); y -= 17; }
      y -= 6; rule(y + 8);
    } else if (b.t === 'h') { need(40); y -= 18; text(b.text, MARGIN, 12, true); y -= 2; }
    else if (b.t === 'p') { para(b.text, b.small ? 9 : 10.5, b.small ? 4 : 8, b.small ? GREY : null); }
    else if (b.t === 'items') {
      need(40); y -= 4; rule(y);
      for (const it of b.items) {
        const lines = wrap(it.d, 10.5, PAGE_W - 2 * MARGIN - 110);
        need(lines.length * 14 + 8);
        y -= 15; text(lines[0], MARGIN, 10.5); text(b.fmt(it.a), PAGE_W - MARGIN, 10.5, false, null, 'right');
        for (const l of lines.slice(1)) { y -= 13; text(l, MARGIN, 10.5); }
        y -= 5; rule(y);
      }
      need(34); y -= 20; text(b.totalLabel || 'Total', MARGIN, 12, true); text(b.fmt(b.total), PAGE_W - MARGIN, 14, true, null, 'right'); y -= 8;
    } else if (b.t === 'sig') {
      need(90); y -= 28; text(b.name, MARGIN + 6, 22, false, [0.1, 0.16, 0.3], null, 'F3'); rule(y - 5, [0.08, 0.12, 0.18], MARGIN, MARGIN + 270); y -= 8;
      for (const l of b.lines) { y -= 13; text(l, MARGIN, 9, false, GREY); }
      y -= 6;
    } else if (b.t === 'blank') {
      for (const label of b.rows) { need(30); y -= 26; text(label, MARGIN, 10, false, GREY); rule(y - 3, [0.55, 0.6, 0.65], MARGIN + 130, MARGIN + 330); }
      y -= 6;
    }
  }

  pages.forEach((p, i) => { cur = p; y = 36; text('On The Rise Ventures  |  ' + footer + '  |  Page ' + (i + 1) + ' of ' + pages.length, MARGIN, 8, false, [0.5, 0.55, 0.6]); });

  // Objects: 1 catalog, 2 pages, 3-5 fonts (regular, bold, italic), then page/content pairs.
  const font = n => `<< /Type /Font /Subtype /Type1 /BaseFont /${n} /Encoding /WinAnsiEncoding >>`;
  const objs = [null, null, font('Helvetica'), font('Helvetica-Bold'), font('Helvetica-Oblique')];
  const kids = [];
  pages.forEach(p => {
    const content = p.join('\n'), pi = objs.length + 1, ci = pi + 1; kids.push(pi + ' 0 R');
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${ci} 0 R >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  objs[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`;
  let out = '%PDF-1.4\n'; const off = [];
  objs.forEach((o, i) => { off.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const u8 = new Uint8Array(out.length); for (let i = 0; i < out.length; i++) u8[i] = out.charCodeAt(i) & 0xff; // all ASCII by construction
  return u8;
}

export function buildQuotePdf(q) {
  const blocks = [{ t: 'meta', rows: [['Aircraft', q.tail], ['Prepared for', q.owner || ''], ['Date', q.date]].concat(q.valid ? [['Valid through', q.valid]] : []) },
    { t: 'h', text: 'Work to be performed' }, { t: 'p', text: q.description || '' },
    { t: 'h', text: 'Quote' }, { t: 'items', items: q.items, total: q.total, fmt: q.fmt },
    { t: 'p', text: 'This is an estimate. We will contact you before any work that would materially change the total.', small: true }];
  if (q.windows && q.windows.length) {
    blocks.push({ t: 'h', text: 'Downtime options' }); q.windows.forEach(w => blocks.push({ t: 'p', text: w }));
    blocks.push({ t: 'p', text: 'To approve, use the one-click link for your preferred window in the email this quote came with.', small: true });
  }
  return renderPdf({ title: 'MAINTENANCE QUOTE', tail: q.tail, footer: q.tail + ' quote', blocks });
}

// Work order authorization. Two kinds: signed by the owner (button after they approve a quote), or auto-approved under the no-approval limit.
// Placeholder layout: swap the blocks to change the template.
export function buildAuthorizationPdf(a) {
  const blocks = [{ t: 'meta', rows: [['Authorization no.', a.number], ['Aircraft', a.tail], ['Owner', a.owner || ''], ['Date issued', a.date], [a.noApproval ? 'Planned work' : 'Approved window', a.window || 'Not specified']] },
    { t: 'h', text: 'Work authorized' }, { t: 'p', text: a.description || '' },
    { t: 'h', text: a.noApproval ? 'Authorized work' : 'Approved quote' }, { t: 'items', items: a.items, total: a.total, fmt: a.fmt, totalLabel: 'Authorized not-to-exceed total' },
    { t: 'p', text: 'Work is limited to the scope above. Any change that would raise the total needs the owner\'s approval before the work is done.', small: true }];
  if (a.noApproval) {
    blocks.push({ t: 'h', text: 'Auto-approved' },
      { t: 'p', text: `Auto-approved: this work is under ${a.fmt(a.limit).replace(/\.00$/, '')}, so it does not require owner approval. The owner was notified by email when this authorization was issued, and may approve it but is not required to.` },
      { t: 'p', text: 'Issued by On The Rise Ventures' + (a.issuedBy ? ' (' + a.issuedBy + ')' : '') + ' on ' + a.date + '.', small: true });
  } else blocks.push({ t: 'h', text: 'Owner authorization' }, { t: 'sig', name: a.signer, lines: a.signLines });
  blocks.push({ t: 'h', text: 'Shop use' }, { t: 'blank', rows: ['Work order no.', 'Assigned technician', 'Work started', 'Work completed'] });
  return renderPdf({ title: 'WORK ORDER AUTHORIZATION', tail: a.tail, footer: a.tail + ' work order authorization ' + a.number, blocks });
}
