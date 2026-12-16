// Local-only fake Gmail + Google token server for testing. Writes sent mail to /tmp/sent.log. Run: node dev/mock-gmail.js
const http=require('http'),fs=require('fs');
http.createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{
 if(q.url==='/token'){r.setHeader('content-type','application/json');return r.end(JSON.stringify({access_token:'tok'}))}
 if(q.url.endsWith('/messages/send')){const j=JSON.parse(b);fs.appendFileSync('/tmp/sent.log',Buffer.from(j.raw,'base64url').toString()+'\n=====\n');r.setHeader('content-type','application/json');return r.end(JSON.stringify({id:'gm'+Date.now()}))}
 r.statusCode=404;r.end()})}).listen(8799);
