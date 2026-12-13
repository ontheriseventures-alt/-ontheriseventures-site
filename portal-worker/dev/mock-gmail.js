// Local-only fake Google (token + Gmail + Drive) for testing. Sent mail goes to /tmp/sent.log, Drive uploads to /tmp/drive-files/.
// Run: node dev/mock-gmail.js
const http=require('http'),fs=require('fs');
const folders=[],files=[];let n=0;fs.mkdirSync('/tmp/drive-files',{recursive:true});
const json=(r,o,s)=>{r.statusCode=s||200;r.setHeader('content-type','application/json');r.end(JSON.stringify(o))};
http.createServer((q,r)=>{const c=[];q.on('data',d=>c.push(d));q.on('end',()=>{const buf=Buffer.concat(c),b=buf.toString('latin1'),u=new URL(q.url,'http://x');
 if(u.pathname==='/token')return json(r,{access_token:'tok'});
 if(u.pathname.endsWith('/messages/send')){const j=JSON.parse(b);fs.appendFileSync('/tmp/sent.log',Buffer.from(j.raw,'base64url').toString('latin1')+'\n=====\n');return json(r,{id:'gm'+Date.now()})}
 if(u.pathname==='/drive/v3/files'&&q.method==='GET'){const s=u.searchParams.get('q')||'',name=(s.match(/name='((?:\\.|[^'])*)'/)||[])[1],par=(s.match(/'([^']+)' in parents/)||[])[1];
   return json(r,{files:folders.filter(f=>f.name===name&&f.parent===par).map(f=>({id:f.id}))})}
 if(u.pathname==='/drive/v3/files'&&q.method==='POST'){const j=JSON.parse(b),id='fld'+(++n);folders.push({id,name:j.name,parent:(j.parents||['root'])[0]});return json(r,{id})}
 if(u.pathname==='/upload/drive/v3/files'){const hdrEnd=buf.indexOf('\r\n\r\n'),meta=JSON.parse(buf.subarray(hdrEnd+4,buf.indexOf('\r\n--otrv',hdrEnd)).toString()),i=buf.indexOf('\r\n\r\n',buf.indexOf('\r\n--otrv',hdrEnd))+4,e=buf.lastIndexOf('\r\n--otrv'),id='file'+(++n);
   const par=folders.find(f=>f.id===meta.parents[0]);fs.writeFileSync('/tmp/drive-files/'+id+'-'+meta.name.replace(/[^\w.-]/g,'_'),buf.subarray(i,e));files.push({id,name:meta.name,folder:par&&par.name});
   fs.writeFileSync('/tmp/drive-files/index.json',JSON.stringify({folders,files},null,1));return json(r,{id,name:meta.name,webViewLink:'https://drive.google.com/file/d/'+id+'/view'})}
 r.statusCode=404;r.end()})}).listen(8799);
