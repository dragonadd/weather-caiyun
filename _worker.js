// 天气速览 · 单文件 Cloudflare Worker / Pages 高级模式
// 在 Cloudflare 设置 CAIYUN_TOKEN (Secret) 和 CITIES 或 city、city1、city2 …
// 内容顺序：路由及配置、上游请求、离线支持、界面、前端逻辑、应用图标。
const TTL = 600;

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, {status:405, headers:{Allow:'GET, HEAD'}});
      }
      if (path === '/manifest.webmanifest') return file(JSON.stringify(MANIFEST), 'application/manifest+json');
      if (path === '/sw.js') return file(SERVICE_WORKER, 'text/javascript');
      if (path === '/favicon.ico' || path === '/icon-192.png' || path === '/icon-512.png') {
        const png = path === '/icon-512.png' ? ICON_512 : ICON_192;
        return file(Uint8Array.from(atob(png), c => c.charCodeAt(0)), 'image/png', 'public, max-age=86400');
      }

      const cities = getCities(env);
      if (path === '/api/cities') return json({status:'ok', cities});
      if (path === '/api/weather') return await weather(url, env, ctx, cities);
      if (path !== '/' && path !== '/index.html') return new Response('未找到此页面', {status:404});

      // 兼容旧的坐标书签。页面内只使用地点名称。
      if (!url.searchParams.has('city') && hasCoord(url)) {
        const city = selectedCity(url, cities);
        if (city) {
          const target = new URL('/', url);
          target.searchParams.set('city', city.name);
          return Response.redirect(target.href, 302);
        }
      }
      const names = JSON.stringify(cities.map(c => c.name)).replace(/</g, '\\u003c');
      return file(HTML.replace('<!--CITIES-->', () => names), 'text/html');
    } catch {
      return json({status:'error', error:'服务暂时不可用，请稍后重试。'}, 500);
    }
  }
};

function file(body, type, policy = 'no-cache') {
  return new Response(body, {headers:{
    'Content-Type':type.startsWith('image/') ? type : type + '; charset=utf-8',
    'Cache-Control':policy, 'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer'
  }});
}

function json(data, status = 200, policy = 'no-store') {
  return new Response(JSON.stringify(data), {
    status, headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':policy,
      'Access-Control-Allow-Origin':'*'}
  });
}

function coord(value, limit) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

function getCities(env) {
  const result = [];
  const seen = new Set();
  function add(name, x, y) {
    name = typeof name === 'string' ? name.trim() : '';
    const lng = coord(x,180), lat = coord(y,90);
    if (!name || seen.has(name) || lng === null || lat === null) return;
    seen.add(name);
    result.push({name,lng,lat});
  }
  let config = env.CITIES;
  if (typeof config === 'string') {
    try { config = JSON.parse(config); } catch { config = null; }
  }
  if (Array.isArray(config)) {
    for (const c of config) if (c) add(c.name, c.lng, c.lat);
    if (result.length) return result;
  }
  const order = key => /^city$/i.test(key) ? -1 : /^city\d+$/i.test(key) ? Number(key.slice(4)) : Infinity;
  const keys = Object.keys(env).filter(k => /^city(?:\d+|_[a-z0-9_]+)?$/i.test(k));
  keys.sort((a,b) => order(a) - order(b) || (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    if (typeof env[key] !== 'string') continue;
    const parts = env[key].trim().split(/[\s,，;；、|]+/).filter(Boolean);
    if (parts.length < 2) continue;
    const [lng, lat] = parts.splice(-2);
    add(parts.join(' ') || key, lng, lat);
  }
  return result;
}

function hasCoord(url) {
  return url.searchParams.has('lng') || url.searchParams.has('lat');
}

function selectedCity(url, cities) {
  const q = url.searchParams;
  if (q.has('city')) return cities.find(c => c.name === q.get('city'));
  if (!hasCoord(url)) return cities[0];
  const lng = coord(q.get('lng'),180), lat = coord(q.get('lat'),90);
  if (lng === null || lat === null) return;
  return cities.find(c => Math.abs(c.lng - lng) < 1e-6 && Math.abs(c.lat - lat) < 1e-6);
}

async function weather(url, env, ctx, cities) {
  if (!cities.length) return json({status:'error', error:'请先配置 CITIES 或 city 等地点变量。'}, 503);
  const city = selectedCity(url, cities);
  if (!city) return json({status:'error',error:'未找到已配置的地点。'}, 404);
  const token = String(env.CAIYUN_TOKEN || '').trim();
  if (!token) return json({status:'error',error:'请在 Cloudflare 中配置 CAIYUN_TOKEN。'}, 503);

  // 只按已配置的规范坐标缓存成功的结果。不要用包含密钥的地址作缓存键。
  const coords = city.lng + ',' + city.lat;
  const key = new Request(new URL('/__weather_cache/v2/' + coords, url.origin));
  const cache = globalThis.caches?.default;
  if (cache) {
    const hit = await cache.match(key).catch(() => null);
    if (hit) return hit;
  }
  const endpoint = 'https://api.caiyunapp.com/v2.6/' + encodeURIComponent(token) + '/' + coords +
    '/weather?alert=true&dailysteps=3&hourlysteps=48&unit=metric:v2';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(endpoint, {signal:controller.signal, cache:'no-store'});
    if (resp.status === 429) return json({status:'error',error:'天气请求过于频繁，请稍后重试。'}, 429);
    if (!resp.ok) throw new Error('upstream');
    const data = await resp.json();
    const rt = data?.result?.realtime;
    if (data?.status !== 'ok' || !rt || (rt.status && rt.status !== 'ok') || !Number.isFinite(rt.temperature)) {
      return json({status:'error',error:'彩云未返回有效实况，请检查密钥和可用额度。'}, 502);
    }
    const response = json(data, 200, 'public, max-age=0, s-maxage=' + TTL);
    if (cache && ctx) ctx.waitUntil(cache.put(key, response.clone()).catch(() => {}));
    return response;
  } catch {
    const msg = controller.signal.aborted ? '天气请求超时，请重试。' : '暂时无法获取彩云天气，请稍后重试。';
    return json({status:'error', error:msg}, controller.signal.aborted ? 504 : 502);
  } finally {
    clearTimeout(timeout);
  }
}

const MANIFEST = {
  id:'/', name:'天气速览', short_name:'天气速览', lang:'zh-CN', start_url:'/', scope:'/',
  display:'standalone', background_color:'#0b1b2e', theme_color:'#183b61',
  icons:[192,512].map(n => ({src:'/icon-' + n + '.png', sizes:n + 'x' + n, type:'image/png'}))
};

const SERVICE_WORKER = String.raw`// 仅离线保存页面、图标与清单。天气按地点单独保存在浏览器中。
const CACHE = 'caiyun-app-v2-1';
const assets = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const old = (await caches.keys()).filter(k => k.startsWith('caiyun-app-') && k !== CACHE);
    await Promise.all(old.map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const u = new URL(event.request.url);
  const path = u.pathname === '/index.html' ? '/' : u.pathname;
  if (event.request.method !== 'GET' || u.origin !== self.location.origin || !assets.includes(path)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(event.request);
      if (res.ok && !res.redirected) await cache.put(path, res.clone()).catch(() => {});
      if (res.status < 500) return res;
      return (await cache.match(path)) || res;
    } catch {
      return (await cache.match(path)) || Response.error();
    }
  })());
});`;

const HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#183b61">
<meta name="apple-mobile-web-app-capable" content="yes">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icon-192.png">
<link rel="icon" type="image/png" href="/icon-192.png">
<title>天气速览</title>
<style>
*{box-sizing:border-box}
:root{
  color-scheme:light dark;
  --page:light-dark(#dae8f4,#071324);--paper:light-dark(#fcfdff,#0e2137);--ink:light-dark(#102e4c,#f0f6ff);
  --minor:light-dark(#516980,#a9c2db);--line:light-dark(#e3edf6,#203952);--filled:light-dark(#eff6fc,#142e48);
  --accent:light-dark(#085fa9,#86cdff);--cloud:light-dark(#91aec9,#a7c9e3);--cloud2:light-dark(#bbd3eb,#e0edff);
  --gold:light-dark(#a05a09,#ffcb76);--safe:light-dark(#097053,#86ebbc)
}
:root[data-theme=light]{color-scheme:light}
:root[data-theme=dark]{color-scheme:dark}
@supports not (color:light-dark(white,black)){
  :root{--page:#071324;--paper:#0e2137;--ink:#f0f6ff;--minor:#a9c2db;--line:#203952;--filled:#142e48;--accent:#86cdff;--cloud:#a7c9e3;--cloud2:#e0edff;--gold:#ffcb76}
  :root[data-theme=light]{--page:#dae8f4;--paper:#fcfdff;--ink:#102e4c;--minor:#516980;--line:#e3edf6;--filled:#eff6fc;--accent:#085fa9;--cloud:#91aec9;--cloud2:#bbd3eb;--gold:#a05a09}
  @media (prefers-color-scheme:light){
    :root[data-theme=auto]{--page:#dae8f4;--paper:#fcfdff;--ink:#102e4c;--minor:#516980;--line:#e3edf6;--filled:#eff6fc;--accent:#085fa9;--cloud:#91aec9;--cloud2:#bbd3eb;--gold:#a05a09}
  }
}
body{margin:0;background:var(--page);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
[hidden]{display:none!important}
button,select{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer;touch-action:manipulation}
button{min-height:44px;min-width:44px;display:inline-grid;place-items:center}
button:disabled{cursor:default;opacity:.3}
button:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid currentColor;outline-offset:-3px;border-radius:8px}
h1,h2,p{margin:0}
h2{font-size:16px;font-weight:650;letter-spacing:.02em}
svg{display:block;flex:none}
main,footer{max-width:534px;margin:auto}
main{background:var(--paper)}
.panel{min-width:0;padding:0 5.2%;background:var(--paper)}
.between{display:flex;align-items:center;justify-content:space-between;gap:4px}
.hero{
  --sky:#266ca6;--haze:#a8dafa;--sea:#4797ca;--far:#70abc9;--mid:#477fa9;--land:#214e7d;
  container-type:inline-size;position:relative;isolation:isolate;overflow:hidden;color:#fff;background:var(--sky);min-width:0;
  padding:env(safe-area-inset-top) 0 14px;display:flex;flex-direction:column
}
.hero[data-sky=sunset]{--sky:#2e5d91;--haze:#ffbe82;--sea:#516a98;--far:#bd8889;--mid:#745f85;--land:#373d68}
.hero[data-sky=cloud]{--sky:#4678a1;--haze:#cbdce8;--sea:#6997ab;--far:#88a6bd;--mid:#607f9f;--land:#3a5874}
.hero[data-sky=rain],.hero[data-sky=snow]{--sky:#315674;--haze:#a7d1de;--sea:#407993;--far:#7494a9;--mid:#506f8c;--land:#243d5a}
.hero[data-night=true]{--sky:#0a1c3b;--haze:#566f9e;--sea:#314777;--far:#44597c;--mid:#30436b;--land:#18284c}
.scene{z-index:-2;position:absolute;inset:0;width:100%;height:100%}
.scene .stars,.scene .shower,.scene .flakes,.scene .tower{opacity:0}
.scene .clouds{opacity:.22}
.hero[data-tower=true] .tower,.hero[data-sky=rain] .shower,.hero[data-sky=snow] .flakes,.hero[data-night=true] .stars{opacity:1}
.hero[data-sky=rain] .clouds,.hero[data-sky=snow] .clouds,.hero[data-sky=cloud] .clouds{opacity:.92}
.hero[data-sky=cloud] .flare{opacity:.55}
.hero:is([data-night=true],[data-sky=rain],[data-sky=snow]) :is(.flare,.birds){opacity:0}
.hero:after{content:"";position:absolute;inset:0;z-index:-1;background:linear-gradient(90deg,#0b305ed9,#1335658c 35%,transparent 76%),linear-gradient(#061e44a3,transparent 44%)}
.place{padding:5px 2cqw 0;gap:8px}
.picks{display:flex;align-items:center;gap:1.4cqw;min-width:0;max-width:100%;overflow-x:auto;scrollbar-width:none}
.picks::-webkit-scrollbar{display:none}
.picks button{padding:0 2cqw;white-space:nowrap;position:relative;font-size:14px;color:#ecf6ff}
.picks button[aria-pressed=true]{font-weight:650;font-size:17px;color:white}
.picks button[aria-pressed=true]:after{content:"";position:absolute;bottom:0;height:3px;width:16px;border-radius:4px;background:currentColor}
.picks label{display:flex;align-items:center;gap:7px;min-width:0;max-width:100%}
.picks select{appearance:none;min-height:44px;min-width:0;max-width:calc(100% - 46px);font-size:17px;font-weight:600;text-overflow:ellipsis}
.picks option{background:var(--paper);color:var(--ink)}
.toolbar{display:flex;flex:none}
.toolbar button,.theme{width:42px;min-width:42px;height:44px;display:grid;place-items:center;position:relative}
.theme select{position:absolute;inset:0;width:100%;height:100%;opacity:0}
.theme option{background:var(--paper);color:var(--ink)}
.theme:focus-within{outline:2px solid #fff;border-radius:8px}
#refresh[aria-busy=true] svg{animation:turn 1.4s linear infinite}
@keyframes turn{to{transform:rotate(360deg)}}
#report{flex:1;display:flex;flex-direction:column;justify-content:center;padding:12px 0 18px 5.2cqw;text-shadow:0 1px 8px #0e306c38}
.now{display:flex;align-items:center;gap:16px}
.degrees{font:370 clamp(65px,19cqw,84px)/1.1 "Segoe UI",Arial,sans-serif;letter-spacing:-.06em}
.degrees sup{font-size:.52em;line-height:1.58;font-weight:300;vertical-align:top}
.condition{font-size:20px;font-weight:550;max-width:40cqw}
.condition small{display:block;font-size:13px;font-weight:400}
.range{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:7px 0 0 2px;font-size:13px}
.stamp{font-size:12px;color:#e1f0ff;margin:6px 0 0 2px;display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.stamp i{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px;background:var(--aq)}
.tip{display:flex;align-items:center;gap:9px;margin:0 4cqw;font-size:13px;line-height:1.6;min-height:40px;border-radius:12px;padding:9px 12px;background:#0b264ac7;backdrop-filter:blur(8px);overflow-wrap:anywhere}
.tip svg{color:#a5dfff}
#notices{grid-column:1/-1}
#message,.warning{padding:10px 5%;line-height:1.65;font-size:13px;overflow-wrap:anywhere}
#message{background:var(--filled);display:flex;align-items:center;justify-content:space-between;gap:12px}
#retry{color:var(--accent);font-weight:600;flex:none}
.warning{border-left:4px solid var(--alert);background:color-mix(in srgb,var(--alert) 10%,var(--paper))}
.warning summary{font-weight:600;cursor:pointer}
.warning p{margin:8px 0 2px;white-space:pre-wrap}
#hours{padding-bottom:13px}
.head{min-height:55px;padding-top:4px}
.pager{color:var(--minor);font-size:12px;margin-right:-9px}
.pager button{color:var(--accent)}
#period{text-align:center;min-width:50px}
#hour-window{touch-action:pan-y pinch-zoom;user-select:none}
.six{display:grid;grid-template-columns:repeat(var(--count,6),minmax(0,1fr));text-align:center;align-items:center}
.six>div{display:flex;align-items:center;justify-content:center;gap:2px}
.clock{color:var(--minor);font-size:13px;line-height:22px}
.clock .active{font-weight:650;color:var(--accent)}
.icons{height:42px}
.plot{position:relative;height:74px}
.plot>svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.plot span{position:absolute;transform:translate(-46%,-26px);font-size:14px;font-weight:600;line-height:18px}
.plot i{position:absolute;width:6px;height:6px;transform:translate(-50%,-50%);border-radius:50%;background:var(--accent)}
.pop{height:25px;color:var(--accent);font-size:12px}
.key{display:flex;align-items:center;justify-content:center;gap:5px;font-size:11px;color:var(--minor);margin-top:5px}
.key svg{color:var(--accent)}
.tabs{display:flex;gap:6%;border-top:1px solid var(--line);padding-top:3px}
.tabs button{font-size:15px;font-weight:500;height:48px;color:var(--minor);position:relative}
.tabs button[aria-pressed=true]{font-weight:650;color:var(--ink)}
.tabs button[aria-pressed=true]:after{content:"";position:absolute;inset:auto 0 0;background:var(--accent);height:2px;border-radius:2px}
#detail{min-height:158px;display:grid;padding:5px 0 10px}
.day{display:grid;grid-template-columns:14% 25% 10% 1fr 10%;gap:4px;align-items:center;min-height:49px}
.day+.day{border-top:1px solid var(--line)}
.day>span:nth-child(2){display:flex;gap:4px;align-items:center;font-size:13px}
.day>span:nth-child(3){color:var(--minor);text-align:right}
.day>span:last-child{font-weight:600;text-align:right}
.track{margin:0 4px;height:6px;background:var(--line);border-radius:6px}
.track b{display:block;height:100%;border-radius:6px;background:linear-gradient(90deg,#58acd3,#ffb54d)}
.metrics{display:grid;grid-template-columns:repeat(3,1fr);text-align:center;gap:6px;align-items:center}
.metrics small{display:block;font-size:12px;color:var(--minor);margin-bottom:3px}
.metrics b{font-size:15px;font-weight:600}
.empty{color:var(--minor);text-align:center;align-self:center;padding:24px 0}
#sun .head{border-top:1px solid var(--line)}
#sun-length{color:var(--minor);font-size:13px}
.orbit{max-width:365px;margin:0 auto;padding-bottom:16px}
.orbit svg{width:100%;height:74px;color:var(--gold)}
.orbit .between{font-size:13px}
.orbit time{font-weight:600;font-size:15px}
#sun-now{color:var(--gold);font-size:12px}
footer{color:var(--minor);font-size:12px;background:var(--paper);text-align:center;padding:5px 0 max(18px,env(safe-area-inset-bottom))}
@media (max-width:365px){
  .day{gap:3px;font-size:13px}.day>span:nth-child(2){gap:2px;font-size:12px}
  .metrics b{font-size:13px}.tabs button,h2{font-size:14px}.picks button{font-size:13px}
  .picks button[aria-pressed=true]{font-size:15px}.pop,.clock{font-size:12px}
}
@media (min-width:535px){
  body{padding:30px 16px;background:radial-gradient(ellipse at top, var(--filled),transparent 88%) var(--page);min-height:100vh}
  main{border-radius:24px;overflow:hidden;box-shadow:0 18px 60px #0b1e3b18}
  footer{padding-top:20px;background:none}
}
@media (min-width:900px){
  body{padding:clamp(32px,8vh,105px) 3vw 28px}
  main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;max-width:1080px;box-shadow:none;background:none;overflow:visible}
  .hero,.panel,#notices{border-radius:22px;overflow:hidden;box-shadow:0 8px 35px #08172e0b}
  #notices{order:-1}
  .hero{min-height:310px}
  .panel{padding:12px 6% 18px}
  .tabs,#sun .head{border:0}
  .tabs{gap:9%}
  .day{min-height:55px}
  #hours{display:flex;flex-direction:column;justify-content:space-around}
  .icons{height:52px}.clock,.pop{font-size:14px}.plot span{font-size:16px}
  .key{font-size:12px}
  #sun{display:flex;flex-direction:column;justify-content:space-between}
  .orbit{width:100%;max-width:none;padding:0 0 18px}
  .orbit svg{height:114px}
  #message,.warning{padding:12px 24px}
  #detail{min-height:180px}
}
@media (hover:hover){button:hover:not(:disabled){opacity:.78}}
@media (prefers-reduced-motion:reduce){#refresh[aria-busy=true] svg{animation:none}}
</style>
</head>
<body>
<main>
  <section class="hero" id="hero" aria-label="当前天气">
    <svg class="scene" viewBox="0 0 378 241" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
     <defs>
      <linearGradient id="sunset" x2="0" y2="1"><stop stop-color="var(--sky)"/><stop offset=".68" stop-color="var(--haze)"/><stop offset="1" stop-color="var(--sea)"/></linearGradient>
      <radialGradient id="flare"><stop stop-color="#fff8c9" stop-opacity=".98"/><stop offset=".32" stop-color="#ffe293" stop-opacity=".74"/><stop offset="1" stop-color="#ffb376" stop-opacity="0"/></radialGradient>
      <linearGradient id="water" x2="0" y2="1"><stop stop-color="var(--haze)"/><stop offset=".45" stop-color="var(--sea)"/><stop offset="1" stop-color="var(--land)"/></linearGradient>
      <linearGradient id="cloudfill" x2="0" y2="1"><stop stop-color="#fff" stop-opacity=".93"/><stop offset="1" stop-color="#ddefff" stop-opacity=".08"/></linearGradient>
     </defs>
     <path fill="url(#sunset)" d="M0 0H378V241H0z"/>
     <g class="stars" fill="#fff8e5">
      <circle cx="152" cy="87" r="1.2"/><circle cx="214" cy="78" r="1"/><circle cx="296" cy="50" r="1.1"/>
      <circle cx="177" cy="101" r="1"/><circle cx="327" cy="77" r="1.4"/><circle cx="213" cy="123" r="1"/>
      <path d="M244 52l1 4 4 1-4 1-1 4-1-4-4-1 4-1zm52 39 1 3 3 1-3 1-1 3-1-3-3-1 3-1z"/>
      <path d="M269 83a26 26 0 1 0 25 39 24 24 0 0 1-25-39Z" fill="#fff3bd"/>
     </g>
     <g class="flakes" fill="#f8fdff"><circle cx="212" cy="120" r="2.5"/><circle cx="265" cy="130" r="2"/><circle cx="312" cy="142" r="2.5"/><circle cx="233" cy="139" r="1.5"/><circle cx="344" cy="134" r="2"/><circle cx="288" cy="152" r="2.1"/></g>
     <g class="flare"><circle cx="269" cy="112" r="113" fill="url(#flare)"/><circle cx="269" cy="112" r="26" fill="#fff8cc"/></g>
     <g class="clouds" fill="url(#cloudfill)">
      <path d="M163 112Q174 108 191 109Q193 102 210 103Q234 72 256 102Q268 100 271 109L297 114Z"/>
      <path d="M249 129Q260 123 288 123Q290 111 308 111Q333 70 357 104Q369 97 383 103V139Z"/>
      <path d="M294 68Q313 60 323 63Q340 50 356 60Q371 56 393 61V72Z"/>
     </g>
     <g class="shower" stroke="#d2f3ff" stroke-linecap="round" stroke-width="1.7" opacity=".83">
      <path d="M230 115l-7 13m28-11-10 18m31-14-5 9m29 0-13 23m-31-8-7 12m-32-22-8 14m111-13-5 10m26-7-8 15m31-14-6 11m-82-9-7 13"/>
     </g>
     <path fill="var(--far)" d="M0 146L35 132L76 149L106 131L150 152L178 138L211 146L251 137L285 149L312 135L337 137L378 118V197H0Z"/>
     <path fill="var(--mid)" d="M0 133L65 155L103 142L142 164L176 156L198 147L223 153L248 164L297 151L327 161L354 142L378 136V196H0Z"/>
     <g class="tower" fill="var(--land)">
      <path d="M162 181v-14h19v-15h8v6h6v-19h10v26h5v-11h10v12h9v-8h7v14h8v-8h14v-10h7v9h11v-17h12v-8h6v25h12v-13h11v12h13v-41h9v-6h4v6h3v43h4v-25h14v16h14v37H162Z" opacity=".79"/>
      <path d="M296 185Q316 126 301 112L319 112Q307 130 323 185Z"/>
      <path d="M307 112L310 72L313 112Z"/><rect x="300" y="109" width="20" height="6" rx="3"/>
      <g stroke="#ffcc99" stroke-width=".9" opacity=".75" fill="none"><path d="M306 116Q315 127 301 181M315 116Q306 135 318 181M309 117L308 181M312 117L312 181"/><path d="M302 112h16M310 82v13"/></g>
      <g fill="#ffcf8a" opacity=".6"><path d="M198 143h4v2h-4zm80 10h7v2h-7zm55-22h8v1h-8zm0 7h8v1h-8zm0 9h8v1h-8zm-53 13h3v3h-3zm-67-1h4v2h-4zm144-12h5v2h-5z"/></g>
     </g>
     <path d="M0 171L63 161L111 164L141 172L185 168L224 175L273 172L313 179L359 158L378 157V241H0Z" fill="var(--land)"/>
     <path d="M0 179H378V241H0Z" fill="url(#water)"/>
     <g fill="none" stroke="#ffe2aa" stroke-linecap="round" opacity=".88">
      <path d="M245 181h45m-35 2h19m-32 2h24m6 1h14m-29 3h23m-38 3h31m-18 3h28m-35 4h46m-29 4h11m-39 2h16m-5 4h37"/>
     </g>
     <g stroke="var(--land)" fill="none" stroke-linecap="round"><path d="M180 180L378 169" stroke-width="2.8"/><path d="M225 184v-34m111 28v-34" stroke-width="2"/><path d="M184 179Q208 172 225 151Q282 190 336 146Q350 158 378 166M214 162v16m21-20v18m11-13v13m70-17v13m10-19v18m21-17v16" stroke-width="1"/></g>
     <path fill="var(--land)" d="M0 160L69 170L108 190L181 206L248 227L317 202L367 187L378 188V241H0Z"/>
     <path class="birds" d="M215 85q6-1 9 4 3-6 10-7M235 73q4-2 8 2 3-5 8-4M208 103q3-2 7 1 1-4 6-5" fill="none" stroke="#263859" stroke-width="1.4" stroke-linecap="round"/>
    </svg>
    <div class="place between">
      <div class="picks" id="cities" role="group" aria-label="切换地点"></div>
      <div class="toolbar">
        <button type="button" id="refresh" title="刷新天气" aria-label="刷新天气">
          <svg width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10a8.2 8.2 0 1 0-1.6 7M20 4v6h-6"/></svg>
        </button>
        <label class="theme" title="切换主题">
          <svg width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.4"/><path fill="currentColor" stroke="none" d="M12 3.6a8.4 8.4 0 0 1 0 16.8Z"/></svg>
          <select id="theme" aria-label="外观主题"><option value="auto">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select>
        </label>
      </div>
    </div>
    <div id="report" aria-live="polite">正在读取天气…</div>
    <div class="tip" id="tip" hidden>
      <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" aria-hidden="true"><path d="M2 8h9a3 3 0 1 0-3-3M1 12h18a3 3 0 1 0-3-3M4 16h10a3 3 0 1 1-3 3"/></svg>
      <span id="summary"></span>
    </div>
  </section>
  <div id="notices" hidden>
    <div id="message" role="status" hidden><span id="notice"></span><button id="retry" type="button">重试</button></div>
    <div id="warnings"></div>
  </div>
  <section class="panel" id="hours" hidden>
    <div class="head between">
      <h2 id="hours-title">逐小时预报</h2>
      <div class="between pager">
        <button id="prev" type="button" aria-label="前六小时"><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M11 4 6 9l5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
        <span id="period"></span>
        <button id="next" type="button" aria-label="后六小时"><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="m7 4 5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      </div>
    </div>
    <div id="hour-window" aria-live="polite"></div>
    <div class="key"><svg viewBox="0 0 14 18" width="10" height="13" aria-hidden="true"><path d="M7 1C5 5 1.8 8.4 1.8 11.2A5.2 5.2 0 0 0 12.2 11.2C12.2 8.4 9 5 7 1Z" fill="currentColor"/></svg>降水概率</div>
  </section>
  <section class="panel" id="details" hidden>
    <div class="tabs" role="group" aria-label="天气详情">
      <button type="button" aria-pressed="true">未来三天</button>
      <button type="button" aria-pressed="false">实时指标</button>
      <button type="button" aria-pressed="false">生活指数</button>
    </div>
    <div id="detail" aria-live="polite"></div>
  </section>
  <section class="panel" id="sun" hidden>
    <div class="head between"><h2>日出日落</h2><span id="sun-length"></span></div>
    <div class="orbit">
      <svg viewBox="0 0 320 90" aria-hidden="true">
        <defs><linearGradient id="sunlight" x2="0" y2="1"><stop stop-color="#ffc047" stop-opacity=".32"/><stop offset="1" stop-color="#ffc047" stop-opacity=".02"/></linearGradient></defs>
        <path d="M13 79Q160 -49 307 79Z" fill="url(#sunlight)"/>
        <path d="M13 79Q160 -49 307 79" fill="none" stroke="currentColor" stroke-dasharray="3 5" opacity=".6"/>
        <path d="M4 79H316" stroke="currentColor" opacity=".5"/>
        <path id="progress" d="M13 79Q160 -49 307 79" fill="none" stroke="#ffb53e" stroke-width="2.4"/>
        <g id="orb"><circle r="14" fill="#ffbd3c" opacity=".2"/><circle r="8" fill="#ffbd3c"/></g>
      </svg>
      <div class="between"><span>日出 <time id="rise"></time></span><span id="sun-now"></span><span>日落 <time id="set"></time></span></div>
    </div>
  </section>
</main>
<footer>数据来源 · 彩云天气</footer>
<script id="boot-cities" type="application/json"><!--CITIES--></script>
<script>
'use strict';
const $ = id => document.getElementById(id);
const names = JSON.parse($('boot-cities').textContent);
const finite = Number.isFinite;
const temp = n => finite(n) ? Math.round(n) + '°' : '—';
const list = v => Array.isArray(v) ? v : [];
const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[ch]);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const dayNames = ['今天','明天','后天'];
const terms = {
  CLEAR_DAY:'晴', CLEAR_NIGHT:'晴', PARTLY_CLOUDY_DAY:'多云', PARTLY_CLOUDY_NIGHT:'多云', CLOUDY:'阴',
  LIGHT_HAZE:'轻度霾', MODERATE_HAZE:'中度霾', HEAVY_HAZE:'重度霾', FOG:'雾',
  LIGHT_RAIN:'小雨', MODERATE_RAIN:'中雨', HEAVY_RAIN:'大雨', STORM_RAIN:'暴雨',
  LIGHT_SNOW:'小雪', MODERATE_SNOW:'中雪', HEAVY_SNOW:'大雪', STORM_SNOW:'暴雪',
  DUST:'浮尘', SAND:'沙尘', WIND:'大风'
};
const desc = code => Object.hasOwn(terms,code) ? terms[code] : '—';
function icon(code) {
  const s = desc(code);
  if (s === '—') return s;
  const sun = '<circle cx="12" cy="12" r="5.6" fill="#ffba32"/><path stroke="#f6ab23" stroke-width="1.9" stroke-linecap="round" d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/>';
  const moon = '<path d="M19.6 15.1A8.6 8.6 0 0 1 9 4a8.6 8.6 0 1 0 10.6 11.1Z" fill="#f5b83c"/><path d="m16 3 1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1Z" fill="#ffc953"/>';
  const clouds = '<path d="M6 18a4.6 4.6 0 0 1-.4-9.2 6.2 6.2 0 0 1 11.8 1 4.1 4.1 0 1 1 .8 8.2z" fill="var(--cloud)"/><path d="M7.5 18a3.5 3.5 0 0 1 4.6-4.4 4.7 4.7 0 0 1 8.5 3.7c-.6.5-1.4.7-2.4.7Z" fill="var(--cloud2)"/>';
  const light = code.endsWith('NIGHT') ? moon : sun;
  let content = clouds;
  if (s === '晴') content = light;
  if (s === '多云') content = '<g transform="translate(0 -1) scale(.72)">' + light + '</g>' + clouds;
  if (s.endsWith('雨') || s.endsWith('雪')) {
    content = '<g transform="translate(0 -3)">' + clouds + '</g>' + (s.endsWith('雪')
      ? '<g fill="var(--accent)"><circle cx="7" cy="18" r="1.5"/><circle cx="12" cy="21" r="1.5"/><circle cx="17" cy="18" r="1.5"/></g>'
      : '<path d="m7 17-1.4 3M12 17l-2 5M17 17l-1.4 3" stroke="#46a1e6" stroke-width="1.9" stroke-linecap="round"/>');
  }
  if (/霾|雾|尘|风/.test(s)) content = '<path d="M3 7h12a3 3 0 1 0-3-3M1 12h21M4 17h11a3 3 0 1 1-3 3" fill="none" stroke="var(--minor)" stroke-width="1.8" stroke-linecap="round"/>';
  return '<svg role="img" aria-label="' + s + '" width="22" height="22" viewBox="0 0 24 24">' + content + '</svg>';
}

function read(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function save(key,value) {
  try { localStorage.setItem(key,value); } catch { /* 隐私模式下仅保留本次会话 */ }
}
const query = new URLSearchParams(location.search).get('city');
let city = [query,read('caiyun_city'),names[0]].find(name => names.includes(name));
let data, clock, updated, hours = [], offset = 0, tab = 0;
let active, lastCheck = 0, failed = false;
const interval = 600000;

function setTheme(theme) {
  $('theme').value = ['light','dark'].includes(theme) ? theme : 'auto';
  document.documentElement.dataset.theme = $('theme').value;
}
function buildPicker() {
  const container = $('cities');
  if (names.length <= 3 && names.join('').length <= 10) {
    for (const name of names) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = name;
      button.onclick = () => selectCity(name);
      container.append(button);
    }
  } else {
    const label = document.createElement('label');
    const picker = document.createElement('select');
    picker.setAttribute('aria-label','选择地点');
    for (const name of names) picker.add(new Option(name,name));
    picker.onchange = () => selectCity(picker.value);
    label.append(picker,'⌄');
    container.append(label);
  }
}
function selectCity(name) {
  if (name === city && data) return;
  city = name;
  data = null;
  offset = 0;
  failed = false;
  save('caiyun_city',name);
  const u = new URL(location.href);
  u.searchParams.set('city',name);
  u.searchParams.delete('lng');
  u.searchParams.delete('lat');
  history.replaceState(null,'',u);
  for (const button of $('cities').querySelectorAll('button')) {
    button.setAttribute('aria-pressed',String(button.textContent === name));
  }
  const picker = $('cities').querySelector('select');
  if (picker) picker.value = name;
  document.title = name + ' · 天气速览';
  $('hero').dataset.tower = String(name.includes('广州'));
  $('hero').dataset.sky = 'day';
  $('hero').dataset.night = 'false';
  $('report').textContent = '正在获取天气…';
  for (const id of ['tip','details','hours','sun','message','notices']) $(id).hidden = true;
  $('warnings').replaceChildren();
  load();
}

// 用地点所在时区显示预报。旧版时间戳与新版 ISO 8601 datetime 均可读取。
function millis(t) {
  if (t == null || t === '') return NaN;
  if (typeof t === 'string' && !/^\d+$/.test(t)) return Date.parse(t);
  return Number(t) < 1e12 ? Number(t)*1000 : Number(t);
}
function makeClock(tz) {
  const opts = {timeZone:tz || 'Asia/Shanghai',hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'};
  let formatter;
  try { formatter = new Intl.DateTimeFormat('en-GB',opts); }
  catch { formatter = new Intl.DateTimeFormat('en-GB',{...opts,timeZone:'Asia/Shanghai'}); }
  return ts => {
    const fields = Object.fromEntries(formatter.formatToParts(ts).map(x => [x.type,x.value]));
    const {year,month,day,hour,minute} = fields;
    return {date:year+'-'+month+'-'+day,time:hour+':'+minute,hour:Number(hour),minutes:60*Number(hour)+Number(minute)};
  };
}
function label(date) {
  const diff = (Date.parse(date) - Date.parse(clock(Date.now()).date)) / 86400000;
  return dayNames[diff] || date.slice(5).replace('-','/');
}
function minuteOfDay(time) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)/.exec(time);
  return match ? Number(match[1])*60 + Number(match[2]) : NaN;
}
function solar() {
  const astro = data.result.daily?.astro?.[0];
  const rise = astro?.sunrise?.time, set = astro?.sunset?.time;
  const start = minuteOfDay(rise), end = minuteOfDay(set);
  const local = clock(Date.now());
  const current = local.minutes;
  const valid = end > start && local.date === (astro?.date?.slice(0,10) || clock(updated).date);
  $('sun').hidden = !valid;
  if (valid) {
    const duration = end - start;
    $('rise').textContent = rise;
    $('set').textContent = set;
    $('sun-length').textContent = '白昼 ' + Math.floor(duration/60) + ' 小时 ' + duration%60 + ' 分';
    const fraction = clamp((current-start)/duration,0,1);
    const path = $('progress');
    const length = path.getTotalLength();
    const pt = path.getPointAtLength(length*fraction);
    path.style.strokeDasharray = length*fraction + ' ' + length;
    $('orb').setAttribute('transform','translate(' + pt.x + ' ' + pt.y + ')');
    $('sun-now').textContent = current < start ? '日出前' : current > end ? '已日落' : '当地 ' + local.time;
  }
  const code = data.result.realtime.skycon || '';
  const night = valid ? current < start || current > end : /NIGHT$/.test(code) || (!/DAY$/.test(code) && (current < 360 || current >= 1140));
  const sunset = valid && !night && Math.min(end-current,current-start) <= 90;
  $('hero').dataset.night = String(night);
  $('hero').dataset.sky = /RAIN/.test(code) ? 'rain' : /SNOW/.test(code) ? 'snow' :
    /CLOUD|HAZE|FOG|DUST|SAND/.test(code) ? 'cloud' : sunset ? 'sunset' : 'day';
}
function currentWeather(cached) {
  const r = data.result, rt = r.realtime;
  const today = list(r.daily?.temperature).find((t,i) =>
    (t?.date?.slice(0,10) || (i === 0 ? clock(updated).date : '')) === clock(Date.now()).date);
  const aq = rt.air_quality, aqi = aq?.aqi?.chn;
  const color = aqi <= 50 ? '#6cebae' : aqi <= 100 ? '#ffe475' : aqi <= 150 ? '#ffab69' : '#ff8e94';
  const stamp = clock(updated);
  const when = (stamp.date === clock(Date.now()).date ? '' : stamp.date.slice(5) + ' ') + stamp.time;
  const air = finite(aqi) ? '<span><i style="--aq:'+color+'"></i>空气 '+aqi+' '+esc(aq.description?.chn)+'</span>' : '';
  $('report').innerHTML =
    '<div class="now"><h1 class="degrees">' + Math.round(rt.temperature) + '<sup>°</sup></h1>' +
    '<div class="condition">' + desc(rt.skycon) + '<small>体感 ' + temp(rt.apparent_temperature) + '</small></div></div>' +
    (today ? '<div class="range"><span>最高 '+temp(today.max)+'</span><span>最低 '+temp(today.min)+'</span></div>' : '') +
    '<div class="stamp"><span>'+when+' 更新</span>'+air+'</div>';
  const tip = cached ? '' : r.forecast_keypoint || r.minutely?.description || r.hourly?.description;
  $('tip').hidden = !tip;
  $('summary').textContent = tip || '';
  solar();
}

function notices() {
  $('notices').hidden = $('message').hidden && !$('warnings').childElementCount;
}
function message(text) {
  $('message').hidden = !text;
  $('notice').textContent = text;
  notices();
}
function alerts(cached) {
  const colors = {'00':'#97acbd','01':'#3f96e1','02':'#e5b823','03':'#ef8427','04':'#e54851'};
  const block = $('warnings');
  block.replaceChildren();
  for (const item of list(data.result.alert?.content)) {
    if (!item) continue;
    const code = String(item.code ?? '').slice(-2);
    const warning = document.createElement('details');
    const title = document.createElement('summary');
    title.textContent = (cached ? '缓存预警 · ' : '') + (item.title || '气象预警');
    const body = document.createElement('p');
    body.textContent = item.description || '请关注当地气象台发布的信息。';
    warning.className = 'warning';
    warning.style.setProperty('--alert',colors[code] || '#e5b823');
    warning.open = !cached && (code === '03' || code === '04');
    warning.append(title,body);
    block.append(warning);
  }
  notices();
}

// 时间对齐后再取对应的天气和降水概率，避免某一序列缺一小时后整列错位。
function extractHours(hourly) {
  const timestamp = entry => millis(entry?.datetime ?? entry?.time);
  function indexByTime(arr) {
    const byTime = new Map();
    for (const entry of list(arr)) {
      const ts = timestamp(entry);
      if (finite(ts)) byTime.set(ts,entry);
    }
    return (ts,i) => byTime.size && finite(ts) ? byTime.get(ts) : arr?.[i];
  }
  const sky = indexByTime(hourly?.skycon);
  const rain = indexByTime(hourly?.precipitation);
  return list(hourly?.temperature).map((t,i) => {
    const ts = timestamp(t);
    const at = finite(ts) ? ts : updated + i*3600000;
    const p = rain(ts,i)?.probability;
    return {at,local:clock(at),value:t?.value,code:sky(ts,i)?.value,
            pop:finite(p) && p >= 0 && p <= 100 ? (p > 0 && p < 1 ? '&lt;1' : Math.round(p)) + '%' : '—'};
  }).slice(0,48);
}
function chart() {
  $('hours').hidden = !hours.length;
  if (!hours.length) return;
  offset = clamp(offset,0,Math.floor((hours.length-1)/6)*6);
  const visible = hours.slice(offset,offset+6);
  const first = visible[0].local.date, last = visible[visible.length-1].local.date;
  $('hours-title').textContent = hours.length + ' 小时预报';
  $('period').textContent = label(first) + (first !== last ? '至' + label(last) : '');
  $('prev').disabled = !offset;
  $('next').disabled = offset+6 >= hours.length;

  const values = visible.map(v => v.value).filter(finite);
  const lo = Math.min(...values), hi = Math.max(...values);
  const line = [], dots = [];
  let drawing = false;
  visible.forEach(({value},i) => {
    const x = 100*(i+0.5)/6;
    const y = finite(value) ? 47 + ((hi+lo)/2-value)/Math.max(3,hi-lo)*33 : 47;
    dots.push('<span style="left:'+x+'%;top:'+y+'px">'+temp(value)+'</span>');
    if (finite(value)) {
      line.push((drawing?'L':'M') + x + ' ' + y);
      dots.push('<i style="left:'+x+'%;top:'+y+'px"></i>');
    }
    drawing = finite(value);
  });
  const path = line.join(' ');
  const area = values.length === 6 ? '<path d="'+path+' V74 H8.333Z" fill="url(#fill)"/>' : '';
  const plot = '<div class="plot"><svg viewBox="0 0 100 74" preserveAspectRatio="none" aria-hidden="true">' +
    '<defs><linearGradient id="fill" x2="0" y2="1"><stop stop-color="var(--accent)" stop-opacity=".2"/>' +
    '<stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>' + area +
    '<path d="'+path+'" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none" vector-effect="non-scaling-stroke"/></svg>' +
    dots.join('') + '</div>';
  const now = clock(Date.now());
  const times = visible.map(({local}) => {
    const current = now.date === local.date && now.hour === local.hour;
    return current ? '<div class="active">现在</div>' : '<div>'+local.hour+'时</div>';
  });
  $('hour-window').innerHTML =
    '<div class="six clock">'+times.join('')+'</div>' +
    '<div class="six icons">'+visible.map(h => '<div>'+icon(h.code)+'</div>').join('')+'</div>' + plot +
    '<div class="six pop" aria-label="降水概率">'+visible.map(h => '<div>'+h.pop+'</div>').join('')+'</div>';
}

function dailyRows(daily) {
  const temps = list(daily.temperature).slice(0,3);
  const range = temps.flatMap(t => [t?.min,t?.max]).filter(finite);
  const low = Math.min(...range), high = Math.max(...range);
  const span = Math.max(1,high-low);
  return temps.map((t,i) => {
    const code = daily.skycon?.[i]?.value;
    const day = /^\d{4}-\d{2}-\d{2}/.test(t?.date) ? label(t.date.slice(0,10)) : dayNames[i];
    const bar = finite(t?.min) && finite(t?.max) ? '<b style="margin-left:'+100*(t.min-low)/span+'%;width:'+
      100*(t.max-t.min)/span+'%"></b>' : '';
    return '<div class="day"><span>'+esc(day)+'</span><span>'+icon(code)+desc(code)+'</span>' +
      '<span>'+temp(t?.min)+'</span><span class="track">'+bar+'</span><span>'+temp(t?.max)+'</span></div>';
  }).join('');
}
function metrics(items) {
  return '<div class="metrics">'+items.map(([title,value]) =>
    '<div><small>'+esc(title)+'</small><b>'+esc(value)+'</b></div>').join('')+'</div>';
}
function realTime(rt) {
  function format(n,unit,scale = 1,places = 0) {
    return finite(n) ? Number((n*scale).toFixed(places)) + unit : '—';
  }
  const deg = rt.wind?.direction;
  const wind = finite(deg) ? ['北','东北','东','东南','南','西南','西','西北'][((Math.round(deg/45)%8)+8)%8]+'风' : '风速';
  return metrics([
    ['湿度',format(rt.humidity,'%',100)], [wind,format(rt.wind?.speed,' km/h',1,1)],
    ['气压',format(rt.pressure,' hPa',0.01)], ['能见度',format(rt.visibility,' km',1,1)],
    ['云量',format(rt.cloudrate,'%',100)],['降水强度',format(rt.precipitation?.local?.intensity,' mm/h',1,2)]
  ]);
}
function life(daily) {
  const indices = daily.life_index || {};
  const keys = {ultraviolet:'紫外线',dressing:'穿衣',comfort:'舒适度',carWashing:'洗车',coldRisk:'感冒'};
  const items = Object.entries(keys).map(([key,title]) => {
    const item = indices[key]?.[0];
    return [title,item?.desc || item?.index || '—'];
  });
  const air = data.result.realtime.air_quality;
  items.push(['空气质量',[air?.aqi?.chn,air?.description?.chn].filter(v => v != null).join(' · ') || '—']);
  return metrics(items);
}
function details() {
  $('details').hidden = false;
  document.querySelectorAll('.tabs button').forEach((el,i) => el.setAttribute('aria-pressed',String(i === tab)));
  const daily = data.result.daily || {};
  const content = tab === 0 ? dailyRows(daily) : tab === 1 ? realTime(data.result.realtime) : life(daily);
  $('detail').innerHTML = content || '<p class="empty">暂无每日预报</p>';
}

function display(snapshot,cached) {
  data = snapshot;
  updated = millis(data.server_time);
  if (!finite(updated)) updated = Date.now();
  clock = makeClock(data.timezone);
  currentWeather(cached);
  alerts(cached);
  hours = extractHours(data.result.hourly);
  chart();
  details();
}

async function load() {
  if (!city) return;
  active?.abort();
  const request = new AbortController();
  active = request;
  const cacheKey = 'caiyun_v2:' + city;
  const timeout = setTimeout(() => request.abort(),15000);
  $('refresh').setAttribute('aria-busy','true');
  lastCheck = Date.now();
  let problem = '网络暂时不可用。';
  try {
    const res = await fetch('/api/weather?city=' + encodeURIComponent(city),{signal:request.signal,cache:'no-store'});
    const result = await res.json();
    if (active !== request) return;
    if (!res.ok || result.status !== 'ok' || !finite(result.result?.realtime?.temperature)) {
      problem = result.error || '天气数据暂时不可用。';
      throw new Error();
    }
    if (!finite(millis(result.server_time))) result.server_time = Math.floor(Date.now()/1000);
    failed = false;
    message('');
    display(result,false);
    save(cacheKey,JSON.stringify(result));
  } catch {
    if (active !== request) return;
    failed = true;
    if (request.signal.aborted) problem = '天气请求超时。';
    let previous = data;
    if (!previous) {
      try { previous = JSON.parse(read(cacheKey)); } catch { previous = null; }
    }
    const ts = millis(previous?.server_time);
    if (finite(ts) && Date.now()-ts < 86400000 && finite(previous?.result?.realtime?.temperature)) {
      display(previous,true);
      message(problem+' 当前显示的是缓存数据，预报和预警可能已过期。');
    } else {
      data = null;
      $('report').textContent = '暂时没有天气数据';
      for (const id of ['tip','details','hours','sun']) $(id).hidden = true;
      $('warnings').replaceChildren();
      message(problem);
    }
  } finally {
    clearTimeout(timeout);
    if (active === request) {
      active = null;
      $('refresh').setAttribute('aria-busy','false');
    }
  }
}
function checkForUpdate() {
  if (document.hidden || !city || active) return;
  if (data) solar();
  if (Date.now()-lastCheck >= (failed ? 60000 : interval)) load();
}

setTheme(read('caiyun_theme'));
$('theme').onchange = () => { setTheme($('theme').value); save('caiyun_theme',$('theme').value); };
$('refresh').onclick = $('retry').onclick = () => { if (!active) load(); };
$('prev').onclick = () => { offset -= 6; chart(); };
$('next').onclick = () => { offset += 6; chart(); };
document.querySelectorAll('.tabs button').forEach((el,i) => {
  el.onclick = () => { tab = i; details(); };
});
let touch;
$('hour-window').addEventListener('touchstart',e => {
  touch = e.touches.length === 1 ? e.touches[0] : null;
},{passive:true});
$('hour-window').addEventListener('touchend',e => {
  if (!touch) return;
  const dx = e.changedTouches[0].clientX-touch.clientX;
  const dy = e.changedTouches[0].clientY-touch.clientY;
  touch = null;
  if (Math.abs(dx) > Math.max(35,Math.abs(dy)*1.2)) $(dx < 0 ? 'next' : 'prev').click();
},{passive:true});
if (city) {
  buildPicker();
  selectCity(city);
} else {
  $('refresh').hidden = $('retry').hidden = true;
  $('report').textContent = '还没有可用地点';
  message('请在 Cloudflare 配置 CITIES 或 city、city1 等变量，然后重新部署。');
}
document.addEventListener('visibilitychange',checkForUpdate);
window.addEventListener('pageshow',checkForUpdate);
window.addEventListener('online',() => { if (failed && !active) load(); });
setInterval(checkForUpdate,60000);
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
</script>
</body>
</html>`;

// 独立应用与主屏幕使用的本地图标 (PNG)。
const ICON_192 = "iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAMAAABlApw1AAAASFBMVEX3/f/x+//x+v/x+v7v+///3Yf/3IT/3IP/zGLn8fCgzOf/vU2Eko4mVoMmVYIlVYIkVYIbRXIXO2YWO2cWO2YWO2UVO2YQNWFWGlpCAAAHpUlEQVR42u2d2ZabMAyGxTJJoEAAJ/D+b1oZs9gJ4AXbkHOsXnTazmn/z5JsIYsUXj9uEAACQAAIAAEgAASAABAAAkAACAABIAAEAH/27t7Uhq+HL7sfAqDCSUOtZka/JKSbgK4NgDIJVV5+GuWgEJcGeFP19RPlPr9shCD6COBv8Zn657bhHzbN631JgGHxd9VPDNQN1wNA+U+5+hlBxwvgR36tKH9C6N4XAnivy6/Y/lNVqwjKcQQelv8r9ssKddeTrVFgOituSOBc/8fyVyh+0j2dAexXHwiKyQyuw0dMXia3LIri32JFMfw2OkL4VrUwArebZ1OKq1/XVclr5ygYw0cYnQvwoZ8u84b6hUFEUCBwCNAJ4V/J5M8IAkF3HoCYviryR4Sq1PGBQwBRv5L8AUFwgpTAGUDHxT9Gv6p85gQNAnC2fy4icO9Z1f9A23ACF0aSPAD3+nFBV6Tf7/c/tBv+/I3BhxGeB513ANyAtvWj+EH67XbHH7fbgPHYI3j79wD/z4v6qXqUTpWPhj5AiNtjm2AvDcBxAH3oH+Rz4heI2weCQLATROAkgLj8FfSj/PuKfMbwgVDUc21U1n49sJwAeCqJy78pf0S4i3uRQhCB0wCq+P3zsRo8IoLghII7DzYrUwcAhHNAwYePTD5zAkdQzj7YdgE4dICQAEr6BydwBPWzkuUxOHTAs9bXLxIsQbTpAnDnAD6A1PWLBEtZtHUeg7MtiA+gh4Z+ejY/vneiLReAsyKUc4CmfqwwvvMYSyIvAHME8UewlnwxiKRZAK5S2NwBIsGcBX4AlhTmzuC/m7YtR3LBpbFPgEMO+HBBtecCcFRHV/MZ8Ljp60eAbxf4AHiT6msPNXGA4IIlqzr3AE35VcWZyBdcsFREa2cZuE4BMwdQhK/DbDWGwPoxzPr+9VJEGOqfY2g/CewCkIrdmDbNvImOT7xWksA1AGnpDXaJzfM8z7PBaPsBH8OGR17jGJqSYLU9AfbUv/q+KYs8S4BaOlmUUA4Ths/DeLUcAlvy+74r84xKjxLRYqSgELSVZVSTLiXpyoMl2JLfFDmKj6ngT2MQyeCHP6MsdgzQdigfFz9Ov8UvEMhAEZQDSXEbOg5ACJO/o35iiNJM3Qm+ADB6lORrI/gBwOivckX5DIEGkhKBFwCM/iJRlz8iZErVhQ+Atic57pqxniVpst9i9AbQ9k0Oia5+5gR5IrjfRjH8M0hjE0OCm5TANUDbl6b6BwJ5KrstJVB/AkkcHyE4s5g7ED8zwf5lgdtyGk/f7MD6TwSnPdCQrssPrf9E8Kf0SGkfoO2P66cE24ns9qG+7YuD8cMAomQzkVfbKrY6czSBIwsAO2ngtrFFrATQbhqod3fhtAAaq4r1IHLZ3CXd4R1U6gL13q4BAHVAGtuyJFpxAZcB/2R3THCqA7by2OUVk10HrB8G3DWl9Uu+1q4DxpqItr3mBqR4zTrPS1i6ZrXtAIrwN41uDd07pxfdpKVFRBJbJqDGOqm0e8dNrDxrm6MGQ/cTnwKi2IVFacq6d66GPbB/hd1P7N3ajiDOC9g2Qoa7k3Eb1v3M0ix14wC+i5rdrA88Yf8K5acYpmns2obe10Octdk4A5QBCG0fDvKjKI69IPxxI3O7s6+gFP3VsPpuw0c8HCAvm9LO2CV54fJ7lT8gQFY0pXRmUQGAYPsz9a6fEgAjKJ+HRo9J37Hwif3qp5nACCTj6yArfSb9/i2JKMGx8Xtyon5GUMteQgHZ0+95+uM4hazsyQEAck7+8gT5EQDafz5VPyUo+tYUoO0IGxg4Tz/di6p9H4BCAJ2ofwii1gwAC4jsdAfQA63cJYC9Bu6ZO9ACkJsBtKMD0uh0gl0XwKUzQCELYPsK9QoZQA2ypiMGABdxgOwsgO0iIrtACsvTGLYv8S4SQfTZpu30Acpr7EGsKt0p6eCiZZzogp0kgM1T7CopYAbwel8KINcFwBzOr5LDhgBVdiUA3IZaTYALbUIUoAkAAcB3DlwriU220d8GeHXtj5/EpP95gEsVc0bV6P42dOhJLdXfRfUB9rehCI485IL7JzJJEkCaH7EMfDwT7yRBdEw/Gmh1Jfbao2DQWMROzVHT8EFi1heaY2gl4aLkMIDGxIh5Z26zHPIKkEjuOHabuxsu8BpCieSKY6+9Xm5lgcckljlg/4Ij3+ou+ttGZdcD+wDbJWmEr0wam8ZBduiObD4LVrdSX4V015kDzJc0Z5V0OElXSRwguSee7ilPIkikASS/qW/OI0hU9MuGPeis00kEavoVxm1OIkgjJf0KA08YRSdkMr6jpqRfYeSMvvE5EkQewycrlfQrDf1148yiLyfgyB/kjZp+pbHL4a3nsbCLvMjPir5rbX7yNw6OljOC09HdNKbyu74lL6sfXU4YAgukJHE1PI3qIS+a/qW4/FrD3zg9XRWjG3BG27LFw8eBJFlR9srRoz1+j15AhvGDU1KwanGW5XlRdX3fKkeP/gsQ+OkvyNC3TVVat6ahf/Wr1Vl9k1dQ8B0OnMXsHVjXttrqTd+lJPatJQbiw39lFAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABICftP8uqewaA87tfwAAAABJRU5ErkJggg==";
const ICON_512 = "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";
