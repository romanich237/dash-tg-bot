const $=id=>document.getElementById(id);
let selected=null, chats=[], bots=[], rows=[], generation=0, busy=false, sending=false;
let userOffset=0, userGeneration=0, chatGeneration=0, chatTimer, userTimer;
const statusNames={unknown:'Неизвестно',subscribed:'Подписан',not_subscribed:'Не подписан',not_required:'Не требуется'};
const formatDate=value=>new Date(value.replace(' ','T')+'Z').toLocaleString('ru-RU').replace(',','');
const fullName=c=>[c.first_name,c.last_name].filter(Boolean).join(' ')||c.name||c.chat;
const key=c=>c.bot+':'+c.chat;
const drafts=new Map();
async function api(path,body){
  const res=await fetch('/api/'+path,body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json','X-Panel-Request':'1'},body:JSON.stringify(body)});
  if(!res.ok) throw new Error('Ошибка '+res.status);
  return res.json();
}
function status(text){$('status').textContent=text;}
function run(fn){return async e=>{try{await fn(e);}catch(err){status(err.message);}};}
function el(tag,text,cls){const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;}
function button(text,fn){const b=el('button',text);b.type='button';b.onclick=run(fn);return b;}
function renderBots(){
  const checked=new Set([...document.querySelectorAll('#bots input:checked')].map(x=>x.value));
  const filter=$('filter').value, userBot=$('userBot').value;
  $('userBot').replaceChildren(new Option('Все боты',''));
  $('bots').replaceChildren();$('filter').replaceChildren(new Option('Все боты',''));
  for(const b of bots){
    $('filter').append(new Option('@'+b.name,String(b.id)));
    $('userBot').append(new Option('@'+b.name,String(b.id)));
    const row=el('div',undefined,'bot'), label=el('label'), check=el('input');
    check.type='checkbox';check.value=b.id;check.checked=checked.has(String(b.id));label.append(check,' @'+b.name);row.append(label);
    if(b.process) for(const [action,name] of [['start','Пуск'],['stop','Стоп'],['restart','Рестарт']]) row.append(button(name,async()=>{await api('process',{id:b.id,action});status('Готово');}));
    row.append(button(b.has_api_key?'Заменить API-ключ':'Создать API-ключ',async()=>{
      if(b.has_api_key&&!confirm('Старый API-ключ перестанет работать. Продолжить?'))return;
      const r=await api('bot-key',{id:b.id,action:'rotate'});
      $('keyBot').textContent='@'+b.name;
      $('apiKey').value=r.key;
      $('keyDialog').showModal();
      bots=await api('bots');renderBots();
    }));
    if(b.has_api_key)row.append(button('Отозвать API-ключ',async()=>{
      if(!confirm('Отключить передачу пользователей от этого бота?'))return;
      await api('bot-key',{id:b.id,action:'revoke'});
      bots=await api('bots');renderBots();
    }));
    $('bots').append(row);
  }
  $('filter').value=bots.some(b=>String(b.id)===filter)?filter:'';
  $('userBot').value=bots.some(b=>String(b.id)===userBot)?userBot:'';
}
function renderChats(){
  const list=chats.filter(c=>!$('unread').checked||c.unread);
  $('count').textContent=String(list.length);$('chats').replaceChildren();
  for(const c of list){
    const b=button('',()=>openChat(c));b.className='dialog'+(selected&&key(c)===key(selected)?' active':'');
    const avatar=el('span',(fullName(c)||'?').slice(0,1).toUpperCase(),'avatar'), content=el('span',undefined,'preview');
    content.append(el('strong',fullName(c)),el('small','@'+c.bot_name+(c.username?' · @'+c.username:'')),el('span',c.last_body||'Нет сообщений','snippet'));
    b.append(avatar,content);if(c.unread)b.append(el('span',String(c.unread),'unread'));$('chats').append(b);
  }
}
function renderMessages(scroll){
  const box=$('messages'), height=box.scrollHeight, top=box.scrollTop;
  const near=height-top-box.clientHeight<100;
  box.replaceChildren();
  for(const m of rows){
    const bubble=el('div',undefined,'message '+m.direction);
    bubble.append(el('div',m.body),el('time',formatDate(m.created)));
    box.append(bubble);
  }
  if(!rows.length)box.append(el('p','Сообщений пока нет','empty'));
  if(scroll==='bottom'||(scroll==='auto'&&near))box.scrollTop=box.scrollHeight;
  else if(scroll==='older')box.scrollTop=top+box.scrollHeight-height;
  else box.scrollTop=top;
}
async function messages(mode='auto'){
  if(!selected)return;
  const c=selected,g=generation;
  const path='messages/'+c.bot+'/'+encodeURIComponent(c.chat);
  const hadRows=rows.length>0;
  const before=mode==='older'&&hadRows?'?before='+rows[0].id:'';
  let page=await api(path+(mode!=='older'&&hadRows?'?after='+rows.at(-1).id:before));
  if(g!==generation)return;
  const initialLength=page.length;
  const map=new Map(rows.map(m=>[m.id,m]));
  for(const m of page)map.set(m.id,m);
  // При всплеске сообщений дочитываем последовательные страницы, не пропуская середину истории.
  if(mode!=='older'&&hadRows){
    for(let i=0;page.length===50&&i<9;i++){
      page=await api(path+'?after='+page.at(-1).id);
      if(g!==generation)return;
      for(const m of page)map.set(m.id,m);
    }
  }
  for(const m of rows)map.set(m.id,m);
  rows=[...map.values()].sort((a,b)=>a.id-b.id);
  if(mode==='older'||!hadRows)$('older').hidden=initialLength<50;
  renderMessages(mode);
  if(!$('chatView').hidden&&document.visibilityState==='visible'&&rows.length&&mode!=='older'){
    await api('read',{id:c.bot,chat:c.chat,last:rows.at(-1).id});
    if(g===generation){const item=chats.find(x=>key(x)===key(c));if(item&&item.last_id<=rows.at(-1).id)item.unread=0;renderChats();}
  }
}
async function openChat(c){
  if(selected)drafts.set(key(selected),$('replyText').value);
  selected=c;generation++;rows=[];$('title').textContent=fullName(c);$('subtitle').textContent='@'+c.bot_name+' · ID '+c.chat+(c.username?' · @'+c.username:'');
  $('replyText').value=drafts.get(key(c))||'';$('replyText').disabled=false;$('send').disabled=sending;
  document.body.classList.add('chat-open');renderChats();renderMessages('bottom');await messages('bottom');
}
async function loadChats(){
  const g=++chatGeneration;
  const query=new URLSearchParams({q:$('search').value,bot:$('filter').value,unread:$('unread').checked?'1':'0'});
  const list=await api('chats?'+query);
  if(g!==chatGeneration)return;
  chats=list;renderChats();
}
async function refresh(){
  if(busy)return;busy=true;
  try{
    const b=await api('bots');
    const botsChanged=JSON.stringify(b)!==JSON.stringify(bots);
    if(botsChanged){bots=b;renderBots();}
    if(!$('chatView').hidden){await loadChats();await messages();}
    else if(!$('usersView').hidden&&botsChanged)await loadUsers();
    else if(!$('sheetsView').hidden)await loadSheets();
    status('Подключено');
  }finally{busy=false;}
}
function searchChats(){
  chatGeneration++;
  clearTimeout(chatTimer);
  chatTimer=setTimeout(run(loadChats),200);
}
$('search').oninput=searchChats;$('filter').onchange=searchChats;$('unread').onchange=searchChats;
async function loadUsers(){
  const g=++userGeneration;
  const params=new URLSearchParams({q:$('userSearch').value,bot:$('userBot').value,status:$('userStatus').value,offset:String(userOffset)});
  const result=await api('users?'+params);
  if(g!==userGeneration||$('usersView').hidden)return;
  if(userOffset>0&&userOffset>=result.total){userOffset=Math.max(0,Math.floor((result.total-1)/50)*50);return loadUsers();}
  $('userTotal').textContent='Уникальных пользователей: '+result.total;
  const columns=result.bots;
  const headerLabels=['Telegram ID','Имя','Фамилия','Username',...columns.map(bot=>'@'+bot.username),'Обновление'];
  $('userHeaders').replaceChildren(...headerLabels.map(label=>{
    const th=el('th',label);
    th.scope='col';
    return th;
  }));
  $('userRows').replaceChildren();
  for(const u of result.users){
    const row=el('tr');
    for(const field of [u.user_id,u.first_name,u.last_name||'—',u.username?'@'+u.username:'—'])row.append(el('td',field));
    const memberships=new Map(u.bots.map(b=>[b.bot_id,b]));
    for(const bot of columns){
      const membership=memberships.get(bot.id);
      const cell=el('td',undefined,'bot-presence '+(membership?'present':'absent'));
      cell.append(el('strong',membership?'Есть':'Нет'));
      if(membership){
        cell.append(el('span','Подписка: '+(statusNames[membership.subscription_status]||'Неизвестно'),'membership-status'));
        if(membership.subscription_checked_at)cell.append(el('small',formatDate(membership.subscription_checked_at),'membership-checked'));
      }
      row.append(cell);
    }
    row.append(el('td',formatDate(u.updated_at)));
    $('userRows').append(row);
  }
  if(!result.users.length){const row=el('tr'),cell=el('td','Пользователи не найдены','empty');cell.colSpan=headerLabels.length;row.append(cell);$('userRows').append(row);}
  $('userPage').textContent=result.total?(userOffset+1)+'–'+Math.min(userOffset+50,result.total)+' из '+result.total:'0';
  $('usersPrevious').disabled=userOffset===0;
  $('usersNext').disabled=userOffset+50>=result.total;
}
function searchUsers(){
  userOffset=0;userGeneration++;
  clearTimeout(userTimer);userTimer=setTimeout(run(loadUsers),200);
}
$('userSearch').oninput=searchUsers;$('userBot').onchange=searchUsers;$('userStatus').onchange=searchUsers;
$('reloadUsers').onclick=run(loadUsers);
$('usersPrevious').onclick=run(async()=>{userOffset=Math.max(0,userOffset-50);await loadUsers();});
$('usersNext').onclick=run(async()=>{userOffset+=50;await loadUsers();});
function showView(name){
  for(const [view,buttonId,id] of [['chats','showChats','chatView'],['users','showUsers','usersView'],['sheets','showSheets','sheetsView']]){
    $(id).hidden=view!==name;
    $(buttonId).setAttribute('aria-pressed',String(view===name));
  }
}
$('showUsers').onclick=run(async()=>{showView('users');await loadUsers();});
$('showChats').onclick=run(async()=>{showView('chats');await refresh();});
$('showSheets').onclick=run(async()=>{showView('sheets');await loadSheets();});
let sheetsAction=false;
async function loadSheets(){
  const s=await api('google-sheets');
  $('sheetsEnabled').textContent=s.running?'Выполняется':!s.configured?'Не настроена':s.enabled?'Включена':'Отключена';
  $('sheetsLast').textContent=s.lastSuccess?new Date(s.lastSuccess).toLocaleString('ru-RU').replace(',',''):'—';
  $('sheetsInterval').textContent=s.interval+' сек.';
  $('sheetsCount').textContent=s.exportedUsers??'—';
  $('sheetsCheck').disabled=sheetsAction||!s.configured||s.running||s.checking;
  $('sheetsSync').disabled=sheetsAction||!s.configured||!s.enabled||s.running||s.checking;
  $('sheetsError').hidden=!s.lastError;
  $('sheetsError').textContent=s.lastError||'';
}
async function sheetsCommand(command){
  if(sheetsAction)return;
  sheetsAction=true;$('sheetsCheck').disabled=true;$('sheetsSync').disabled=true;
  $('sheetsFeedback').textContent=command==='check'?'Проверяем доступ…':'Запускаем синхронизацию…';
  try{
    const result=await api('google-sheets/'+command,{});
    $('sheetsFeedback').textContent=command==='check'?(result.ok?'Чтение таблицы доступно. Право записи будет проверено при синхронизации.':result.error):'Синхронизация запущена. Результат появится в статусе.';
  }catch(error){$('sheetsFeedback').textContent=error.message;}
  finally{sheetsAction=false;await loadSheets();}
}
$('sheetsCheck').onclick=run(()=>sheetsCommand('check'));
$('sheetsSync').onclick=run(()=>sheetsCommand('sync'));
$('copySheetsEnv').onclick=run(async()=>{
  await navigator.clipboard.writeText($('sheetsEnv').textContent);
  status('Пример .env скопирован');
});
$('closeKey').onclick=()=>$('keyDialog').close();
$('keyDialog').onclose=()=>{$('apiKey').value='';};
$('copyKey').onclick=run(async()=>{await navigator.clipboard.writeText($('apiKey').value);status('Ключ скопирован');});
$('older').onclick=run(()=>messages('older'));
$('back').onclick=()=>{document.body.classList.remove('chat-open');generation++;if(selected)drafts.set(key(selected),$('replyText').value);selected=null;rows=[];$('replyText').disabled=true;$('send').disabled=true;$('title').textContent='Выберите диалог';$('subtitle').textContent='';renderMessages('bottom');renderChats();};
$('theme').onclick=()=>{const dark=document.documentElement.classList.toggle('dark');localStorage.setItem('theme',dark?'dark':'light');};
if(localStorage.getItem('theme')==='dark')document.documentElement.classList.add('dark');
$('add').onsubmit=run(async e=>{e.preventDefault();await api('bots',Object.fromEntries(new FormData(e.target)));e.target.reset();await refresh();});
$('reply').onsubmit=run(async e=>{e.preventDefault();if(!selected||sending)return;const c=selected,g=generation,body=$('replyText').value;if(!body.trim())return;sending=true;$('send').disabled=true;try{await api('reply',{id:c.bot,chat:c.chat,body});if(g===generation){if($('replyText').value===body)$('replyText').value='';await messages('bottom');}else if(drafts.get(key(c))===body)drafts.delete(key(c));}finally{sending=false;$('send').disabled=!selected;}});
$('replyText').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('reply').requestSubmit();}};
$('broadcast').onclick=run(async()=>{const ids=[...document.querySelectorAll('#bots input:checked')].map(x=>Number(x.value));if(!ids.length||!confirm('Начать рассылку подписчикам?'))return;$('broadcast').disabled=true;try{const r=await api('broadcast',{ids,body:$('broadcastText').value});status('Отправлено: '+r.sent+', ошибок: '+r.failed);}finally{$('broadcast').disabled=false;}});
await run(refresh)();setInterval(run(refresh),4000);
