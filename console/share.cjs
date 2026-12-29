// Only serves the signed, bundled mobile package. No access to the pairing data.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const QR=require('node:module').createRequire(path.join(process.cwd(),'bridge.mjs'))('qrcode');
const host=process.argv[2],name='Codex-iO-Mac-0.2.40.rpk';
if(!require('node:net').isIPv4(host)||!/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(host)||
    !Object.values(require('node:os').networkInterfaces()).flat().some(n=>!n.internal&&n.address===host))process.exit(4);
const payload=fs.readFileSync(path.join(__dirname,name));
if (crypto.createHash('sha256').update(payload).digest('hex')!=='__RPK_SHA256__')process.exit(2);
const route='/'+crypto.randomBytes(24).toString('hex')+'/'+name;
const server=http.createServer({requestTimeout:6000,headersTimeout:5000},(req,res)=>{
  const ip=req.socket.remoteAddress||'';
  if(!/^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.)/.test(ip) ||
    !['GET','HEAD'].includes(req.method) || req.url!==route){
    res.writeHead(404,{Connection:'close'});res.end();return;
  }
  res.writeHead(200,{'Content-Disposition':'attachment; filename="'+name+'"','Content-Type':'application/octet-stream','Content-Length':payload.length,'Cache-Control':'no-store','Connection':'close','X-Content-Type-Options':'nosniff'});
  res.end(req.method==='HEAD'?undefined:payload);
});
server.maxConnections=8;
server.setTimeout(7000,s=>s.destroy());
function stop(){server.close();server.closeAllConnections();process.exit(0);}
process.stdin.on('end',stop).resume();
process.on('SIGTERM',stop);
server.on('error',()=>process.exit(3));
server.listen(0,host,async()=>{
 const png=await QR.toBuffer('http://'+host+':'+server.address().port+route,{width:680,margin:4,errorCorrectionLevel:'M'});
 const header=Buffer.alloc(4);header.writeUInt32BE(png.length);process.stdout.write(Buffer.concat([header,png]));
 setTimeout(stop,600000);
});
