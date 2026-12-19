import express from 'express';
import { protect, equal } from './security.js';
import { createUserRegistry, parseProfile, parseUserQuery } from './users.js';
import { createSheetsSync } from './google-sheets.js';
import { fileURLToPath } from 'node:url';
process.umask(0o077);
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createCipheriv, createDecipheriv, timingSafeEqual, createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
process.loadEnvFile();
const { TOKEN_KEY, INGEST_KEY } = process.env;
if (!process.env.PANEL_PASSWORD || !/^[a-f0-9]{64}$/i.test(TOKEN_KEY || '') || !INGEST_KEY) throw new Error('Настройте .env');
const key = Buffer.from(TOKEN_KEY, 'hex');
mkdirSync('data', { recursive: true, mode: 0o700 });
const db = new DatabaseSync('data/panel.sqlite');
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS bots(id INTEGER PRIMARY KEY, name TEXT, token TEXT, process TEXT);
CREATE TABLE IF NOT EXISTS chats(bot INTEGER, chat TEXT, name TEXT, consent INTEGER DEFAULT 0, PRIMARY KEY(bot,chat));
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, bot INTEGER, chat TEXT, direction TEXT, body TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS updates(bot INTEGER, update_id INTEGER, PRIMARY KEY(bot,update_id));`);
db.exec(`CREATE TABLE IF NOT EXISTS chat_reads(bot INTEGER, chat TEXT, last_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(bot,chat));
CREATE INDEX IF NOT EXISTS messages_chat_id ON messages(bot,chat,id);
CREATE INDEX IF NOT EXISTS messages_chat_direction ON messages(bot,chat,direction,id);`);
const registry = createUserRegistry(db);
const sheets = createSheetsSync({
  env:process.env,root:fileURLToPath(new URL('../',import.meta.url)),registry,
  marker:createHmac('sha256',key).update('one-dash-tg-sheets-v1').digest('hex')
});
const app = express();
app.disable('x-powered-by');
protect(app, process.env);
app.use(express.json({limit:'256kb', strict:true}));

function encrypt(value) {
  const iv=randomBytes(12), c=createCipheriv('aes-256-gcm',key,iv);
  return [iv,c.update(value,'utf8'),c.final(),c.getAuthTag()].map(x=>x.toString('hex')).join(':');
}
function decrypt(value) {
  const [iv,a,b,tag]=value.split(':').map(x=>Buffer.from(x,'hex'));
  const d=createDecipheriv('aes-256-gcm',key,iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(a),d.update(b),d.final()]).toString();
}
function bot(id) {
  const row=db.prepare('SELECT * FROM bots WHERE id=?').get(Number(id));
  if(!row) throw new Error('Бот не найден');
  return row;
}
async function telegram(token,method,body={}) {
  const res=await fetch('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(20000)});
  const data=await res.json();
  if(!data.ok) throw new Error('Telegram: '+(data.error_code || res.status));
  return data.result;
}
app.post('/ingest/:id',(req,res)=>{
  if(!equal(req.headers.authorization,'Bearer '+INGEST_KEY)) return res.sendStatus(401);
  const b=db.prepare('SELECT id FROM bots WHERE id=?').get(Number(req.params.id)), u=req.body || {}, m=u.message;
  if(!b) return res.sendStatus(404);
  if(!m || m.chat?.type!=='private' || !Number.isSafeInteger(u.update_id) || !Number.isSafeInteger(m.chat.id) || m.chat.id <= 0) return res.sendStatus(204);
  const chat=String(m.chat.id), body=String(m.text || m.caption || '[Вложение]');
  db.exec('BEGIN');
  try {
    const inserted=db.prepare('INSERT OR IGNORE INTO updates VALUES (?,?)').run(b.id,u.update_id);
    if(inserted.changes){
      const profile = m.from && !m.from.is_bot && m.from.id === m.chat.id
        ? parseProfile({user_id:m.from.id,first_name:m.from.first_name,last_name:m.from.last_name,username:m.from.username})
        : null;
      if(profile) registry.save(b.id,profile);
      db.prepare('INSERT INTO chats(bot,chat,name) VALUES (?,?,?) ON CONFLICT(bot,chat) DO UPDATE SET name=excluded.name').run(b.id,chat,String(m.from?.first_name || chat));
      if(body==='/subscribe' || body==='/unsubscribe') db.prepare('UPDATE chats SET consent=? WHERE bot=? AND chat=?').run(body==='/subscribe'?1:0,b.id,chat);
      db.prepare("INSERT INTO messages(bot,chat,direction,body) VALUES (?,?,'in',?)").run(b.id,chat,body);
    }
    db.exec('COMMIT');
  } catch(e){db.exec('ROLLBACK');throw e;}
  res.sendStatus(204);
});
// Внешний API принимает данные только от конкретного бота, определяемого по ключу.
const apiLimits = new Map();
app.post('/api/v1/users', (req,res) => {
  const id = registry.authenticate(req.headers.authorization);
  if(id === null) return res.sendStatus(401);
  const now = Date.now();
  let limit = apiLimits.get(id);
  if(!limit || limit.until <= now) {
    limit = {count:0,until:now+60000};
    apiLimits.set(id,limit);
  }
  if(++limit.count > 600) {
    res.set('Retry-After',String(Math.ceil((limit.until-now)/1000)));
    return res.sendStatus(429);
  }
  const profile = parseProfile(req.body);
  if(!profile) return res.status(400).json({error:'Некорректные данные пользователя'});
  db.exec('BEGIN');
  try {
    registry.save(id,profile);
    db.exec('COMMIT');
  } catch(error) {
    db.exec('ROLLBACK');
    throw error;
  }
  res.json({ok:true,user_id:profile.user_id});
});
app.use(app.locals.authenticate);
app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url)), {dotfiles:'deny'}));
app.get('/api/bots',(req,res)=>res.json(db.prepare('SELECT b.id,b.name,b.process,CASE WHEN k.bot_id IS NULL THEN 0 ELSE 1 END AS has_api_key FROM bots b LEFT JOIN bot_api_keys k ON k.bot_id=b.id').all()));
app.post('/api/bots',async(req,res)=>{
  const {token,process:proc}=req.body || {};
  if(typeof token!=='string'||token.length>128||!/^\d+:[\w-]+$/.test(token)||typeof proc!=='string'||! /^[\w.-]{0,80}$/.test(proc)||proc==='dash-tg-bot') return res.sendStatus(400);
  const info=await telegram(token,'getMe');
  db.prepare('INSERT INTO bots VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,token=excluded.token,process=excluded.process').run(info.id,info.username,encrypt(token),proc);
  res.json({id:info.id});
});
app.get('/api/google-sheets',(req,res)=>res.json(sheets.status()));
app.post('/api/google-sheets/check',async(req,res)=>res.json(await sheets.check()));
app.post('/api/google-sheets/sync',(req,res)=>{
  const started=sheets.trigger();
  res.status(started?202:409).json({ok:started,...sheets.status()});
});
app.get('/api/users',(req,res)=>{
  const query = parseUserQuery(req.query);
  if(!query) return res.sendStatus(400);
  res.json(registry.list(query));
});
app.post('/api/bot-key',(req,res)=>{
  const {id,action} = req.body || {};
  if(!Number.isSafeInteger(id) || !['rotate','revoke'].includes(action) ||
      !db.prepare('SELECT 1 FROM bots WHERE id=?').get(id)) return res.sendStatus(400);
  if(action==='revoke') {
    registry.revokeKey(id);
    return res.json({ok:true});
  }
  res.json({key:registry.rotateKey(id)});
});
app.get('/api/chats',(req,res)=>{
  const q=req.query.q??'', f=req.query.bot??'', unread=req.query.unread??'0';
  if(typeof q!=='string'||q.length>256||typeof f!=='string'||(f&&!/^\d+$/.test(f))||!['0','1'].includes(unread)) return res.sendStatus(400);
  const like='%'+q.trim().replace(/^@/,'').toLowerCase().replace(/[\\%_]/g,'\\$&')+'%';
  const rows=db.prepare(`SELECT c.*, u.username, u.first_name, u.last_name, b.name AS bot_name, m.body AS last_body, m.created AS last_created, m.id AS last_id,
    (SELECT COUNT(*) FROM messages x WHERE x.bot=c.bot AND x.chat=c.chat AND x.direction='in' AND x.id>COALESCE(r.last_id,0)) AS unread
    FROM chats c JOIN bots b ON b.id=c.bot
    LEFT JOIN users u ON u.user_id=c.chat
    LEFT JOIN messages m ON m.id=(SELECT MAX(id) FROM messages WHERE bot=c.bot AND chat=c.chat)
    LEFT JOIN chat_reads r ON r.bot=c.bot AND r.chat=c.chat
    WHERE (?='' OR c.bot=?) AND (?='0' OR EXISTS(
      SELECT 1 FROM messages x WHERE x.bot=c.bot AND x.chat=c.chat AND x.direction='in' AND x.id>COALESCE(r.last_id,0)
    )) AND (?='' OR casefold(c.name) LIKE ? ESCAPE '\\' OR c.chat LIKE ? ESCAPE '\\'
      OR casefold(b.name) LIKE ? ESCAPE '\\' OR casefold(COALESCE(u.username,'')) LIKE ? ESCAPE '\\'
      OR casefold((COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,''))) LIKE ? ESCAPE '\\'
      OR EXISTS(SELECT 1 FROM messages x WHERE x.bot=c.bot AND x.chat=c.chat AND casefold(x.body) LIKE ? ESCAPE '\\'))
    ORDER BY m.id DESC LIMIT 1000`).all(f,Number(f),unread,q,...Array(6).fill(like));
  res.json(rows);
});
app.get('/api/messages/:bot/:chat',(req,res)=>{
  const after = req.query.after;
  const before=Number(req.query.before || Number.MAX_SAFE_INTEGER);
  if(after!==undefined){
    if(req.query.before!==undefined||typeof after!=='string'||!/^\d+$/.test(after)||!Number.isSafeInteger(Number(after))) return res.sendStatus(400);
    return res.json(db.prepare('SELECT * FROM messages WHERE bot=? AND chat=? AND id>? ORDER BY id ASC LIMIT 50').all(Number(req.params.bot),req.params.chat,Number(after)));
  }
  if(!Number.isSafeInteger(before)||before<1) return res.sendStatus(400);
  const rows=db.prepare('SELECT * FROM messages WHERE bot=? AND chat=? AND id<? ORDER BY id DESC LIMIT 50').all(Number(req.params.bot),req.params.chat,before);
  res.json(rows.reverse());
});
app.post('/api/read',(req,res)=>{
  const {id,chat,last}=req.body || {};
  if(!Number.isSafeInteger(id)||!Number.isSafeInteger(last)||!db.prepare('SELECT 1 FROM messages WHERE bot=? AND chat=? AND id=?').get(id,String(chat),last)) return res.sendStatus(400);
  db.prepare('INSERT INTO chat_reads VALUES (?,?,?) ON CONFLICT(bot,chat) DO UPDATE SET last_id=MAX(last_id,excluded.last_id)').run(id,String(chat),last);
  res.json({ok:true});
});
async function send(b,chat,body){
  await telegram(decrypt(b.token),'sendMessage',{chat_id:chat,text:body});
  db.prepare("INSERT INTO messages(bot,chat,direction,body) VALUES (?,?,'out',?)").run(b.id,chat,body);
}
app.post('/api/reply',async(req,res)=>{
  const {id,chat,body}=req.body || {};
  if(typeof body!=='string'||!body.trim()||body.length>4096||!db.prepare('SELECT 1 FROM chats WHERE bot=? AND chat=?').get(Number(id),String(chat))) return res.sendStatus(400);
  await send(bot(id),String(chat),body);res.json({ok:true});
});
let broadcasting=false;
app.post('/api/broadcast',async(req,res)=>{
  const {ids,body}=req.body || {};
  if(!Array.isArray(ids)||!ids.length||ids.length>100||!ids.every(Number.isSafeInteger)||typeof body!=='string'||!body.trim()||body.length>4096) return res.sendStatus(400);
  if(broadcasting) return res.sendStatus(409);
  const bots=[...new Set(ids.map(Number))].map(bot);
  broadcasting=true;
  let sent=0,failed=0;
  try {
    for(const b of bots) for(const c of db.prepare('SELECT chat FROM chats WHERE bot=? AND consent=1').all(b.id)){
      try{await send(b,c.chat,body);sent++;}catch{failed++;}
      await new Promise(r=>setTimeout(r,1100));
    }
    res.json({sent,failed});
  }finally{broadcasting=false;}
});
app.post('/api/process',async(req,res)=>{
  const b=bot(req.body?.id), action=req.body?.action;
  if(!b.process||b.process==='dash-tg-bot'||!app.locals.allowedProcesses.has(b.process)||!['start','stop','restart'].includes(action)) return res.sendStatus(400);
  const {default:pm2}=await import('pm2');
  await new Promise((resolve,reject)=>pm2.connect(e=>e?reject(e):resolve()));
  try{
    const list=await new Promise((resolve,reject)=>pm2.list((e,v)=>e?reject(e):resolve(v)));
    if(!list.some(p=>p.name===b.process && p.pm2_env?.pm_exec_path !== fileURLToPath(import.meta.url))) return res.sendStatus(404);
    await new Promise((resolve,reject)=>pm2[action](b.process,e=>e?reject(e):resolve()));
    res.json({ok:true});
  }finally{pm2.disconnect();}
});
app.use((err,req,res,next)=>{console.error('Ошибка запроса',err.name);res.status(err.status === 413 ? 413 : err.status === 400 ? 400 : 500).json({error:'Не удалось выполнить операцию'});});
const port = Number(process.env.PANEL_PORT || 8198);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Некорректный PANEL_PORT');
app.listen(port,'127.0.0.1',()=>console.log('Dash TG Bot: '+port));
