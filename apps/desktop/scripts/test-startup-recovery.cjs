const {app,BrowserWindow}=require('electron');
const {createServer}=require('node:http');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const userData=fs.mkdtempSync(path.join(os.tmpdir(),'nexplay-boot-test-'));
app.setPath('userData',userData);
// Keep this isolated regression test invisible on the user's desktop.
app.on('browser-window-created',(_,window)=>{window.show=()=>{};window.showInactive=()=>{};});
let health='offline',pageHealthy=true;
const server=createServer((req,res)=>{
 if(req.url==='/api/health'){
  if(health==='ready'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({status:'ok'}));return;}
  res.writeHead(health==='html'?200:503,{'content-type':'text/html'});res.end('<html><body>Gateway starting</body></html>');return;
 }
 if(health==='offline'||!pageHealthy){res.writeHead(503,{'content-type':'text/html'});res.end('<html><body><script src="https://cdn.ngrok.com/not-the-app.js"></script></body></html>');return;}
 res.writeHead(200,{'content-type':'text/html'});res.end('<!doctype html><html><body><main id="startup-ready">NexPlay boot recovery verified</main></body></html>');
});
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(predicate,timeout=12000){const end=Date.now()+timeout;while(Date.now()<end){if(await predicate())return;await delay(150)}throw Error('Expected startup recovery state was not reached')}
function offlineWindow(){return BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('/suspensao/suspensao.html'))}
function onlineWindow(){return BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith(process.env.NEXPLAY_APP_URL))}
server.listen(0,'127.0.0.1',async()=>{
 try{
  process.env.NEXPLAY_APP_URL='http://127.0.0.1:'+server.address().port;
  const mainPath=process.env.NEXPLAY_TEST_MAIN||path.resolve(__dirname,'../dist/main.js');
  require(mainPath);
  await until(()=>Boolean(offlineWindow()));console.log('PASS early startup gateway failure shows bundled offline screen');
  health='html';await delay(6200);assert.ok(offlineWindow(),'HTTP 200 with gateway HTML must not be treated as a healthy app');console.log('PASS gateway HTML cannot masquerade as app health');
  health='ready';await until(async()=>{const w=onlineWindow();return w&&await w.webContents.executeJavaScript("Boolean(document.getElementById('startup-ready'))").catch(()=>false)});console.log('PASS app recovers automatically after server becomes ready');
  pageHealthy=false;onlineWindow().webContents.reload();await until(()=>Boolean(offlineWindow()));console.log('PASS HTTP error page returns to bundled offline screen');
  pageHealthy=true;await until(async()=>{const w=onlineWindow();return w&&await w.webContents.executeJavaScript("Boolean(document.getElementById('startup-ready'))").catch(()=>false)});console.log('PASS app recovers again after page becomes available');
  console.log('STARTUP_RECOVERY_REGRESSION_VERIFIED');server.closeAllConnections();server.close();app.exit(0);
 }catch(e){console.error('STARTUP_REGRESSION_FAILED: '+e.message);server.closeAllConnections();server.close();app.exit(1);}
});
