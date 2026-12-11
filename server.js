// MB World — 서비스매니저 라운지 실시간 서버
// 실행: npm install && npm start   (기본 포트 3000)
// 환경변수: PORT, DATA_DIR(기록 저장 폴더)
//   LINK_SECRET  설정 시 월드별 고정 초대 링크(/?w=<월드>&k=<토큰>)를 받은 사람만 입장
//   ADMIN_KEY    관리자 페이지(/admin?key=...)에서 13개 월드 링크 확인·재발급, 모든 월드 입장
//   ACCESS_CODE  (LINK_SECRET 미사용 시) 입장 코드
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const LINK_SECRET = (process.env.LINK_SECRET || '').trim();
const ADMIN_KEY = (process.env.ADMIN_KEY || '').trim();
const ACCESS_CODE = LINK_SECRET ? '' : (process.env.ACCESS_CODE || '').trim();
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PHRASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'phrases.json'), 'utf8')).list;
const HTML_PATH = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public', 'index.html') : path.join(__dirname, 'index.html');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- persistence ----------
const FILE = path.join(DATA_DIR, 'world.json');
let store = { chat: [], chatW: {}, players: {}, wishes: {}, worldSalt: {}, news: [], wnews: {}, go610: 1 };
try { store = Object.assign(store, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) {}
store.chatW = store.chatW || {}; store.chatQ = store.chatQ || {}; store.wnews = store.wnews || {}; store.worldSalt = store.worldSalt || {};
if (!store.newsEdited) { try { store.news = JSON.parse(fs.readFileSync(path.join(__dirname, 'news.json'), 'utf8')); } catch (e) { store.news = store.news || []; } }
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(FILE + '.tmp', JSON.stringify(store), err => { if (!err) fs.rename(FILE + '.tmp', FILE, () => {}); });
  }, 1500);
}

// ---------- helpers ----------
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f​-‏‪-‮]/g, '').trim().slice(0, n);
const color = c => (/^#[0-9a-f]{6}$/i.test(c) ? c : '#c9ced6');
const num = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(+v || 0)));
const kstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
let WX = null;
// ---------- daily visit log ----------
function visitDay(day) { store.visits = store.visits || {}; const v = store.visits[day] || (store.visits[day] = {});
  const keys = Object.keys(store.visits).sort(); while (keys.length > 14) delete store.visits[keys.shift()]; return v; }
function visitStart(c) { const now = Date.now(), v = visitDay(kstDay()), r = v[c.token] || (v[c.token] = { n: c.n, p: c.p, first: now, last: now, cnt: 0, ms: 0 });
  r.n = c.n; r.p = c.p; r.last = now; r.cnt++; r.w = [...new Set([...(r.w || []), c.world])]; c.joinAt = now; c.visitDay = kstDay(); save(); }
function visitEnd(c) { if (!c.joinAt) return; const now = Date.now(), v = visitDay(c.visitDay || kstDay()), r = v[c.token]; if (r) { r.ms += now - c.joinAt; r.last = now; } c.joinAt = 0; save(); }
function visitProfile(c) { const r = visitDay(c.visitDay || kstDay())[c.token]; if (r) { r.n = c.n; r.p = c.p; } }
async function refreshWeather() {
  try {
    const r = await fetch('https://api.open-meteo.com/v1/forecast?latitude=37.5665&longitude=126.978&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FSeoul&forecast_days=1', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (!j.daily || !j.current) throw new Error('bad response ' + r.status + ' ' + JSON.stringify(j).slice(0, 160));
    const w = { code: j.daily.weather_code[0], now: j.current.weather_code, t: Math.round(j.current.temperature_2m), tmax: Math.round(j.daily.temperature_2m_max[0]), tmin: Math.round(j.daily.temperature_2m_min[0]), pop: (j.daily.precipitation_probability_max || [null])[0], day: kstDay(), at: Date.now() };
    const changed = !WX || WX.code !== w.code || WX.t !== w.t; WX = w;
    if (changed && typeof broadcast === 'function') broadcast({ type: 'weather', wx: WX });
  } catch (e) { console.log('weather fetch failed', e.message); setTimeout(refreshWeather, / 429 /.test(e.message) ? 60 * 60e3 : 5 * 60e3); }
}
setTimeout(refreshWeather, 500); setInterval(refreshWeather, 20 * 60e3);
function normStats(s) {
  if (!s || typeof s !== 'object') return null;
  const d = s.day && typeof s.day === 'object' ? s.day : {};
  return {
    pts: num(s.pts, 0, 1e9), bolts: num(s.bolts, 0, 1e9), set: num(s.set, 0, 107), best: num(s.best, 0, 36e5), race: num(s.race, 0, 36e5), gp: num(s.gp, 0, 36e5),
    g610: num(s.g610, 0, 15), smash: num(s.smash, 0, 9999), streak: num(s.streak, 0, 9999), last: clean(s.last, 10), days: num(s.days, 0, 99999),
    day: { d: clean(d.d, 10), polish: num(d.polish, 0, 99), coffee: num(d.coffee, 0, 99), laps: num(d.laps, 0, 999), quiz: num(d.quiz, 0, 1), wish: num(d.wish, 0, 1), zen: num(d.zen, 0, 1), tr: num(d.tr, 0, 1023), ring: num(d.ring, 0, 99), bolt: num(d.bolt, 0, 999), smash: num(d.smash, 0, 99), gift: num(d.gift, 0, 1) },
  };
}

// ---------- anonymous random nicknames (same lists as client) ----------
const NA = ['포근한','느긋한','반짝이는','용감한','다정한','씩씩한','조용한','유쾌한','상냥한','멋진','슬기로운','부지런한','행복한','신나는','든든한','산뜻한','차분한','명랑한','따뜻한','재빠른','엉뚱한','수줍은','당당한','성실한','배고픈','졸린','호기심많은','낭만적인','깔끔한','꼼꼼한'];
const NN = ['수달','펭귄','고래','여우','판다','다람쥐','부엉이','돌고래','토끼','코알라','고양이','강아지','햄스터','알파카','라쿤','미어캣','거북이','기린','사슴','곰','물개','오리','참새','고슴도치','치타','라마','두더지','해달','앵무새','하마'];
const nickOf = s => { s = Math.abs(s | 0); return NA[s % NA.length] + ' ' + NN[Math.floor(s / NA.length) % NN.length] + ' ' + (Math.floor(s / (NA.length * NN.length)) % 90 + 10); };
const BADW = /(씨\s*발|시\s*발|ㅅ\s*ㅂ|ㅆ\s*ㅂ|병\s*신|ㅂ\s*ㅅ|개\s*새|좆|존\s*나|지\s*랄|미친\s*[놈년]|꺼\s*져|닥\s*쳐|fuck|shit|bitch)/gi;
const CHAT_DAY = 10;
// ---------- worlds & permanent invite links ----------
const WORLDS = [['all', '전체'], ['mbk', 'MBK'], ['hsmc', 'HSMC'], ['hsml', 'HSML'], ['hstc', 'HSTC'], ['jam', 'JAM'], ['jin', 'JIN'], ['kcc', 'KCC'], ['khm', 'KHM'], ['mto', 'MTO'], ['ssm', 'SSM'], ['star', 'STAR'], ['tmm', 'TMM']];
const WL = Object.fromEntries(WORLDS);
const isWorld = w => Object.prototype.hasOwnProperty.call(WL, w);
function worldToken(w) {
  const salt = (store.worldSalt || {})[w] || 0;
  return crypto.createHmac('sha256', LINK_SECRET || 'dev').update('world:' + w + ':' + salt).digest('base64url').slice(0, 12);
}
const adminTok = () => crypto.createHmac('sha256', ADMIN_KEY || 'none').update('mbw-admin').digest('base64url').slice(0, 24);
function cookies(req) { const o = {}; (req.headers.cookie || '').split(';').forEach(c => { const i = c.indexOf('='); if (i > 0) o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); }); return o; }
const safeEq = (a, b) => { const A = Buffer.from(String(a)), B = Buffer.from(String(b)); return A.length === B.length && crypto.timingSafeEqual(A, B); };
const isAdminReq = req => !!ADMIN_KEY && !!cookies(req).mbwa && safeEq(cookies(req).mbwa, adminTok());
// worlds this browser holds a valid pass for (cookie "mbw" = "w.tok~w.tok")
function cookieWorlds(req) {
  return (cookies(req).mbw || '').split('~').map(p => p.split('.')).filter(([w, t]) => isWorld(w) && t && safeEq(t, worldToken(w))).map(([w]) => w);
}
// → { world, admin, worlds, setCookie } or null
function access(req) {
  const q = new URL(req.url, 'http://x').searchParams, qw = (q.get('w') || '').toLowerCase(), qk = q.get('k') || '';
  if (!LINK_SECRET) return { world: isWorld(qw) ? qw : 'all', admin: true, worlds: WORLDS.map(w => w[0]) };
  const admin = isAdminReq(req);
  let ws = cookieWorlds(req), fresh = false;
  if (isWorld(qw) && qk && safeEq(qk, worldToken(qw)) && !ws.includes(qw)) { ws = [qw, ...ws]; fresh = true; }
  if (admin) return { world: isWorld(qw) ? qw : (ws[0] || 'all'), admin, worlds: WORLDS.map(w => w[0]), fresh, ws };
  if (!ws.length) return null;
  return { world: ws.includes(qw) ? qw : ws[0], admin: false, worlds: ws, fresh, ws };
}
function origin(req) { const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0]; return proto + '://' + req.headers.host; }
const EXPIRED = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MB World</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0f12;color:#e9ebef;font-family:system-ui,'Noto Sans KR',sans-serif;text-align:center;padding:24px}b{color:#00adef}.c{max-width:360px}h1{letter-spacing:.2em;font-size:20px}p{color:#9aa0aa;line-height:1.7;font-size:14px}</style></head>
<body><div class="c"><h1><b>MB</b> WORLD</h1><p>이 링크는 사용할 수 없어요.<br>MB World는 파일럿 기간 동안 <b>초대 링크</b>로 들어올 수 있어요.<br>한 번 들어오면 이 기기에서는 계속 들어올 수 있어요.<br>담당자에게 소속 월드의 링크를 받아주세요.</p></div></body></html>`;
let QR = null; try { QR = require('qrcode'); } catch (e) {}
function fmtHM(ts) { return new Date(ts + 9 * 3600e3).toISOString().slice(11, 16); }
function fmtDur(ms) { const m = Math.round(ms / 60000); return m < 1 ? '1분 미만' : m < 60 ? m + '분' : Math.floor(m / 60) + '시간 ' + (m % 60) + '분'; }
function visitBox(logDay, vw) {
  const K = encodeURIComponent(ADMIN_KEY), vq = vw ? '&vw=' + vw : '';
  const esc = t => String(t).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const V = (store.visits || {})[logDay] || {}, now = Date.now(), live = new Map([...online.values()].filter(o => o.joined && o.joinAt).map(o => [o.token, o]));
  const rows = Object.entries(V).filter(([, r]) => !vw || (r.w || []).includes(vw)).map(([tk, r]) => { const o = live.get(tk); return { ...r, on: !!o, ms: r.ms + (o && logDay === kstDay() ? now - o.joinAt : 0) }; }).sort((a, b) => b.last - a.last);
  const days = Object.keys(store.visits || {}).sort().reverse().slice(0, 7);
  const tabs = days.map(d => `<a href="/admin?key=${K}&day=${d}${vq}#log" style="padding:6px 10px;border-radius:999px;border:1px solid #2a2d35;color:${d === logDay ? '#001018' : '#cfd3da'};background:${d === logDay ? '#00adef' : 'transparent'};text-decoration:none;font-size:12px">${d.slice(5).replace('-', '/')} · ${Object.values(store.visits[d]).filter(r => !vw || (r.w || []).includes(vw)).length}명</a>`).join('');
  const wtabs = [['', '전체'], ...WORLDS.filter(w => w[0] !== 'all'), ['all', '전체 월드만']].map(([w, l]) => `<a href="/admin?key=${K}&day=${logDay}${w ? '&vw=' + w : ''}#log" style="padding:5px 9px;border-radius:999px;border:1px solid #2a2d35;color:${(vw || '') === w ? '#001018' : '#cfd3da'};background:${(vw || '') === w ? '#3ddc84' : 'transparent'};text-decoration:none;font-size:12px">${l}</a>`).join('');
  const total = rows.reduce((a, r) => a + r.cnt, 0);
  const tr = rows.map(r => `<tr><td>${r.on ? '🟢 ' : ''}<b>${esc(r.n)}</b>${r.p ? `<br><span>${esc(r.p)}</span>` : ''}</td><td>${(r.w || []).map(w => WL[w] || w).join(', ')}</td><td>${fmtHM(r.first)}</td><td>${r.on ? '접속 중' : fmtHM(r.last)}</td><td>${r.cnt}회</td><td>${fmtDur(r.ms)}</td></tr>`).join('');
  return `<div class="box" id="log"><div class="l">📋 접속자 로그 · ${vw ? WL[vw] + ' · ' : ''}${logDay}${logDay === kstDay() ? ' (오늘)' : ''}</div>
<div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:8px">${wtabs}</div>
<a href="/admin/chatlog?key=${K}&w=${vw || 'all'}" style="display:block;margin-bottom:10px;color:#00adef;font-size:13px">💬 ${vw ? WL[vw] : '전체'} 한마디 로그 보기 →</a>
<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">${tabs}</div>
<div style="font-size:13px;margin-bottom:8px">방문 <b>${rows.length}명</b> · 접속 <b>${total}회</b> · 지금 접속 중 <b>${rows.filter(r => r.on).length}명</b></div>
${rows.length ? `<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12.5px;line-height:1.5"><thead><tr style="color:#9aa0aa;text-align:left"><th style="padding:6px 4px">이름 · 소속</th><th>월드</th><th>첫 접속</th><th>마지막</th><th>횟수</th><th>머문 시간</th></tr></thead><tbody>${tr}</tbody></table></div>` : '<div class="s">아직 기록이 없어요.</div>'}
<a href="/admin/visits.csv?key=${K}&day=${logDay}${vq}" style="display:block;text-align:center;margin-top:10px;color:#00adef;font-size:13px">⬇️ CSV로 받기</a>
<div class="s">시간은 한국 시간 기준이에요. 서버를 새로 배포하면 그 전 기록은 지워져요 (무료 서버 특성).</div></div>`;
}
function chatLogPage(w) {
  const K = encodeURIComponent(ADMIN_KEY), esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const L = ((store.chatW || {})[w] || []).slice().reverse();
  const tabs = WORLDS.map(([id, l]) => `<a href="/admin/chatlog?key=${K}&w=${id}" style="padding:5px 9px;border-radius:999px;border:1px solid #2a2d35;color:${id === w ? '#001018' : '#cfd3da'};background:${id === w ? '#00adef' : 'transparent'};text-decoration:none;font-size:12px">${l} ${((store.chatW || {})[id] || []).length}</a>`).join('');
  let lastDay = '', rows = '';
  for (const x of L) {
    const d = new Date(x.ts + 9 * 3600e3).toISOString(), day = d.slice(0, 10);
    if (day !== lastDay) { rows += `<div style="margin:16px 0 6px;color:#9aa0aa;font-size:12px">${day}</div>`; lastDay = day; }
    rows += `<div style="display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-top:1px solid #23262d"><div style="flex:1;font-size:14px;line-height:1.5"><span style="color:#9aa0aa;font-size:12px">${d.slice(11, 16)}</span> <b>${esc(x.n)}</b><br>${esc(x.t)}</div><form method="post" action="/admin/chatdel?key=${K}&w=${w}&id=${esc(x.id)}&from=log"><button type="submit" style="background:none;border:1px solid #2a2d35;color:#ff8a8a;border-radius:10px;padding:6px 10px">삭제</button></form></div>`;
  }
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>한마디 로그 · ${esc(WL[w])}</title></head>
<body style="margin:0;background:#0e0f12;color:#e8eaed;font-family:-apple-system,'Noto Sans KR',sans-serif;padding:18px;max-width:640px;margin:0 auto">
<a href="/admin?key=${K}&vw=${w}#log" style="color:#00adef;font-size:13px;text-decoration:none">← 관리자 페이지</a>
<h2 style="margin:12px 0 6px">💬 ${esc(WL[w])} 한마디 로그</h2><div style="color:#9aa0aa;font-size:12.5px;margin-bottom:10px">최근 300개까지 보관 · 한국 시간 · 익명 닉네임 기준 · 배포하면 기록이 지워져요</div>
<div style="display:flex;gap:5px;flex-wrap:wrap">${tabs}</div>${rows || '<div style="color:#9aa0aa;margin-top:20px">아직 한마디가 없어요.</div>'}</body></html>`;
}
async function adminPage(req) {
  const logDay = (new URL(req.url, 'http://x').searchParams.get('day') || '').match(/^\d{4}-\d{2}-\d{2}$/) ? new URL(req.url, 'http://x').searchParams.get('day') : kstDay();
  const n = [...online.values()].filter(c => c.joined).length;
  const linkOf = w => origin(req) + '/?w=' + w + '&k=' + worldToken(w);
  const msgOf = (w, link) => `☕ MB World — 지점장님들의 쉼터${w === 'all' ? '' : ' · ' + WL[w]}\n\n머리가 복잡하거나 잠깐 숨 돌리고 싶을 때 들러보세요.\n낙하산 타고 내려와 천천히 걷고, 쉬고, 가볍게 인사 나누는 작은 공간이에요.\n\n🪂 비행기에서 낙하산으로 입장\n💎 매일 바뀌는 보물찾기 8곳\n🏁 지도 한 바퀴 MB 그랑프리 (3랩)\n🗼 등대·전망탑에 올라 풍경 보기\n🏊 강에서 수영 · 🧘 MB 홀에서 1분 쉬어가기\n☀️ 오늘 서울 날씨가 그대로 MB World에\n\n👉 ${w === 'all' ? 'MB World' : WL[w] + ' 전용'} 입장 링크 (한 번 들어오면 계속 이용할 수 있어요)\n${link}\n\n※ 앱 설치 없이 링크만 누르면 돼요 · 즐겨찾기 해두시면 편해요`;
  const msgEnOf = (w, link) => `☕ MB World — A Little Break for Our Service Managers${w === 'all' ? '' : ' · ' + WL[w]}\n\nWhen your head feels full or you just need a breather, drop by.\nParachute in, take a slow walk, sit for a moment, and say hi to colleagues.\n\n🪂 Enter by parachute from a plane\n💎 Daily treasure hunt — 8 hidden chests\n🏁 MB Grand Prix — 3 laps around the whole map\n🗼 Climb the lighthouse & lookout towers\n🏊 Swim in the river · 🧘 Take a 1-minute rest in MB Hall\n☀️ Today's Seoul weather, live in MB World\n\n👉 Your ${w === 'all' ? 'MB World' : WL[w]} entry link (it keeps working — bookmark it)\n${link}\n\n※ No app needed — just tap the link`;
  const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const K = encodeURIComponent(ADMIN_KEY), openW = new URL(req.url, 'http://x').searchParams.get('w');
  const cnt = w => [...online.values()].filter(c => c.joined && c.world === w).length;
  let worldRows = '';
  for (const [w, label] of WORLDS) {
    const link = linkOf(w), wn = (store.wnews || {})[w] || [];
    let qr = ''; try { if (QR) qr = await QR.toString(link, { type: 'svg', margin: 1, width: 180, color: { dark: '#000000', light: '#ffffff' } }); } catch (e) {}
    worldRows += `<details id="w-${w}"${openW === w ? ' open' : ''}><summary><b>${esc(label)}</b>${w === 'all' ? ' <span>· 누구나</span>' : ''}<span style="margin-left:auto">${cnt(w) ? '🟢 ' + cnt(w) + '명' : ''}${wn.length ? ' · 📌' + wn.length : ''}</span></summary>
<textarea id="L_${w}" rows="2" readonly>${esc(link)}</textarea>
<div class="row"><button type="button" data-copy="L_${w}">링크 복사</button><a class="btn g" href="/?w=${w}" target="_blank" rel="noopener">🚪 입장</a></div>
<div class="row"><button type="button" class="g" data-share="M_${w}">📤 한국어 문구</button><button type="button" class="g" data-share="E_${w}">📤 English</button></div>
<textarea id="M_${w}" rows="6" readonly>${esc(msgOf(w, link))}</textarea><textarea id="E_${w}" rows="4" readonly style="margin-top:6px">${esc(msgEnOf(w, link))}</textarea>
${qr ? `<div class="qr">${qr}</div>` : ''}
<div class="row"><a class="btn g" href="/admin?key=${K}&vw=${w}#log">📋 ${esc(label)} 접속자 로그</a><a class="btn g" href="/admin/chatlog?key=${K}&w=${w}">💬 한마디 전체 로그</a></div>
<div class="l" style="margin-top:14px">💬 최근 한마디 (익명 · 부적절하면 삭제)</div>
${((store.chatW || {})[w] || []).slice(-15).reverse().map(x => `<div class="it"><div><b>${esc(x.n)}</b> <span>${new Date(x.ts + 9 * 3600e3).toISOString().slice(5, 16).replace('T', ' ')}</span><br>${esc(x.t)}</div><form method="post" action="/admin/chatdel?key=${K}&w=${w}&id=${esc(x.id)}"><button class="g" type="submit" style="width:auto;padding:6px 10px;margin:0">삭제</button></form></div>`).join('') || '<div class="s" style="margin-top:0">아직 없어요.</div>'}
<div class="l" style="margin-top:14px">📌 ${esc(label)} 월드 전광판 (이 월드에만 보여요 · 최대 6개)</div>
${wn.map(x => `<div class="it"><div><b>${esc(x.t)}</b>${x.d ? `<br><span>${esc(x.d)}</span>` : ''}${x.u ? `<br><a href="${esc(x.u)}" target="_blank" rel="noopener">${esc(x.u)}</a>` : ''}</div><form method="post" action="/admin/wnews?key=${K}&w=${w}"><input type="hidden" name="del" value="${esc(x.id)}"><button class="g" type="submit" style="width:auto;padding:6px 10px;margin:0">삭제</button></form></div>`).join('')}
<form method="post" action="/admin/wnews?key=${K}&w=${w}"><input name="t" maxlength="40" placeholder="제목" required><input name="d" maxlength="80" placeholder="한 줄 설명 (선택)"><input name="u" maxlength="500" placeholder="링크 https://... (선택)" inputmode="url"><button type="submit">${esc(label)} 전광판에 올리기</button></form>
<form method="post" action="/admin/rotate?key=${K}&w=${w}" onsubmit="return confirm('${esc(label)} 링크를 새로 만들까요? 이미 들어온 사람도 새 링크로 다시 들어와야 해요.')"><button class="g" type="submit" style="color:#ff8a8a">링크가 퍼졌을 때 · 새 링크로 바꾸기</button></form>
</details>`;
  }
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MB World 관리자</title>
<style>body{margin:0;background:#0e0f12;color:#e9ebef;font-family:system-ui,'Noto Sans KR',sans-serif;padding:24px;display:flex;justify-content:center}.c{width:min(460px,100%)}h1{font-size:18px;letter-spacing:.15em}h1 b{color:#00adef}
.box{background:#16181d;border:1px solid #2a2d35;border-radius:16px;padding:18px;margin-top:14px}.l{font-size:12px;color:#9aa0aa;margin-bottom:6px}
textarea{width:100%;box-sizing:border-box;background:#0f1115;border:1px solid #2a2d35;border-radius:10px;padding:12px;font:inherit;font-size:14px;color:#e9ebef;resize:none;-webkit-user-select:text;user-select:text}
button{all:unset;cursor:pointer;display:block;text-align:center;background:#00adef;color:#001018;font-weight:700;padding:12px;border-radius:12px;margin-top:10px;width:100%;box-sizing:border-box}button.g{background:transparent;color:#cfd3da;border:1px solid #2a2d35}
input{width:100%;box-sizing:border-box;background:#0f1115;border:1px solid #2a2d35;border-radius:10px;padding:11px 12px;font:inherit;font-size:14px;color:#e9ebef;margin-top:8px}.it{display:flex;gap:10px;align-items:center;justify-content:space-between;border-top:1px solid #2a2d35;padding:10px 0;font-size:13px;line-height:1.6}.it span{color:#9aa0aa}.it a{color:#00adef;word-break:break-all}.it form{flex:none}button.x{width:auto;padding:8px 12px;margin:0;font-size:12px}
.qr{background:#fff;border-radius:12px;padding:10px;width:200px;margin:14px auto 0}.qr svg{display:block;width:100%;height:auto}.s{font-size:12px;color:#9aa0aa;line-height:1.7;margin-top:10px}
details{border-top:1px solid #2a2d35;padding:10px 0}details:first-of-type{border-top:0}summary{cursor:pointer;display:flex;gap:6px;align-items:center;font-size:15px;list-style:none}summary::-webkit-details-marker{display:none}summary span{font-size:12px;color:#9aa0aa}details[open] summary{color:#00adef;margin-bottom:8px}.row{display:flex;gap:8px}.row>*{flex:1}a.btn{all:unset;cursor:pointer;display:block;text-align:center;padding:12px;border-radius:12px;margin-top:10px;box-sizing:border-box;border:1px solid #2a2d35;color:#cfd3da}
#toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);background:#00adef;color:#001018;font-weight:700;padding:10px 18px;border-radius:999px;opacity:0;transition:opacity .3s;pointer-events:none}</style></head>
<body><div class="c"><h1><b>MB</b> WORLD · 관리자</h1>
<div class="box"><div class="l">🌐 13개 월드 · 고정 초대 링크 (한 번 받으면 계속 입장) · 지금 전체 ${n}명</div>
<div class="s" style="margin-top:0">월드를 누르면 링크·공유 문구·QR·월드 전용 전광판이 열려요. 관리자는 🚪 입장으로 모든 월드에 들어갈 수 있어요.</div>
${worldRows}</div>
${visitBox(logDay, isWorld((new URL(req.url, 'http://x').searchParams.get('vw') || '').toLowerCase()) ? new URL(req.url, 'http://x').searchParams.get('vw').toLowerCase() : '')}
<div class="box" id="go610"><div class="l">🏔️ Go 610 캠페인 (전광판 첫 화면 · 확인하면 +10P와 등반 장비)</div>
<div class="s" style="margin-top:0">지금 단계: <b>${['꺼짐','CAMP 1','CAMP 2','CAMP 3','SUMMIT'][store.go610 | 0]}</b></div>
<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">${['꺼짐','CAMP 1','CAMP 2','CAMP 3','SUMMIT'].map((t, i) => `<form method="post" action="/admin/go610?key=${encodeURIComponent(ADMIN_KEY)}" style="flex:1"><input type="hidden" name="stage" value="${i}"><button type="submit" class="${(store.go610 | 0) === i ? '' : 'g'}" style="margin:0;padding:9px 4px;font-size:12px">${t}</button></form>`).join('')}</div>
<div class="s">단계를 올리면 접속 중인 사람에게 바로 반영돼요. 이미지가 아직 없는 단계는 글자로만 나와요.</div></div>
<div class="box" id="news"><div class="l">📢 공통 전광판 소식 (모든 월드 · 스크린 광장, 최대 6개 · 최신이 먼저)</div>
${(store.news || []).map(n => `<div class="it"><div><b>${esc(n.t)}</b>${n.d ? `<br><span>${esc(n.d)}</span>` : ''}${n.u ? `<br><a href="${esc(n.u)}" target="_blank" rel="noopener">${esc(n.u)}</a>` : ''}</div><form method="post" action="/admin/news?key=${encodeURIComponent(ADMIN_KEY)}" onsubmit="return confirm('이 소식을 내릴까요?')"><input type="hidden" name="del" value="${esc(n.id)}"><button class="g x" type="submit">내리기</button></form></div>`).join('') || '<div class="s">아직 올린 소식이 없어요.</div>'}
<form method="post" action="/admin/news?key=${encodeURIComponent(ADMIN_KEY)}" style="margin-top:12px"><input name="t" maxlength="40" placeholder="제목 (전광판에 크게 나와요)" required><input name="d" maxlength="80" placeholder="한 줄 설명 (선택)"><input name="u" maxlength="500" placeholder="링크 https://... (선택)" inputmode="url"><button type="submit">전광판에 올리기</button></form></div>
</div><div id="toast"></div><script>
function toast(t){var e=document.getElementById('toast');e.textContent=t;e.style.opacity=1;clearTimeout(e._t);e._t=setTimeout(function(){e.style.opacity=0},1800);}
function legacyCopy(el){el.removeAttribute('readonly');el.focus();el.select();el.setSelectionRange(0,99999);var ok=false;try{ok=document.execCommand('copy');}catch(e){}el.setAttribute('readonly','');el.blur();return ok;}
function copyFrom(id){var el=document.getElementById(id),t=el.value;
  if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(t).then(function(){toast('복사했어요 ✓')},function(){toast(legacyCopy(el)?'복사했어요 ✓':'글자를 길게 눌러 복사해 주세요')});}
  else toast(legacyCopy(el)?'복사했어요 ✓':'글자를 길게 눌러 복사해 주세요');}
document.querySelectorAll('[data-copy]').forEach(function(b){b.addEventListener('click',function(){copyFrom(b.getAttribute('data-copy'))});});
document.querySelectorAll('[data-share]').forEach(function(b){var id=b.getAttribute('data-share');b.addEventListener('click',function(){var t=document.getElementById(id).value;if(navigator.share)navigator.share({title:'MB World',text:t}).catch(function(){});else copyFrom(id);});});
</script></body></html>`;
}

// ---------- http ----------
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') { res.end('ok'); return; }
  const u0 = new URL(req.url, 'http://x');
  if (u0.pathname === '/weather') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(WX || {})); return; }
  if (u0.pathname === '/admin' || u0.pathname === '/admin/rotate' || u0.pathname === '/admin/news' || u0.pathname === '/admin/go610' || u0.pathname === '/admin/wnews' || u0.pathname === '/admin/chatdel' || u0.pathname === '/admin/chatlog' || u0.pathname === '/admin/visits.csv') {
    if (!ADMIN_KEY || !LINK_SECRET || !safeEq(u0.searchParams.get('key') || '', ADMIN_KEY)) { res.writeHead(404); res.end('not found'); return; }
    if (u0.pathname === '/admin/visits.csv') {
      const d = (u0.searchParams.get('day') || '').match(/^\d{4}-\d{2}-\d{2}$/) ? u0.searchParams.get('day') : kstDay(), V = (store.visits || {})[d] || {}, vw = (u0.searchParams.get('vw') || '').toLowerCase();
      const q = t => '"' + String(t).replace(/"/g, '""') + '"';
      const lines = ['이름,소속,월드,첫 접속,마지막,횟수,머문 시간(분)'].concat(Object.values(V).filter(r => !isWorld(vw) || (r.w || []).includes(vw)).sort((a, b) => a.first - b.first).map(r => [q(r.n), q(r.p || ''), q((r.w || []).map(w => WL[w] || w).join(' ')), fmtHM(r.first), fmtHM(r.last), r.cnt, Math.round(r.ms / 60000)].join(',')));
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="mbworld-visits-${isWorld(vw) ? vw + '-' : ''}${d}.csv"` }); res.end('﻿' + lines.join('\n')); return;
    }
    const aw = (u0.searchParams.get('w') || '').toLowerCase(), back = '/admin?key=' + encodeURIComponent(ADMIN_KEY) + (isWorld(aw) ? '&w=' + aw + '#w-' + aw : '');
    if (u0.pathname === '/admin/rotate' && req.method === 'POST') {
      if (isWorld(aw)) {
        store.worldSalt[aw] = (store.worldSalt[aw] || 0) + 1; save();
        for (const [ows, oc] of online) if (oc.world === aw && !oc.admin) ows.close(4001, 'rotated');
      }
      res.writeHead(303, { location: back }); res.end(); return;
    }
    if (u0.pathname === '/admin/chatdel' && req.method === 'POST' && isWorld(aw)) {
      const id = u0.searchParams.get('id') || ''; store.chatW[aw] = (store.chatW[aw] || []).filter(x => x.id !== id); save();
      broadcast({ type: 'chatdel', id }, null, aw); res.writeHead(303, { location: u0.searchParams.get('from') === 'log' ? '/admin/chatlog?key=' + encodeURIComponent(ADMIN_KEY) + '&w=' + aw : back }); res.end(); return;
    }
    if (u0.pathname === '/admin/chatlog') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(chatLogPage(isWorld(aw) ? aw : 'all')); return;
    }
    if (u0.pathname === '/admin/wnews' && req.method === 'POST' && isWorld(aw)) {
      let body = ''; req.on('data', d => { body += d; if (body.length > 8000) req.destroy(); });
      req.on('end', () => {
        const f = new URLSearchParams(body); let L = store.wnews[aw] || [];
        if (f.get('del')) L = L.filter(n => n.id !== f.get('del'));
        else {
          const t = clean(f.get('t'), 40), d = clean(f.get('d'), 80), uu = clean(f.get('u'), 500);
          if (t) L.unshift({ id: crypto.randomBytes(5).toString('hex'), t, d, u: /^https?:\/\/\S+$/i.test(uu) ? uu : '', at: Date.now() });
        }
        store.wnews[aw] = L.slice(0, 6); save(); broadcast({ type: 'wnews', items: store.wnews[aw] }, null, aw);
        res.writeHead(303, { location: back }); res.end();
      }); return;
    }
    if (u0.pathname === '/admin/go610' && req.method === 'POST') {
      let body = ''; req.on('data', d => { body += d; if (body.length > 200) req.destroy(); });
      req.on('end', () => {
        store.go610 = num(new URLSearchParams(body).get('stage'), 0, 4); save(); broadcast({ type: 'go610', stage: store.go610 });
        res.writeHead(303, { location: '/admin?key=' + encodeURIComponent(ADMIN_KEY) + '#go610' }); res.end();
      }); return;
    }
    if (u0.pathname === '/admin/news' && req.method === 'POST') {
      let body = ''; req.on('data', d => { body += d; if (body.length > 8000) req.destroy(); });
      req.on('end', () => {
        const f = new URLSearchParams(body); store.news = store.news || []; store.newsEdited = true;
        if (f.get('del')) store.news = store.news.filter(n => n.id !== f.get('del'));
        else {
          const t = clean(f.get('t'), 40), d = clean(f.get('d'), 80), uu = clean(f.get('u'), 500);
          if (t) store.news.unshift({ id: crypto.randomBytes(5).toString('hex'), t, d, u: /^https?:\/\/\S+$/i.test(uu) ? uu : '', at: Date.now() });
          store.news = store.news.slice(0, 6);
        }
        save(); broadcast({ type: 'news', items: store.news });
        res.writeHead(303, { location: '/admin?key=' + encodeURIComponent(ADMIN_KEY) + '#news' }); res.end();
      }); return;
    }
    const secureA = (req.headers['x-forwarded-proto'] || '').startsWith('https') ? '; Secure' : '';
    adminPage(req).then(h => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'set-cookie': `mbwa=${adminTok()}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secureA}` }); res.end(h); }); return;
  }
  const STATIC = { '/go610/camp1.jpg': 'image/jpeg', '/go610/camp2.jpg': 'image/jpeg', '/go610/camp3.jpg': 'image/jpeg', '/go610/summit.jpg': 'image/jpeg', '/bgm.mp3': 'audio/mpeg', '/bgm_morning.mp3': 'audio/mpeg', '/bgm_sunny.mp3': 'audio/mpeg', '/bgm_rainy.mp3': 'audio/mpeg', '/hall.mp3': 'audio/mpeg', '/hall.glb': 'model/gltf-binary', '/hall_props_lm.jpg': 'image/jpeg', '/hall_floor_lm.jpg': 'image/jpeg', '/hall_bake.json': 'application/json' };
  const urlPath = req.url.split('?')[0];
  if (STATIC[urlPath]) {
    const f = path.join(__dirname, urlPath.slice(1));
    fs.stat(f, (err, st) => {
      if (err) { res.writeHead(404); res.end(); return; }
      const range = req.headers.range;
      const base = { 'content-type': STATIC[urlPath], 'accept-ranges': 'bytes', 'cache-control': urlPath.startsWith('/go610/') ? 'no-cache' : urlPath.endsWith('.mp3') ? 'public, max-age=604800' : 'public, max-age=3600', 'last-modified': st.mtime.toUTCString() };
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
        let start = m[1] ? parseInt(m[1], 10) : 0, end = m[2] ? parseInt(m[2], 10) : st.size - 1;
        if (isNaN(start) || start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); res.end(); return; }
        end = Math.min(end, st.size - 1);
        res.writeHead(206, { ...base, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
        fs.createReadStream(f, { start, end }).pipe(res);
      } else { res.writeHead(200, { ...base, 'content-length': st.size }); fs.createReadStream(f).pipe(res); }
    });
    return;
  }
  if (u0.pathname !== '/' && u0.pathname !== '/index.html') { res.writeHead(404); res.end('not found'); return; }
  const acc = access(req);
  if (!acc) { res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(EXPIRED); return; }
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
  if (LINK_SECRET && acc.fresh) {
    const secure = (req.headers['x-forwarded-proto'] || '').startsWith('https') ? '; Secure' : '';
    headers['set-cookie'] = `mbw=${encodeURIComponent(acc.ws.map(w => w + '.' + worldToken(w)).join('~'))}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`;
  }
  if (u0.searchParams.get('w') !== acc.world || u0.searchParams.has('k')) { const sp = new URLSearchParams(u0.search); sp.delete('k'); sp.set('w', acc.world); headers.location = '/?' + sp.toString().replace(/=(?=&|$)/g, ''); res.writeHead(302, headers); res.end(); return; }
  fs.readFile(HTML_PATH, (err, html) => {
    if (err) { res.writeHead(500); res.end('index.html not found'); return; }
    res.writeHead(200, headers); res.end(html);
  });
});

// ---------- realtime ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024, verifyClient: info => { const a = access(info.req); info.req._acc = a; return !!a; } });
const online = new Map(); // ws -> client

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(obj, except, world) { const s = JSON.stringify(obj); for (const [ws, c] of online) if (ws !== except && ws.readyState === 1 && (!world || c.world === world)) ws.send(s); }
function peerOf(c) { return { id: c.id, lv: c.lv || 0, sk: c.sk || 0, g: c.g || 0, n: c.n, p: c.p, c: c.c, x: c.x, y: c.y, h: c.h, m: c.m, s: c.s || 0, xm: c.xm || 0, v: c.v || 0, ca: c.ca || 0, e: c.e, et: c.et }; }

function boardPayload(world) {
  const players = Object.entries(store.players).filter(([, p]) => (p.ws || []).includes(world)).map(([tok, p]) => ({
    id: [...online.values()].find(c => c.token === tok && c.world === world)?.id || 'x' + tok.slice(0, 6),
    n: p.n, p: p.p, c: p.c, pts: p.st.pts, bolts: p.st.bolts, best: p.st.gp || 0, streak: p.st.streak,
  }));
  const totalBolts = players.reduce((a, p) => a + p.bolts, 0);
  const top = [...players].sort((a, b) => b.pts - a.pts).slice(0, 10);
  const laps = players.filter(p => p.best > 0).sort((a, b) => a.best - b.best).slice(0, 5);
  const byId = new Map([...top, ...laps].map(p => [p.id, p]));
  const today = kstDay();
  const wishes = Object.values(store.wishes).filter(w => w.d === today && (w.w || 'all') === world).sort((a, b) => b.ts - a.ts).slice(0, 60);
  return { players: [...byId.values()], wishes, totalBolts };
}
const boardTimers = {};
function boardSoon(world) { clearTimeout(boardTimers[world]); boardTimers[world] = setTimeout(() => broadcast({ type: 'board', ...boardPayload(world) }, null, world), 800); }

wss.on('connection', (ws, req) => {
  const acc = req._acc || { world: 'all', admin: false, worlds: ['all'] };
  const c = { world: acc.world, admin: acc.admin, id: crypto.randomBytes(6).toString('hex'), token: null, joined: false, x: 1200, y: 900, h: 0, m: 0, e: null, et: 0, n: '', p: '', c: '#c9ced6', bucket: 40, lastChat: 0, alive: true };
  online.set(ws, c);
  send(ws, { type: 'hello_req', needCode: !!ACCESS_CODE });
  ws.on('pong', () => { c.alive = true; });

  ws.on('message', raw => {
    if (c.bucket <= 0) return; c.bucket--;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.type !== 'string') return;

    if (m.type === 'hello') {
      if (ACCESS_CODE && clean(m.code, 32) !== ACCESS_CODE) { send(ws, { type: 'denied', reason: 'code' }); return; }
      c.ns = Math.abs(m.ns | 0); c.n = nickOf(c.ns); c.p = ''; c.c = color(m.c); c.xm = Math.max(0, Math.min(2, m.xm | 0)); c.lv = Math.max(0, Math.min(5, m.lv | 0)); c.sk = Math.max(0, Math.min(c.lv, m.sk | 0)); c.g = Math.max(0, Math.min(4, m.g | 0));
      c.x = num(m.x, -2400, 4800); c.y = num(m.y, -1800, 3300);
      c.token = /^[a-z0-9]{8,64}$/i.test(m.token || '') ? m.token : crypto.randomBytes(12).toString('hex');
      // same person in another tab: keep only the newest
      for (const [ows, oc] of online) if (ows !== ws && oc.token === c.token && oc.joined) { visitEnd(oc); oc.joined = false; broadcast({ type: 'leave', id: oc.id }, ws, oc.world); ows.close(4000, 'replaced'); }
      c.joined = true; visitStart(c);
      const rec = store.players[c.token];
      if (rec) { rec.n = c.n; rec.p = c.p; rec.c = c.c; if (!(rec.ws || []).includes(c.world)) { rec.ws = [...(rec.ws || []), c.world]; save(); boardSoon(c.world); } }
      send(ws, {
        world: c.world, wlabel: WL[c.world], nick: c.n, chatLeft: (q => CHAT_DAY - (q && q.d === kstDay() ? q.n : 0))(store.chatQ[c.token]), admin: c.admin, worlds: c.admin ? WORLDS : WORLDS.filter(w => acc.worlds.includes(w[0])), wnews: store.wnews[c.world] || [],
        type: 'welcome', id: c.id,
        peers: [...online.values()].filter(o => o.joined && o !== c && o.world === c.world).map(peerOf),
        history: (store.chatW[c.world] || []).slice(-80), board: boardPayload(c.world), news: store.news || [], go610: store.go610 | 0, wx: WX, mystats: rec ? rec.st : null,
      });
      broadcast({ type: 'peer', ...peerOf(c) }, ws, c.world);
      return;
    }
    if (!c.joined) return;

    if (m.type === 'state') {
      c.xm = Math.max(0, Math.min(2, m.xm | 0)); c.lv = Math.max(0, Math.min(5, m.lv | 0)); c.sk = Math.max(0, Math.min(c.lv, m.sk | 0)); c.g = Math.max(0, Math.min(4, m.g | 0));
      c.x = num(m.x, -2400, 4800); c.y = num(m.y, -1800, 3300); c.h = Math.max(-7, Math.min(7, +m.h || 0)); c.m = m.m ? 1 : 0; c.s = m.s ? 1 : 0; c.v = Math.max(0, Math.min(3, m.v | 0)); c.ca = Math.max(-1e4, Math.min(1e4, +m.ca || 0));
      if (typeof m.e === 'string') { c.e = clean(m.e, 4); c.et = num(m.et, 0, 9e15); }
      broadcast({ type: 'peer', ...peerOf(c) }, ws, c.world);
    } else if (m.type === 'profile') {
      if (m.ns != null) { c.ns = Math.abs(m.ns | 0); c.n = nickOf(c.ns); } c.p = ''; c.c = color(m.c);
      visitProfile(c);
      const rec = store.players[c.token]; if (rec) { rec.n = c.n; rec.p = c.p; rec.c = c.c; save(); boardSoon(c.world); }
      broadcast({ type: 'peer', ...peerOf(c) }, ws, c.world);
    } else if (m.type === 'chat') {
      const now = Date.now(); if (now - c.lastChat < 600) return;
      let t;
      if (typeof m.t === 'string') {
        t = clean(m.t, 60).replace(BADW, '♡♡'); if (!t) return;
        const q = store.chatQ[c.token], d = kstDay(), used = q && q.d === d ? q.n : 0;
        if (used >= CHAT_DAY) { send(ws, { type: 'chatLeft', left: 0 }); return; }
        store.chatQ[c.token] = { d, n: used + 1 }; send(ws, { type: 'chatLeft', left: CHAT_DAY - used - 1 });
      } else { const pid = Number.isInteger(m.pid) ? m.pid : -1; t = PHRASES[pid]; if (!t) return; }
      c.lastChat = now;
      const msg = { id: crypto.randomBytes(6).toString('hex'), from: c.id, t, n: c.n, p: c.p, c: c.c, x: c.x, y: c.y, ts: now };
      const CH = store.chatW[c.world] || (store.chatW[c.world] = []); CH.push(msg); if (CH.length > 300) CH.splice(0, CH.length - 300); save();
      broadcast({ type: 'chat', m: msg }, null, c.world);
    } else if (m.type === 'stats') {
      const st = normStats(m.st); if (!st) return;
      const TP = [0, 20, 45, 75, 110, 150], tierOf = p => TP.reduce((l, t, i) => p >= t ? i : l, 0);
      const prev = store.players[c.token], lvNew = tierOf(st.pts), lvOld = prev && prev.lv != null ? prev.lv : null;
      store.players[c.token] = { n: c.n, p: c.p, c: c.c, st, lv: lvNew, ts: Date.now(), ws: [...new Set([...((prev && prev.ws) || []), c.world])] }; save(); boardSoon(c.world);
      if (lvOld != null && lvNew > lvOld) broadcast({ type: 'promo', n: c.n, p: c.p, lv: lvNew }, ws, c.world);
    } else if (m.type === 'wish') {
      const t = clean(m.t, 40); if (!t) return;
      store.wishes[c.token] = { t, n: c.n, p: c.p, c: c.c, d: kstDay(), ts: Date.now(), w: c.world }; save(); boardSoon(c.world);
    }
  });

  ws.on('close', () => { online.delete(ws); if (c.joined) { visitEnd(c); broadcast({ type: 'leave', id: c.id }, null, c.world); } });
});

setInterval(() => { for (const c of online.values()) c.bucket = Math.min(60, c.bucket + 40); }, 1000);
setInterval(() => { for (const [ws, c] of online) { if (!c.alive) { ws.terminate(); continue; } c.alive = false; try { ws.ping(); } catch (e) {} } }, 30000);

server.listen(PORT, () => console.log(`MB World running on http://localhost:${PORT}${ACCESS_CODE ? '  (입장 코드 사용 중)' : ''}`));
