// Google Drive filing: <root folder>/<TAIL>/<file>. Uses the same OAuth refresh token as Gmail.
// Folder ids are cached in D1 (drive_folders) so a tail never gets duplicate folders.
const FOLDER = 'application/vnd.google-apps.folder';
const q = s => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";

function bases(env) {
  const d = env.ENVIRONMENT === 'dev';
  return { api: (d && env.DRIVE_API_BASE) || 'https://www.googleapis.com/drive/v3', up: (d && env.DRIVE_UPLOAD_BASE) || 'https://www.googleapis.com/upload/drive/v3' };
}
async function gj(r, what) {
  if (!r.ok) { let m = ''; try { m = (await r.json()).error.message; } catch {} const e = new Error(`Drive ${what} failed (${r.status})${m ? ': ' + m : ''}`); e.status = r.status; throw e; }
  return r.json();
}
const auth = tok => ({ authorization: 'Bearer ' + tok });
const SHARED = 'supportsAllDrives=true';

async function findFolder(env, tok, name, parent) {
  const b = bases(env);
  const query = `mimeType='${FOLDER}' and trashed=false and name=${q(name)}` + (parent ? ` and ${q(parent)} in parents` : " and 'root' in parents");
  const j = await gj(await fetch(`${b.api}/files?${SHARED}&includeItemsFromAllDrives=true&fields=files(id)&pageSize=1&q=${encodeURIComponent(query)}`, { headers: auth(tok) }), 'folder lookup');
  return j.files && j.files[0] && j.files[0].id;
}
async function makeFolder(env, tok, name, parent) {
  const b = bases(env);
  const j = await gj(await fetch(`${b.api}/files?${SHARED}&fields=id`, { method: 'POST', headers: { ...auth(tok), 'content-type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, parents: parent ? [parent] : undefined }) }), 'folder create');
  return j.id;
}
async function folderId(env, db, tok, key, name, parent, fresh) {
  if (!fresh) { const c = await db.prepare('SELECT id FROM drive_folders WHERE k=?').bind(key).first(); if (c) return c.id; }
  const id = (await findFolder(env, tok, name, parent)) || (await makeFolder(env, tok, name, parent));
  await db.prepare('INSERT INTO drive_folders(k,id) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET id=excluded.id').bind(key, id).run();
  return id;
}

async function upload(env, tok, folder, name, bytes, mimeType) {
  const b = bases(env), bd = 'otrv' + crypto.randomUUID().replace(/-/g, '');
  const meta = JSON.stringify({ name, parents: [folder] });
  const head = new TextEncoder().encode(`--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bd}\r\nContent-Type: ${mimeType}\r\n\r\n`);
  const tail = new TextEncoder().encode(`\r\n--${bd}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length); body.set(head); body.set(bytes, head.length); body.set(tail, head.length + bytes.length);
  return gj(await fetch(`${b.up}/files?uploadType=multipart&${SHARED}&fields=id,name,webViewLink`, { method: 'POST', headers: { ...auth(tok), 'content-type': `multipart/related; boundary=${bd}` }, body }), 'upload');
}

// Files `bytes` under <root>/<tail>/. Returns { id, name, url }.
export async function fileToDrive(env, tok, tail, name, bytes, mimeType = 'application/pdf') {
  const db = env.DB, run = async fresh => {
    const root = env.DRIVE_ROOT_FOLDER_ID || await folderId(env, db, tok, 'root', env.DRIVE_ROOT_NAME || 'OTRV Aircraft', null, fresh);
    const plane = await folderId(env, db, tok, 'tail:' + root + ':' + tail, tail, root, fresh);
    return upload(env, tok, plane, name, bytes, mimeType);
  };
  let f;
  try { f = await run(false); } catch (e) { if (e.status === 404 || e.status === 403) f = await run(true); else throw e; } // cached folder was deleted or moved: look up again once
  return { id: f.id, name: f.name, url: f.webViewLink || 'https://drive.google.com/file/d/' + f.id + '/view' };
}
