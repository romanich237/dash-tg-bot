const $=id=>document.getElementById(id);
let selected=null;
async function api(path,body){
  const res=await fetch('/api/'+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Panel-Request':'1'},body:JSON.stringify(body)});
  if(!res.ok) throw new Error('Ошибка '+res.status);
  return res.json();
}
function run(fn){return async e=>{try{await fn(e);}catch(err){$('status').textContent=err.message;}};}
function button(text,fn){const b=document.createElement('button');b.textContent=text;b.onclick=run(fn);return b;}
async function load(){
  const checked=new Set([...document.querySelectorAll('#bots input:checked')].map(x=>x.value));
  $('bots').replaceChildren();
  for(const b of await api('bots')){
    const row=document.createElement('div'), label=document.createElement('label'), check=document.createElement('input');
    check.type='checkbox';check.value=b.id;check.checked=checked.has(String(b.id));label.append(check,' @'+b.name);row.append(label,document.createElement('br'));
    if(b.process) for(const [action,name] of [['start','Запуск'],['stop','Стоп'],['restart','Рестарт']]) row.append(button(name,async()=>{await api('process',{id:b.id,action});$('status').textContent='Готово';}));
    $('bots').append(row);
  }
  $('chats').replaceChildren();
  for(const c of await api('chats')) $('chats').append(button(c.name+' · @'+c.bot_name,async()=>{selected=c;$('title').textContent=c.name+' · @'+c.bot_name;await messages();}));
}
async function messages(){
  if(!selected)return;
  const rows=await api('messages/'+selected.bot+'/'+encodeURIComponent(selected.chat));
  $('messages').replaceChildren();
  for(const m of rows){const d=document.createElement('div');d.className='message '+m.direction;d.textContent=m.body+'\n'+m.created+' UTC';$('messages').append(d);}
  $('messages').scrollTop=$('messages').scrollHeight;
}
$('add').onsubmit=run(async e=>{e.preventDefault();await api('bots',Object.fromEntries(new FormData(e.target)));e.target.reset();await load();});
$('reply').onsubmit=run(async e=>{e.preventDefault();if(!selected)return;await api('reply',{id:selected.bot,chat:selected.chat,body:$('replyText').value});$('replyText').value='';await messages();});
$('broadcast').onclick=run(async()=>{const ids=[...document.querySelectorAll('#bots input:checked')].map(x=>Number(x.value));if(!ids.length||!confirm('Начать рассылку подписчикам выбранных ботов?'))return;$('broadcast').disabled=true;try{const r=await api('broadcast',{ids,body:$('broadcastText').value});$('status').textContent='Отправлено: '+r.sent+', ошибок: '+r.failed;}finally{$('broadcast').disabled=false;}});
await run(load)();
setInterval(run(async()=>{await load();await messages();}),10000);
