import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

test('HTTP: передача профиля, авторизация панели и поиск по истории', {timeout:20000}, async t => {
  const dir=mkdtempSync(join(tmpdir(),'dash-tg-test-'));
  const socket=createServer();
  socket.listen(0,'127.0.0.1');
  await once(socket,'listening');
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  writeFileSync(join(dir,'.env'),`PANEL_PORT=${port}\nPANEL_LOGIN=admin\nPANEL_PASSWORD=test-password\nTOKEN_KEY=${'a'.repeat(64)}\nINGEST_KEY=test-ingest\n`);
  mkdirSync(join(dir,'data'));
  const db=new DatabaseSync(join(dir,'data','panel.sqlite'));
  db.exec("CREATE TABLE bots(id INTEGER PRIMARY KEY,name TEXT,token TEXT,process TEXT); INSERT INTO bots VALUES(10,'test_bot','unused','');");
  db.close();
  const child=spawn(process.execPath,[fileURLToPath(new URL('../backend/server.js',import.meta.url))],{cwd:dir,stdio:['ignore','ignore','pipe']});
  let errors='';
  child.stderr.on('data',data=>{errors+=data;});
  t.after(async()=>{
    if(child.exitCode===null&&child.signalCode===null){const exit=once(child,'exit');child.kill();await exit;}
    rmSync(dir,{recursive:true,force:true});
  });
  const url='http://127.0.0.1:'+port;
  const admin='Basic '+Buffer.from('admin:test-password').toString('base64');
  const get=(path,authorization=admin)=>fetch(url+path,{headers:{authorization}});
  const post=(path,body,authorization=admin)=>fetch(url+path,{method:'POST',headers:{
    authorization,'Content-Type':'application/json','X-Panel-Request':'1'
  },body:JSON.stringify(body)});
  let started=false;
  for(let i=0;i<80;i++){
    try{if((await get('/api/bots')).ok){started=true;break;}}catch{}
    await delay(100);
  }
  assert.ok(started,errors);
  assert.equal((await get('/api/users','')).status,401);
  assert.equal((await get('/api/google-sheets','')).status,401);
  assert.equal((await (await get('/api/google-sheets')).json()).enabled,false);
  assert.equal((await post('/api/google-sheets/sync',{})).status,409);
  assert.equal((await (await post('/api/google-sheets/check',{})).json()).ok,false);
  const newKey=await post('/api/bot-key',{id:10,action:'rotate'});
  assert.equal(newKey.status,200);
  const {key}=await newKey.json();
  const bearer='Bearer '+key;
  const profile={user_id:'12345',first_name:'Тест',last_name:'Пользователь',username:'tester',subscription_status:'subscribed'};
  assert.equal((await post('/api/v1/users',profile,'Bearer wrong')).status,401);
  assert.equal((await post('/api/v1/users',profile,bearer)).status,200);
  assert.equal((await get('/api/users',bearer)).status,401);
  assert.equal((await post('/api/v1/users',{...profile,user_id:'0'},bearer)).status,400);
  const list=await (await get('/api/users?q=%D1%82%D0%B5%D1%81%D1%82')).json();
  assert.equal(list.total,1);
  assert.equal(list.users[0].bots[0].subscription_status,'subscribed');
  const from={id:12345,first_name:'Тест',last_name:'Пользователь',username:'tester',is_bot:false};
  async function ingest(update_id,text){
    return post('/ingest/10',{update_id,message:{chat:{type:'private',id:12345},from,text}},'Bearer test-ingest');
  }
  assert.equal((await ingest(100,'Старое сообщение')).status,204);
  assert.equal((await ingest(101,'Новое сообщение')).status,204);
  assert.equal((await ingest(101,'Новое сообщение')).status,204);
  const chats=await (await get('/api/chats?q=%D1%81%D1%82%D0%B0%D1%80%D0%BE%D0%B5')).json();
  assert.equal(chats.length,1);
  assert.equal(chats[0].unread,2);
  const messages=await (await get('/api/messages/10/12345?after=0')).json();
  assert.equal(messages.length,2);
  assert.equal(messages[0].body,'Старое сообщение');
  assert.equal((await post('/api/read',{id:10,chat:'12345',last:messages.at(-1).id})).status,200);
  assert.deepEqual(await (await get('/api/chats?unread=1')).json(),[]);
  assert.equal((await (await get('/api/users')).json()).users[0].bots[0].subscription_status,'subscribed');
  assert.equal((await post('/api/bot-key',{id:10,action:'revoke'})).status,200);
  assert.equal((await post('/api/v1/users',profile,bearer)).status,401);
});
