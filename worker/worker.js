/**
 * SỔ THU CHI – Cloudflare Worker gửi thông báo đẩy (Web Push)
 *
 * Biến cần có (Settings → Variables and Secrets):
 *   APPS_URL       URL Web App của Apps Script (…/exec)
 *   API_KEY        mã truy cập của app (giống mã nhập vào PWA)
 *   VAPID_PUBLIC   khóa công khai VAPID (base64url, 65 byte)
 *   VAPID_PRIVATE  khóa riêng VAPID (base64url, 32 byte)
 *   VAPID_SUBJECT  (tuỳ chọn) mailto:email của bạn
 * Cron: "0 14 * * *" (21:00 giờ VN – nhắc ghi chép/động viên) và "0 1 * * *" (08:00 – đến hạn/mục tiêu)
 */
const TZ_OFFSET = 7 * 3600e3;
const te = new TextEncoder();

const b64uEnc = buf => { let s = ''; new Uint8Array(buf).forEach(c => s += String.fromCharCode(c)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const b64uDec = str => { const b = atob((str + '='.repeat((4 - str.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, c => c.charCodeAt(0)); };
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; a.forEach(x => { o.set(x, p); p += x.length; }); return o; };

/* ---------- VAPID (JWT ES256) ---------- */
async function vapidHeader(endpoint, env) {
  const pub = b64uDec(env.VAPID_PUBLIC);
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: env.VAPID_PRIVATE, x: b64uEnc(pub.slice(1, 33)), y: b64uEnc(pub.slice(33, 65)), ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64uEnc(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64uEnc(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || 'mailto:sothuchi@example.com' })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(head + '.' + claims));
  return `vapid t=${head}.${claims}.${b64uEnc(sig)}, k=${env.VAPID_PUBLIC}`;
}

/* ---------- mã hóa nội dung theo RFC 8291 (aes128gcm) ---------- */
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
async function encryptPayload(sub, payload) {
  const ua = b64uDec(sub.keys.p256dh), auth = b64uDec(sub.keys.auth), salt = crypto.getRandomValues(new Uint8Array(16));
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, secret, cat(te.encode('WebPush: info\0'), ua, asPub), 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const data = cat(te.encode(payload), new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, data));
  const rs = new Uint8Array([0, 0, 0x10, 0]);
  return cat(salt, rs, new Uint8Array([65]), asPub, ct);
}

async function sendPush(sub, msg, env) {
  const body = await encryptPayload(sub, JSON.stringify(msg));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal', Authorization: await vapidHeader(sub.endpoint, env) },
    body
  });
  return res.status;
}

/* ---------- đọc dữ liệu từ Apps Script ---------- */
async function appsCall(env, payload) {
  const r = await fetch(env.APPS_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ key: env.API_KEY, ...payload }), redirect: 'follow' });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'Apps Script lỗi');
  return j;
}

/* ---------- soạn nội dung thông báo ---------- */
const vnToday = (now = Date.now()) => new Date(now + TZ_OFFSET).toISOString().slice(0, 10);
const addD = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fm = n => Math.round(Math.abs(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' ₫';
const sumDay = (txs, f, t, type) => txs.filter(x => x.date >= f && x.date <= t && x.type === type).reduce((s, x) => s + (+x.amount || 0), 0);

function buildMessages(job, data, now = Date.now()) {
  const prefs = { remind: true, cheer: true, goal: true, due: true, wish: true, ...(data.prefs || {}) }, txs = data.transactions || [], today = vnToday(now), out = [];
  if (job === 'evening') {
    const has = txs.some(x => x.date === today && x.type !== 'transfer');
    if (!has) { if (prefs.remind) out.push({ title: 'Sổ Thu Chi', body: 'Hôm nay bạn chưa ghi khoản chi nào. Có quên gì không?', tag: 'remind' }); }
    else if (prefs.cheer) {
      const exp = sumDay(txs, today, today, 'expense'), avg = sumDay(txs, addD(today, -30), addD(today, -1), 'expense') / 30;
      if (exp === 0) out.push({ title: 'Sổ Thu Chi', body: 'Hôm nay bạn chưa chi đồng nào. Tuyệt vời, cứ thế nhé!', tag: 'cheer' });
      else if (avg > 0 && exp < avg) out.push({ title: 'Sổ Thu Chi', body: `Hôm nay bạn chi ít hơn mức trung bình ${fm(avg - exp)}. Cố lên bạn!`, tag: 'cheer' });
      else if (avg > 0) out.push({ title: 'Sổ Thu Chi', body: `Hôm nay bạn chi ${fm(exp)}, cao hơn mức trung bình ${fm(exp - avg)}. Ngày mai cố gắng nhé!`, tag: 'cheer' });
    }
  } else if (job === 'morning') {
    if (prefs.due) {
      const pend = (data.planned || []).filter(p => p.status !== 'done' && p.due), late = pend.filter(p => p.due < today), soon = pend.filter(p => p.due === today || p.due === addD(today, 1)).sort((a, b) => a.due.localeCompare(b.due));
      const line = p => `${p.due === today ? 'Hôm nay' : p.due === addD(today, 1) ? 'Ngày mai' : 'Quá hạn'}: ${p.note || 'Khoản ' + (p.type === 'income' ? 'thu' : 'chi')} ${p.type === 'income' ? '+' : '-'}${fm(p.amount)}`;
      const lines = [...late.slice(0, 2).map(line), ...soon.slice(0, 3).map(line)];
      if (lines.length) out.push({ title: `Sổ Thu Chi · ${late.length + soon.length} khoản dự kiến`, body: lines.join('\n'), tag: 'due' });
    }
    const dow = new Date(today + 'T00:00:00Z').getUTCDay(), g = (data.goals || [])[0];
    if (prefs.goal && g && +g.amount > 0 && dow === 1) {
      const m = today.slice(0, 7);
      const saved = txs.filter(x => x.date.slice(0, 7) === m).reduce((s, x) => s + (x.type === 'income' ? +x.amount : x.type === 'expense' ? -x.amount : 0), 0), pc = Math.round(saved / g.amount * 100);
      const body = pc >= 100 ? `Bạn đã đạt mục tiêu tiết kiệm tháng này (${fm(saved)}). Tuyệt vời!`
        : pc >= 80 ? `Mục tiêu tiết kiệm ${fm(g.amount)} tháng này: đã đạt ${fm(saved)} (${pc}%). Sắp hoàn thành rồi!`
        : `Mục tiêu tiết kiệm ${fm(g.amount)} tháng này: đã đạt ${saved > 0 ? fm(saved) : '0 ₫'} (${Math.max(0, pc)}%). Cố lên bạn!`;
      out.push({ title: 'Sổ Thu Chi', body, tag: 'goal' });
    }
    if (prefs.wish && dow === 1) {
      const old = (data.planned || []).filter(p => !p.due && p.status !== 'done' && p.status !== 'cancel' && p.type !== 'income' && p.createdAt && now - Date.parse(p.createdAt) > 30 * 86400e3);
      if (old.length) out.push({ title: 'Sổ Thu Chi', body: `Có ${old.length} khoản cần mua đã chờ hơn 30 ngày (tổng ${fm(old.reduce((t, p) => t + (+p.amount || 0), 0))}). Bạn còn cần mua không?`, tag: 'wish' });
    }
  }
  return out;
}

/* ---------- chạy một đợt ---------- */
async function runJob(job, env, dry) {
  const st = await appsCall(env, { action: 'pushState' });
  const msgs = buildMessages(job, st.data);
  if (dry) return { job, subs: st.subs.length, msgs };
  const gone = []; let sent = 0, failed = 0;
  for (const s of st.subs) for (const m of msgs) {
    try { const code = await sendPush(s.sub, { ...m, url: './' }, env); if (code === 404 || code === 410) { gone.push(s.id); break; } if (code >= 200 && code < 300) sent++; else failed++; }
    catch (e) { failed++; }
  }
  if (gone.length) { try { await appsCall(env, { action: 'pushGone', ids: gone }); } catch (e) {} }
  return { job, subs: st.subs.length, msgs: msgs.length, sent, failed, removed: gone.length };
}

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', ...CORS } });

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    try {
      if (url.pathname === '/vapid') return reply({ key: env.VAPID_PUBLIC });
      if (url.pathname === '/test' && req.method === 'POST') {
        const b = JSON.parse(await req.text());
        if (!b.key || b.key !== env.API_KEY) return reply({ ok: false, error: 'Sai mã truy cập' }, 401);
        const code = await sendPush(b.sub, { title: 'Sổ Thu Chi', body: 'Thông báo thử: mọi thứ đã sẵn sàng!', tag: 'test', url: './' }, env);
        return reply({ ok: code >= 200 && code < 300, status: code, error: code >= 200 && code < 300 ? undefined : 'Dịch vụ đẩy trả về mã ' + code });
      }
      if (url.pathname === '/run') {
        if (url.searchParams.get('key') !== env.API_KEY) return reply({ ok: false, error: 'Sai mã truy cập' }, 401);
        const job = url.searchParams.get('job') === 'morning' ? 'morning' : 'evening';
        return reply({ ok: true, ...(await runJob(job, env, url.searchParams.get('send') !== '1')) });
      }
      return reply({ ok: true, name: 'so-thu-chi-push' });
    } catch (e) { return reply({ ok: false, error: String(e && e.message || e) }, 500); }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runJob(event.cron === '0 1 * * *' ? 'morning' : 'evening', env, false));
  }
};
