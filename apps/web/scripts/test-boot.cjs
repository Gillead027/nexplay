// Real renderer, isolated profile and local fake API. No user account or live server.
const {app,BrowserWindow}=require('electron');
const {createServer}=require('node:http');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
app.setPath('userData',fs.mkdtempSync(path.join(os.tmpdir(),'nexplay-web-boot-')));
let sessionMode='unavailable',window;
const dist=path.resolve(__dirname,'../dist');
const server=createServer((req,res)=>{
 const url=new URL(req.url,'http://localhost');
 if(url.pathname==='/api/session'){
  if(sessionMode==='html'){res.writeHead(200,{'content-type':'text/html'});return res.end('<html>Gateway</html>');}
  res.writeHead(sessionMode==='signed-out'?401:503,{'content-type':'application/json'});
  return res.end(JSON.stringify({error:sessionMode==='signed-out'?'Entre novamente.':'Servidor temporariamente indisponível.'}));
 }
 if(url.pathname.startsWith('/api/')){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify(url.pathname==='/api/health'?{status:'ok'}:{open:false}));}
 const filename=path.resolve(dist,'.'+(url.pathname==='/'?'/index.html':url.pathname));
 if(!filename.startsWith(dist+path.sep)||!fs.existsSync(filename)||!fs.statSync(filename).isFile()){res.writeHead(404);return res.end();}
 const types={'.js':'application/javascript','.css':'text/css','.html':'text/html','.wasm':'application/wasm','.png':'image/png'};
 res.writeHead(200,{'content-type':types[path.extname(filename)]||'application/octet-stream'});fs.createReadStream(filename).pipe(res);
});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(expression){for(let i=0;i<80;i++){if(await window.webContents.executeJavaScript(expression).catch(()=>false))return;await delay(100)}throw Error('UI did not reach expected state: '+expression)}
async function run(){
 try{
  await app.whenReady();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  window=new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  await window.loadURL('http://127.0.0.1:'+server.address().port);
  await until("Boolean(document.querySelector('.error-page'))");
  assert.equal(await window.webContents.executeJavaScript("Boolean(document.querySelector('.entry-form'))"),false);
  console.log('PASS 503 shows retry screen without pretending the account signed out');
  sessionMode='html';await window.webContents.executeJavaScript("document.querySelector('.error-page button').click()");
  await until("Boolean(document.querySelector('.error-page')) && document.body.textContent.includes('inesperada')");
  console.log('PASS gateway HTML is rejected by the real renderer');
  sessionMode='signed-out';await window.webContents.executeJavaScript("document.querySelector('.error-page button').click()");
  await until("Boolean(document.querySelector('.entry-form'))");
  assert.equal(await window.webContents.executeJavaScript("Boolean(document.querySelector('.error-page'))"),false);
  console.log('PASS retry recovers and a genuine 401 opens the normal login screen');
  console.log('WEB_BOOT_REGRESSION_VERIFIED');server.closeAllConnections();server.close();app.exit(0);
 }catch(error){console.error(error);server.closeAllConnections();server.close();app.exit(1)}
}
void run();
