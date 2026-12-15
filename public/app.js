const $=id=>document.getElementById(id);
let selected=null, chats=[], bots=[], rows=[], generation=0, busy=false, sending=false;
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
  const filter=$('filter').value;
  $('bots').replaceChildren();$('filter').replaceChildren(new Option('Все боты',''));
  for(const b of bots){
    $('filter').append(new Option('@'+b.name,String(b.id)));
    const row=el('div',undefined,'bot'), label=el('label'), check=el('input');
    check.type='checkbox';check.value=b.id;check.checked=checked.has(String(b.id));label.append(check,' @'+b.name);row.append(label);
    if(b.process) for(const [action,name] of [['start','Пуск'],['stop','Стоп'],['restart','Рестарт']]) row.append(button(name,async()=>{await api('process',{id:b.id,action});status('Готово');}));
    $('bots').append(row);
  }
  $('filter').value=bots.some(b=>String(b.id)===filter)?filter:'';
}
function renderChats(){
  const q=$('search').value.toLowerCase().trim(), f=$('filter').value;
  const list=chats.filter(c=>(!f||String(c.bot)===f)&&(!$('unread').checked||c.unread)&&[c.name,c.chat,c.bot_name,c.last_body].some(v=>String(v||'').toLowerCase().includes(q)));
  $('count').textContent=String(list.length);$('chats').replaceChildren();
  for(const c of list){
    const b=button('',()=>openChat(c));b.className='dialog'+(selected&&key(c)===key(selected)?' active':'');
    const avatar=el('span',(c.name||'?').slice(0,1).toUpperCase(),'avatar'), content=el('span',undefined,'preview');
    content.append(el('strong',c.name),el('small','@'+c.bot_name),el('span',c.last_body||'Нет сообщений','snippet'));
    b.append(avatar,content);if(c.unread)b.append(el('span',String(c.unread),'unread'));$('chats').append(b);
  }
}
function renderMessages(scroll){
  const box=$('messages'), height=box.scrollHeight, top=box.scrollTop;
  const near=height-top-box.clientHeight<100;
  box.replaceChildren();
  for(const m of rows){
    const bubble=el('div',undefined,'message '+m.direction);
    bubble.append(el('div',m.body),el('time',new Date(m.created.replace(' ','T')+'Z').toLocaleString('ru-RU')));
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
  const before=mode==='older'&&rows.length?'?before='+rows[0].id:'';
  const page=await api('messages/'+c.bot+'/'+encodeURIComponent(c.chat)+before);
  if(g!==generation)return;
  const map=new Map(rows.map(m=>[m.id,m]));for(const m of page)map.set(m.id,m);
  rows=[...map.values()].sort((a,b)=>a.id-b.id);
  if(mode==='older'||mode==='bottom')$('older').hidden=page.length<50;
  renderMessages(mode);
  if(document.visibilityState==='visible'&&rows.length&&mode!=='older'){
    await api('read',{id:c.bot,chat:c.chat,last:rows.at(-1).id});
    if(g===generation){const item=chats.find(x=>key(x)===key(c));if(item&&item.last_id<=rows.at(-1).id)item.unread=0;renderChats();}
  }
}
async function openChat(c){
  if(selected)drafts.set(key(selected),$('replyText').value);
  selected=c;generation++;rows=[];$('title').textContent=c.name;$('subtitle').textContent='@'+c.bot_name+' · ID '+c.chat;
  $('replyText').value=drafts.get(key(c))||'';$('replyText').disabled=false;$('send').disabled=sending;
  document.body.classList.add('chat-open');renderChats();renderMessages('bottom');await messages('bottom');
}
async function refresh(){
  if(busy)return;busy=true;
  try{const [b,c]=await Promise.all([api('bots'),api('chats')]);if(JSON.stringify(b)!==JSON.stringify(bots)){bots=b;renderBots();}chats=c;renderChats();await messages();status('Подключено');}finally{busy=false;}
}
$('search').oninput=renderChats;$('filter').onchange=renderChats;$('unread').onchange=renderChats;
$('older').onclick=run(()=>messages('older'));
$('back').onclick=()=>{document.body.classList.remove('chat-open');generation++;if(selected)drafts.set(key(selected),$('replyText').value);selected=null;rows=[];$('replyText').disabled=true;$('send').disabled=true;$('title').textContent='Выберите диалог';$('subtitle').textContent='';renderMessages('bottom');renderChats();};
$('theme').onclick=()=>{const dark=document.documentElement.classList.toggle('dark');localStorage.setItem('theme',dark?'dark':'light');};
if(localStorage.getItem('theme')==='dark')document.documentElement.classList.add('dark');
$('add').onsubmit=run(async e=>{e.preventDefault();await api('bots',Object.fromEntries(new FormData(e.target)));e.target.reset();await refresh();});
$('reply').onsubmit=run(async e=>{e.preventDefault();if(!selected||sending)return;const c=selected,g=generation,body=$('replyText').value;if(!body.trim())return;sending=true;$('send').disabled=true;try{await api('reply',{id:c.bot,chat:c.chat,body});if(g===generation){if($('replyText').value===body)$('replyText').value='';await messages('bottom');}else if(drafts.get(key(c))===body)drafts.delete(key(c));}finally{sending=false;$('send').disabled=!selected;}});
$('replyText').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('reply').requestSubmit();}};
$('broadcast').onclick=run(async()=>{const ids=[...document.querySelectorAll('#bots input:checked')].map(x=>Number(x.value));if(!ids.length||!confirm('Начать рассылку подписчикам?'))return;$('broadcast').disabled=true;try{const r=await api('broadcast',{ids,body:$('broadcastText').value});status('Отправлено: '+r.sent+', ошибок: '+r.failed);}finally{$('broadcast').disabled=false;}});
await run(refresh)();setInterval(run(refresh),4000);
