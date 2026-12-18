/**
 * 本地夹具。页面上的点击、输入、弹框和提交都 POST 到 /event。
 * 回归以这份日志为页面副作用，不拿工具 success 单独当通过。
 */
import { createServer } from 'node:http'

function shell(title, body) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:sans-serif;margin:16px} button,input,textarea,select{margin:4px}</style>
${body}
<pre id="out"></pre>
<script>
const PAGE=${JSON.stringify(title)};
window.mark=function(event, extra){
  const row=Object.assign({t:Date.now(),event}, extra||{});
  const out=document.getElementById('out');
  if(out) out.textContent=(out.textContent?out.textContent+'\\n':'')+JSON.stringify(row);
  fetch('/event',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({page:PAGE},row))}).catch(()=>{});
};
</script>`
}

function pages() {
  const map = new Map()
  map.set('/', shell('首页', '<p>夹具首页</p><a id="to-buttons" href="/buttons">去按钮页</a>'))
  map.set('/buttons', shell('按钮页', `
<button id="plain" type="button" onclick="mark('click',{id:'plain'})">普通按钮</button>
<button id="s1" type="button" onclick="mark('click',{id:'s1'})">保存</button>
<button id="s2" type="button" onclick="mark('click',{id:'s2'})">保存</button>
<button id="gen" type="button" onclick="const b=document.createElement('button'); b.id='dyn'; b.type='button'; b.textContent='新按钮'; b.onclick=()=>mark('click',{id:'dyn'}); document.body.insertBefore(b, document.getElementById('out')); mark('generated',{id:'dyn'})">生成</button>
<button id="kill" type="button" onclick="const n=document.getElementById('reborn'); if(n) n.remove(); const b=document.createElement('button'); b.id='reborn'; b.type='button'; b.textContent='重生按钮'; b.onclick=()=>mark('click',{id:'reborn'}); document.body.insertBefore(b, document.getElementById('out')); mark('recreated',{id:'reborn'})">删除并重建</button>
<button id="go-a" type="button" onclick="mark('click',{id:'go-a'})">前往甲</button>
<button id="go-b" type="button" onclick="mark('click',{id:'go-b'})">前往乙</button>
<button id="swap" type="button" onclick="const a=document.getElementById('go-a'); const b=document.getElementById('go-b'); a.parentNode.insertBefore(b,a); mark('reordered',{})">交换顺序</button>
<button id="hide" type="button" onclick="document.getElementById('hidden-target').style.display='none'; mark('hidden',{})">隐藏目标</button>
<button id="hidden-target" type="button" onclick="mark('click',{id:'hidden-target'})">可隐藏按钮</button>
<button id="cover" type="button" onclick="const d=document.createElement('div'); d.id='mask'; d.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:5'; d.onclick=()=>mark('click',{id:'mask'}); document.body.appendChild(d); mark('covered',{})">盖住页面</button>
<button id="under" type="button" onclick="mark('click',{id:'under'})">被盖按钮</button>
<button id="dis" type="button" disabled onclick="mark('click',{id:'dis'})">禁用按钮</button>
<button id="aria" type="button" aria-disabled="true" onclick="mark('click',{id:'aria'})">无障碍禁用</button>
<div id="boxbtn" role="button" tabindex="0" onclick="mark('click',{id:'boxbtn'})">盒子按钮</div>
<button id="lab" type="button" onclick="mark('click',{id:'lab'})">标签按钮</button>
<input id="side" type="checkbox" aria-label="旁路勾选" onchange="mark('change',{id:'side',checked:this.checked})">
<button id="pe" type="button" style="pointer-events:none" onclick="mark('click',{id:'pe'})">点不着</button>
<button id="zero" type="button" style="width:0;height:0;padding:0;border:0;overflow:hidden" onclick="mark('click',{id:'zero'})">零尺寸</button>
<button id="remove" type="button" onclick="this.remove(); mark('click',{id:'remove'})">点后移除</button>
`))
  map.set('/frame-inner', shell('内框页', '<button id="in" type="button" onclick="mark(\'click\',{id:\'iframe-btn\'})">框内按钮</button>'))
  map.set('/frame', shell('框架页', '<iframe src="/frame-inner" title="内框" style="width:420px;height:180px"></iframe>'))
  map.set('/shadow', shell('影子页', `<div id="host"></div><script>
const root=document.getElementById('host').attachShadow({mode:'open'});
const b=document.createElement('button'); b.type='button'; b.textContent='影子按钮';
b.onclick=()=>window.mark('click',{id:'shadow'}); root.appendChild(b);
const closed=document.createElement('div'); closed.id='closed-host'; document.body.insertBefore(closed, document.getElementById('out'));
const croot=closed.attachShadow({mode:'closed'});
const c=document.createElement('button'); c.type='button'; c.textContent='封闭影子';
c.onclick=()=>window.mark('click',{id:'closed-shadow'}); croot.appendChild(c);
</script>`))
  map.set('/inputs', shell('输入页', `
<input id="text" aria-label="文本框" oninput="mark('input',{id:'text',value:this.value})">
<textarea id="area" aria-label="多行框" oninput="mark('input',{id:'area',value:this.value})"></textarea>
<div id="edit" contenteditable="true" role="textbox" aria-label="可编辑区" style="border:1px solid #999;min-height:40px" oninput="mark('input',{id:'edit',value:this.textContent})"></div>
<select id="sel" aria-label="下拉框" onchange="mark('change',{id:'sel',value:this.value})"><option value="red">红</option><option value="blue">蓝</option></select>
<label><input id="box" type="checkbox" onchange="mark('change',{id:'box',checked:this.checked})">勾选</label>
<input type="radio" name="color" id="ra" value="red" aria-label="红色" onchange="mark('change',{id:'ra',value:this.value})">
<input type="radio" name="color" id="rb" value="blue" aria-label="蓝色" onchange="mark('change',{id:'rb',value:this.value})">
<input id="num" type="number" aria-label="数字框" oninput="mark('input',{id:'num',value:this.value})">
<input id="preset" aria-label="已有内容" value="旧内容" oninput="mark('input',{id:'preset',value:this.value})">
<input id="zh" aria-label="中文框" oninput="mark('input',{id:'zh',value:this.value})">
<input id="clearme" aria-label="可清空" value="待清空" oninput="mark('input',{id:'clearme',value:this.value})">
<form onsubmit="mark('submit',{id:'form'}); return false"><input id="q" aria-label="检索" oninput="mark('input',{id:'q',value:this.value})"><button id="go" type="submit">提交检索</button></form>
<input id="a" aria-label="甲框" onfocus="mark('focus',{id:'a'})">
<input id="b" aria-label="乙框" onfocus="mark('focus',{id:'b'})">
<input id="controlled" aria-label="受控框" value="OLD">
<input id="disin" aria-label="禁用输入" disabled value="锁" oninput="mark('input',{id:'disin',value:this.value})">
<fieldset disabled><input id="fs" aria-label="分组禁用" value="组" oninput="mark('input',{id:'fs',value:this.value})"></fieldset>
<input id="ro" aria-label="只读框" readonly value="只读值" oninput="mark('input',{id:'ro',value:this.value})">
<input id="max" aria-label="限长框" maxlength="5" oninput="mark('input',{id:'max',value:this.value})">
<input id="pw" type="password" aria-label="密码框" oninput="mark('input',{id:'pw',value:this.value})">
<button id="vanish" type="button" onclick="this.remove(); mark('click',{id:'vanish'})">点后消失</button>
<button id="dbl" type="button" onclick="mark('click',{id:'dbl'})">双击目标</button>
<script>
const el=document.getElementById('controlled');
el.addEventListener('input',()=>{ el.dataset.state=el.value; mark('input',{id:'controlled',value:el.value}); });
</script>
`))
  map.set('/nav', shell('导航页', `
<a id="jump" href="/land">普通跳转</a>
<button id="spa" type="button" onclick="history.pushState({},'', '/nav/item'); document.getElementById('route').textContent='item'; mark('spa',{path:location.pathname})">站内路由</button>
<span id="route">home</span>
<button id="delay" type="button" onclick="setTimeout(()=>{ document.getElementById('route').textContent='延迟完成'; mark('delayed',{ok:true}) }, 400)">延迟标记</button>
<button id="ping" type="button" onclick="let n=0; const t=setInterval(()=>{ fetch('/ping').then(()=>{ n++; if(n>=3){ clearInterval(t); mark('pinged',{n}) } }) }, 80)">持续请求</button>
<button id="biz" type="button" onclick="fetch('/api/biz').then(r=>r.json()).then(j=>{ document.getElementById('route').textContent=j.reason; mark('biz',j) })">业务失败</button>
<button id="err" type="button" onclick="fetch('/api/fail').then(r=>{ document.getElementById('route').textContent='状态'+r.status; mark('http',{status:r.status}) })">请求失败</button>
<button id="slow" type="button" onclick="fetch('/api/slow').then(r=>r.text()).then(t=>{ document.getElementById('route').textContent=t; mark('slow',{t}) })">请求超时</button>
<a id="redir" href="/redir">多次重定向</a>
<button id="lazy" type="button" onclick="document.getElementById('below').textContent='懒加载完成'; mark('lazy',{})">懒加载</button>
<p id="below" style="margin-top:1400px">尚未加载</p>
<button id="more" type="button" onclick="const n=document.querySelectorAll('.row').length; const p=document.createElement('p'); p.className='row'; p.textContent='行'+(n+1); document.getElementById('rows').appendChild(p); mark('rows',{n:n+1})">再加一行</button>
<div id="rows"><p class="row">行1</p></div>
<button id="part" type="button" onclick="document.getElementById('part-text').textContent='已局部更新'; mark('partial',{})">局部更新</button>
<span id="part-text">旧段落</span>
<button id="hider" type="button" onclick="document.getElementById('gone').style.display='none'; mark('hidden',{})">藏起目标</button>
<button id="gone" type="button">将消失</button>
<button id="later" type="button" disabled>稍后可用</button>
<script>setTimeout(()=>{ const b=document.getElementById('later'); b.disabled=false; b.onclick=()=>mark('click',{id:'later'}); mark('enabled',{id:'later'}) }, 400)</script>
`))
  map.set('/land', shell('落地页', '<p id="landed">已经到达落地页</p><button id="landed-btn" type="button" onclick="mark(\'click\',{id:\'landed-btn\'})">落地按钮</button>'))
  map.set('/dialogs', shell('弹窗页', `
<button id="alert" type="button" onclick="alert('ALERT-MARKER'); mark('dialog',{type:'alert'})">弹出警告</button>
<button id="confirm" type="button" onclick="const ok=confirm('CONFIRM-MARKER'); mark('dialog',{type:'confirm',ok})">弹出确认</button>
<button id="prompt" type="button" onclick="const v=prompt('PROMPT-MARKER',''); mark('dialog',{type:'prompt',value:v})">弹出提问</button>
<button id="win" type="button" onclick="window.open('/popup','popup'); mark('opened-window',{})">打开新窗口</button>
<a id="blank" href="/popup" target="_blank">新标签链接</a>
<a id="down" href="/files/hello.txt" download="webops-e2e-hello.txt">下载文件</a>
<button id="mask" type="button" onclick="const d=document.createElement('div'); d.id='overlay'; d.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:5'; d.innerHTML='<button id=top type=button>遮罩按钮</button>'; d.querySelector('button').onclick=()=>mark('click',{id:'overlay-btn'}); document.body.appendChild(d); mark('overlay',{})">打开遮罩</button>
<button id="under2" type="button" onclick="mark('click',{id:'under2'})">遮罩下按钮</button>
<button id="nest" type="button" onclick="const a=document.createElement('div'); a.style.cssText='position:fixed;inset:0;background:rgba(0,0,255,.2);z-index:5'; const b=document.createElement('div'); b.style.cssText='position:fixed;inset:40px;background:rgba(255,0,0,.25);z-index:6'; b.innerHTML='<button type=button id=nest-btn>内层按钮</button>'; b.querySelector('button').onclick=()=>mark('click',{id:'nest-btn'}); a.appendChild(b); document.body.appendChild(a); mark('nested',{})">嵌套浮层</button>
<button id="block" type="button" onclick="document.body.style.pointerEvents='none'; mark('blocked',{})">阻止操作</button>
<button id="custom" type="button" onclick="const d=document.createElement('div'); d.id='custom'; d.tabIndex=-1; d.style.cssText='position:fixed;inset:40px;background:#fff;z-index:7;border:1px solid #333'; d.innerHTML='<p>自定义浮层</p>'; d.onkeydown=(e)=>{ if(e.key==='Escape'){ d.remove(); mark('escape',{}) } }; document.body.appendChild(d); d.focus(); mark('custom',{})">自定义浮层</button>
`))
  map.set('/popup', shell('弹出页', '<p id="popup-body">这是弹出页</p><button id="pop" type="button" onclick="mark(\'click\',{id:\'pop\'})">弹出页按钮</button>'))
  map.set('/recover', shell('恢复页', `
<button id="ok" type="button" onclick="mark('click',{id:'ok'})">恢复按钮</button>
<button id="other" type="button" onclick="mark('click',{id:'other'})">另一个按钮</button>
<input id="field" aria-label="恢复输入" oninput="mark('input',{id:'field',value:this.value})">
<button id="boom" type="button" onclick="mark('click',{id:'boom'})">会失败的引用不在这里</button>
`))
  map.set('/family', shell('家族页', '<button id="child" type="button" onclick="window.open(\'/popup\',\'child\'); mark(\'spawn\',{})">打开子标签</button>'))
  map.set('/files', shell('文件页', `
<input id="file" type="file" aria-label="上传文件" onchange="mark('file',{id:'file',names:[...this.files].map(f=>f.name).join(',')})">
<input id="multi" type="file" multiple aria-label="多个文件" onchange="mark('file',{id:'multi',names:[...this.files].map(f=>f.name).join(',')})">
<a id="down" href="/files/hello.txt" download="webops-e2e-hello.txt">下载样例</a>
<a id="down2" href="/files/second.txt" download="webops-e2e-second.txt">下载第二份</a>
<button id="plain" type="button" onclick="mark('click',{id:'plain'})">文件页按钮</button>
`))
  map.set('/snap', shell('快照页', `
<button id="named" type="button">有名字的按钮</button>
<button id="s1" type="button">同名</button>
<button id="s2" type="button">同名</button>
<button id="off" type="button" style="margin-top:1600px">视口外按钮</button>
<p id="long">${'段落'.repeat(80)}</p>
<button id="dis" type="button" disabled>快照禁用</button>
<input id="labeled" aria-label="快照输入" value="已填">
<a id="lnk" href="/land">快照链接</a>
`))
  const srcdoc = shell('文档框', '<button id="doc" type="button" onclick="mark(\'click\',{id:\'srcdoc\'})">文档按钮</button>').replaceAll('"', '&quot;')
  map.set('/iframe/srcdoc', shell('文档页', `<iframe title="文档框" srcdoc="${srcdoc}" style="width:440px;height:160px;border:8px solid blue"></iframe>`))
  map.set('/iframe/form-inner', shell('表单内页', `<form onsubmit="mark('submit',{id:'form',value:document.getElementById('name').value+'/'+document.getElementById('mail').value}); document.getElementById('done').textContent='已提交 '+document.getElementById('name').value; return false">
<label>姓名 <input id="name" aria-label="姓名" oninput="mark('input',{id:'name',value:this.value})"></label>
<label>邮箱 <input id="mail" aria-label="邮箱" oninput="mark('input',{id:'mail',value:this.value})"></label>
<button type="submit">提交</button></form><p id="done"></p>`))
  map.set('/iframe/form', shell('表单页', '<p>父页没有姓名框</p><iframe title="表单框" src="/iframe/form-inner" style="width:480px;height:220px;border:6px solid #333"></iframe>'))
  map.set('/iframe/save-a', shell('甲框页', '<button type="button" onclick="mark(\'click\',{id:\'frame-a\'})">保存</button>'))
  map.set('/iframe/save-b', shell('乙框页', '<button type="button" onclick="mark(\'click\',{id:\'frame-b\'})">保存</button>'))
  map.set('/iframe/saves', shell('同名页', `<button type="button" onclick="mark('click',{id:'parent-save'})">保存</button>
<iframe title="甲框" src="/iframe/save-a" style="width:280px;height:100px;border:6px solid red"></iframe>
<iframe title="乙框" src="/iframe/save-b" style="width:280px;height:100px;border:6px solid green"></iframe>`))
  map.set('/iframe/deep', shell('深层页', '<button type="button" onclick="mark(\'click\',{id:\'deep\'})">深层按钮</button>'))
  map.set('/iframe/mid', shell('中层页', '<p>中层</p><iframe title="内层框" src="/iframe/deep" style="width:260px;height:100px;border:4px solid green"></iframe>'))
  map.set('/iframe/nest', shell('嵌套页', '<iframe title="外层框" src="/iframe/mid" style="width:360px;height:180px;border:4px solid black"></iframe>'))
  map.set('/iframe/below-inner', shell('页底内页', '<button type="button" onclick="mark(\'click\',{id:\'below\'})">页底按钮</button>'))
  map.set('/iframe/below', shell('页底页', '<div style="height:1500px"></div><iframe title="页底框" src="/iframe/below-inner" style="width:320px;height:120px"></iframe>'))
  map.set('/iframe/scroll-inner', shell('框底页', '<div style="height:900px"></div><button type="button" onclick="mark(\'click\',{id:\'low\'})">框底按钮</button>'))
  map.set('/iframe/scroll', shell('框内滚动页', '<iframe title="滚动框" src="/iframe/scroll-inner" style="width:320px;height:110px;border:8px solid #666"></iframe>'))
  map.set('/iframe/both-scroll-inner', shell('双滚内页', '<div style="height:900px"></div><label>深处姓名 <input aria-label="深处姓名" oninput="mark(\'input\',{id:\'deep-name\',value:this.value})"></label>'))
  map.set('/iframe/both-scroll', shell('双滚页', '<div style="height:1500px"></div><iframe title="双滚框" src="/iframe/both-scroll-inner" style="width:360px;height:120px;border:8px solid #444"></iframe>'))
  map.set('/iframe/plain', shell('普通内页', '<button type="button" onclick="mark(\'click\',{id:\'plain\'})">框内按钮</button>'))
  map.set('/iframe/cover', shell('遮挡页', `<button type="button" onclick="const d=document.createElement('div'); d.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:9'; document.body.appendChild(d); mark('covered',{id:'mask'})">盖住页面</button>
<iframe title="遮挡框" src="/iframe/plain" style="width:320px;height:120px"></iframe>`))
  map.set('/iframe/cover-inner', shell('框内遮挡页', `<button type="button" onclick="const d=document.createElement('div'); d.style.cssText='position:fixed;inset:0;background:rgba(255,0,0,.25);z-index:9'; document.body.appendChild(d); mark('covered',{id:'inner-mask'})">盖住框内</button>
<button type="button" onclick="mark('click',{id:'under'})">被盖按钮</button>`))
  map.set('/iframe/inner-cover', shell('内遮页', '<iframe title="内遮框" src="/iframe/cover-inner" style="width:360px;height:160px"></iframe>'))
  map.set('/iframe/next', shell('新文档页', '<button type="button" onclick="mark(\'click\',{id:\'fresh\'})">新按钮</button>'))
  map.set('/iframe/nav-inner', shell('旧文档页', `<button type="button" onclick="mark('click',{id:'old'})">旧按钮</button>
<button type="button" onclick="location.href='/iframe/next'">换文档</button>`))
  map.set('/iframe/nav', shell('框导航页', '<iframe id="box" title="导航框" src="/iframe/nav-inner" style="width:360px;height:140px"></iframe>'))
  map.set('/iframe/push-inner', shell('换址内页', `<button type="button" onclick="mark('click',{id:'stay'})">留下</button>
<button type="button" onclick="history.pushState({},'', '/iframe/pushed'); mark('pushed',{})">换地址</button>`))
  map.set('/iframe/push', shell('换址页', '<iframe title="换址框" src="/iframe/push-inner" style="width:360px;height:140px"></iframe>'))
  map.set('/iframe/remove', shell('移除页', `<iframe id="box" title="可移除框" src="/iframe/plain" style="width:320px;height:120px"></iframe>
<button type="button" onclick="document.getElementById('box').remove(); mark('removed',{})">拆掉框</button>`))
  map.set('/iframe/recreate', shell('重建页', `<div id="slot"><iframe title="可重建框" src="/iframe/plain" style="width:320px;height:120px"></iframe></div>
<button type="button" onclick="document.getElementById('slot').innerHTML='<iframe title=&quot;可重建框&quot; src=&quot;/iframe/next&quot; style=&quot;width:320px;height:120px&quot;></iframe>'; mark('rebuilt',{})">拆掉并重建</button>`))
  map.set('/iframe/dynamic', shell('动态页', `<div id="slot"></div><button type="button" onclick="document.getElementById('slot').innerHTML='<iframe title=&quot;动态框&quot; src=&quot;/iframe/plain&quot; style=&quot;width:320px;height:120px&quot;></iframe>'; mark('inserted',{})">插入框</button>`))
  map.set('/iframe/disabled-inner', shell('禁用内页', '<button type="button" disabled onclick="mark(\'click\',{id:\'dis\'})">禁用按钮</button><input aria-label="只读框" readonly value="只读值" oninput="mark(\'input\',{id:\'ro\',value:this.value})"><input aria-label="限长框" maxlength="5" oninput="mark(\'input\',{id:\'max\',value:this.value})"><select aria-label="框内下拉" onchange="mark(\'change\',{id:\'sel\',value:this.value})"><option value="cat">猫</option><option value="dog">狗</option></select>'))
  map.set('/iframe/controls', shell('控件页', '<iframe title="控件框" src="/iframe/disabled-inner" style="width:420px;height:180px"></iframe>'))
  map.set('/iframe/shadow-inner', shell('影子内页', `<div id="host"></div><script>
const root=document.getElementById('host').attachShadow({mode:'open'});
const b=document.createElement('button'); b.type='button'; b.textContent='影子保存';
b.onclick=()=>window.mark('click',{id:'shadow-frame'}); root.appendChild(b);
</script>`))
  map.set('/iframe/shadow', shell('影子框页', '<iframe title="影子框" src="/iframe/shadow-inner" style="width:320px;height:140px"></iframe>'))
  map.set('/iframe/async-inner', shell('异步内页', `<button type="button" onclick="setTimeout(()=>{const n=document.createElement('button'); n.type='button'; n.textContent='新控件'; n.onclick=()=>mark('click',{id:'next-control'}); document.body.insertBefore(n, document.getElementById('out')); mark('refreshed',{})},200)">刷新内容</button>`))
  map.set('/iframe/async', shell('异步页', '<iframe title="异步框" src="/iframe/async-inner" style="width:360px;height:160px"></iframe>'))
  map.set('/iframe/dead', shell('失败页', '<button type="button" onclick="mark(\'click\',{id:\'parent\'})">父按钮</button><iframe title="坏框" src="http://127.0.0.1:1/" style="width:200px;height:80px"></iframe>'))
  const many = []
  for (let index = 1; index <= 10; index += 1) {
    const n = String(index).padStart(2, '0')
    map.set(`/iframe/many-${n}`, shell(`多框${n}`, `<button type="button" onclick="mark('click',{id:'many-${n}'})">甲${n}</button>`))
    many.push(`<iframe title="组${n}" src="/iframe/many-${n}" style="width:180px;height:64px"></iframe>`)
  }
  map.set('/iframe/many', shell('多框页', many.join('')))
  return map
}

function readEvent(req, res, events) {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    try { events.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { /* 坏包不记 */ }
    res.writeHead(204, { 'access-control-allow-origin': '*' })
    res.end()
  })
}

export async function startFixture() {
  const html = pages()
  const events = []
  const ports = { main: 0, cross: 0 }
  const serve = (req, res, allowDynamic) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' })
      res.end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/event') {
      readEvent(req, res, events)
      return
    }
    if (url.pathname === '/events.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' })
      res.end(JSON.stringify(events))
      return
    }
    if (allowDynamic && url.pathname === '/iframe/cross') {
      const body = shell('跨源页', `<button type="button" onclick="mark('click',{id:'parent'})">父按钮</button>
<iframe title="跨源框" src="http://127.0.0.1:${ports.cross}/iframe/cross-inner" style="width:380px;height:150px;border:8px solid orange"></iframe>`)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
      return
    }
    if (allowDynamic && url.pathname === '/iframe/oopif') {
      const body = shell('独立进程页', `<button type="button" onclick="mark('click',{id:'parent'})">父按钮</button>
<iframe title="独立框" src="http://localhost:${ports.main}/iframe/oopif-inner" style="width:380px;height:150px;border:8px solid purple"></iframe>`)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
      return
    }
    if (url.pathname === '/iframe/cross-inner') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(shell('跨源内页', '<p>跨源正文</p><button type="button" onclick="mark(\'click\',{id:\'cross\'})">跨源按钮</button><input aria-label="跨源姓名" oninput="mark(\'input\',{id:\'cross-name\',value:this.value})">'))
      return
    }
    if (url.pathname === '/iframe/oopif-inner') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(shell('独立进程内页', '<p>独立进程正文</p><button type="button" onclick="mark(\'click\',{id:\'oopif\'})">独立按钮</button><input aria-label="独立姓名" oninput="mark(\'input\',{id:\'oopif-name\',value:this.value})">'))
      return
    }
    if (url.pathname === '/ping') { res.writeHead(204); res.end(); return }
    if (url.pathname === '/api/biz') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, reason: 'biz-rejected' }))
      return
    }
    if (url.pathname === '/api/fail') { res.writeHead(500); res.end('nope'); return }
    if (url.pathname === '/api/slow') {
      setTimeout(() => { res.writeHead(200); res.end('slow-done') }, 2500)
      return
    }
    if (url.pathname === '/redir') { res.writeHead(302, { location: '/redir2' }); res.end(); return }
    if (url.pathname === '/redir2') { res.writeHead(302, { location: '/land' }); res.end(); return }
    if (url.pathname.startsWith('/files/webops-e2e-inline-') && url.pathname.endsWith('.txt')) {
      const name = url.pathname.slice('/files/'.length)
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="${name}"`,
      })
      res.end('inline-from-fixture\n')
      return
    }
    if (url.pathname === '/files/hello.txt') {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="webops-e2e-hello-${Date.now()}.txt"`,
      })
      res.end('hello-from-fixture\n')
      return
    }
    if (url.pathname === '/files/second.txt') {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="webops-e2e-second-${Date.now()}.txt"`,
      })
      res.end('second-from-fixture\n')
      return
    }
    const body = html.get(url.pathname)
    if (body === undefined) { res.writeHead(404); res.end('missing'); return }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(body)
  }
  const server = createServer((req, res) => serve(req, res, true))
  const cross = createServer((req, res) => serve(req, res, false))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => cross.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const crossAddress = cross.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const crossPort = typeof crossAddress === 'object' && crossAddress !== null ? crossAddress.port : 0
  ports.main = port
  ports.cross = crossPort
  return {
    server,
    cross,
    origin: `http://127.0.0.1:${port}`,
    crossOrigin: `http://127.0.0.1:${crossPort}`,
    cursor: () => events.length,
    since: (cursor) => events.slice(cursor),
  }
}
