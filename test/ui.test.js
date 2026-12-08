import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

async function setup(status={status:'connected',sendEnabled:true,csrfToken:'token',publicKey:'p'.repeat(64),channels:[{id:'alpha',name:'Alpha'}],contacts:[],messages:[]}) {
 const script=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
 class Element { constructor(){this.children=[];this.textContent='';this.value='';this.hidden=false;this.disabled=false;this.dataset={};this.listeners={};this.className='';this.replaceCount=0;}
  append(...x){this.children.push(...x)} replaceChildren(...x){this.children=x;this.replaceCount++} addEventListener(t,f){this.listeners[t]=f} dispatch(t){return this.listeners[t]?.({preventDefault(){}})} }
 const ids=['connection','packets','invalid','tabs','tab-contacts','tab-messages','tab-settings','contacts-panel','messages-panel','settings-panel','contact-list','room-list','node-list','channel-list','channel-form','channel-name','channel-secret','channel-add','channel-status','destination-select','destination-label','room-login','room-password','room-sign-in','room-status','empty','messages','composer','name','message','send','budget','send-status','public-key','advertise','advert-status','broker-form','broker-url','broker-username','broker-password','broker-save','broker-status'];
 const e=Object.fromEntries(ids.map(id=>[id,new Element()]));
 const requests=[];let poll;let reply={ok:true,json:async()=>({status:'published'})};
 const document={getElementById:id=>e[id],createElement:()=>new Element()};
 const fetch=async(url,options)=>{requests.push({url,options});if(url==='/api/status')return {ok:true,json:async()=>status};if(url.startsWith('/api/channels/derive?'))return {ok:true,json:async()=>({key:'9cd8fcf22a47333b591d96a2b848b73f'})};if(url==='/api/channels/keys')return {ok:true,json:async()=>({channels:status.channelKeys??[]})};return reply};
 const browserCrypto={subtle:{digest:(algorithm,data)=>webcrypto.subtle.digest(algorithm,Buffer.from(data))}};vm.runInNewContext(script,{document,fetch,TextEncoder,crypto:browserCrypto,localStorage:{getItem:()=> 'Alice',setItem(){}},setTimeout:f=>{poll=f}});await new Promise(r=>setImmediate(r));
 return {e,requests,poll,setStatus:s=>{status=s},setReply:r=>{reply=r}};
}

test('applies the canonical EastMesh logo and token palette',async()=>{
 const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');const css=await readFile(new URL('../public/style.css',import.meta.url),'utf8');
 assert.match(html,/href="\/brand\.css"/);assert.match(html,/<img[^>]+src="\/assets\/logo\.png"/);assert.match(css,/var\(--em-ink\)/);assert.match(css,/var\(--em-green-light\)/);
});

test('top tabs place contacts, channels and messages in separate panels',async()=>{
 const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');const css=await readFile(new URL('../public/style.css',import.meta.url),'utf8');
 for(const id of ['contacts','settings','messages']) assert.match(html,new RegExp(`data-tab="${id}"`));assert.doesNotMatch(html,/data-tab="channels"/);
 assert.match(html,/id="destination-select"/);assert.match(css,/\.tabs/);assert.match(css,/@media\s*\([^)]*max-width/i);
 const {e}=await setup(); assert.equal(e['messages-panel'].hidden,false); e['tab-contacts'].dispatch('click'); assert.equal(e['contacts-panel'].hidden,false); assert.equal(e['messages-panel'].hidden,true);
});

test('contacts keeps chat contacts, room servers, and other verified mesh adverts distinct',async()=>{
 const chat='a'.repeat(64),repeater='b'.repeat(64),room='c'.repeat(64);const {e}=await setup({status:'connected',sendEnabled:true,csrfToken:'token',publicKey:'p'.repeat(64),channels:[],contacts:[{publicKey:chat,name:'Alice',type:1},{publicKey:repeater,name:'Repeater',type:2},{publicKey:room,name:'Town Hall',type:3}],messages:[]});
 assert.equal(e['contact-list'].children.length,1);assert.match(e['contact-list'].children[0].textContent,/Alice/);assert.equal(e['room-list'].children.length,1);assert.match(e['room-list'].children[0].textContent,/Town Hall/);assert.equal(e['node-list'].children.length,1);assert.match(e['node-list'].children[0].textContent,/Repeater/);
});

test('message cards render one name-and-message line with a timestamp beneath',async()=>{
 const {e}=await setup({status:'connected',sendEnabled:true,csrfToken:'token',publicKey:'p'.repeat(64),channels:[{id:'alpha',name:'Alpha'}],contacts:[],messages:[{channelId:'alpha',text:'Alice: A short message',timestamp:1,delivery:'acknowledged'}]});
 const card=e.messages.children[0];assert.equal(card.children.length,2);assert.equal(card.children[0].className,'message-content');assert.equal(card.children[0].textContent,'Alice: A short message');assert.equal(card.children[1].className,'message-time');assert.ok(card.children[1].textContent.length>0);
});

test('message destination picker includes channels, DMs and room servers',async()=>{
 const chat='a'.repeat(64),room='b'.repeat(64);const {e}=await setup({status:'connected',sendEnabled:true,csrfToken:'token',publicKey:'p'.repeat(64),channels:[{id:'alpha',name:'Alpha'}],contacts:[{publicKey:chat,name:'Alice',type:1},{publicKey:room,name:'Town Hall',type:3}],messages:[{channelId:'alpha',text:'channel'},{kind:'dm',peer:chat,text:'direct'},{kind:'room',room:room,text:'room'}]});
 assert.equal(e['destination-select'].children.length,3);assert.equal(e.messages.children[0].children[0].textContent,'channel');
 e['destination-select'].value=`dm:${chat}`;e['destination-select'].dispatch('change');assert.equal(e.messages.children[0].children[0].textContent,'Alice: direct');
 e['destination-select'].value=`room:${room}`;e['destination-select'].dispatch('change');assert.match(e.empty.textContent,/Room messaging is not connected/i);assert.equal(e.send.disabled,true);
});

test('composer sends channels and DMs to their existing APIs without sending rooms',async()=>{
 const chat='a'.repeat(64),room='b'.repeat(64);const {e,requests}=await setup({status:'connected',sendEnabled:true,csrfToken:'token',publicKey:'p'.repeat(64),channels:[{id:'alpha',name:'Alpha'}],contacts:[{publicKey:chat,name:'Alice',type:1},{publicKey:room,name:'Town Hall',type:3}],messages:[]});
 e.message.value='hello';e.message.dispatch('input');await e.composer.dispatch('submit');assert.equal(requests.at(-1).url,'/api/send');assert.deepEqual(JSON.parse(requests.at(-1).options.body),{name:'Alice',text:'hello',channelId:'alpha'});
 e['destination-select'].value=`dm:${chat}`;e['destination-select'].dispatch('change');e.message.value='private';e.message.dispatch('input');await e.composer.dispatch('submit');assert.equal(requests.at(-1).url,'/api/dm');assert.deepEqual(JSON.parse(requests.at(-1).options.body),{publicKey:chat,text:'private'});
 e['destination-select'].value=`room:${room}`;e['destination-select'].dispatch('change');e['room-password'].value='pw';await e['room-login'].dispatch('submit');assert.equal(requests.at(-1).url,'/api/rooms/login');assert.deepEqual(JSON.parse(requests.at(-1).options.body),{publicKey:room,password:'pw'});assert.equal(e['room-password'].value,'');
 e.message.value='nope';e.message.dispatch('input');await e.composer.dispatch('submit');assert.notEqual(requests.at(-1).url,'/api/room');assert.match(e['send-status'].textContent,/not connected/i);
});

test('adding a hashtag channel derives the documented 16-byte key and selects it',async()=>{
 const {e,requests,setReply}=await setup({status:'connected',sendEnabled:true,csrfToken:'token',publicKey:'p'.repeat(64),channels:[{id:'alpha',name:'Alpha'}],channelKeys:[{id:'alpha',name:'Alpha',key:'ab'.repeat(32)}],contacts:[],messages:[]});assert.match(e['channel-list'].children[0].children[0].textContent,/(?:ab){4}/);setReply({ok:true,json:async()=>({channel:{id:'test',name:'#test'}})});e['channel-name'].value='#test';const generated='9cd8fcf22a47333b591d96a2b848b73f';await e['channel-form'].dispatch('submit');
 assert.deepEqual(JSON.parse(requests.at(-1).options.body),{name:'#test',secret:generated});assert.equal(e['channel-secret'].value,generated);assert.equal(e['destination-select'].value,'channel:test');
});

test('settings channel list deletes a configured channel through the protected API',async()=>{
 const id='11111111-1111-1111-1111-111111111111';const {e,requests,setReply}=await setup({status:'connected',sendEnabled:true,csrfToken:'token',publicKey:'p'.repeat(64),channels:[{id,name:'Alpha'}],channelKeys:[{id,name:'Alpha',key:'ab'.repeat(16)}],contacts:[],messages:[]});setReply({ok:true,json:async()=>({status:'deleted'})});const remove=e['channel-list'].children[0].children.find(child=>child.textContent==='Delete');assert.ok(remove);await remove.dispatch('click');assert.equal(requests.at(-1).url,`/api/channels/${id}`);assert.equal(requests.at(-1).options.method,'DELETE');assert.equal(e['channel-list'].children.length,0);
});

test('polling preserves the destination menu when its options are unchanged',async()=>{
 const {e,poll}=await setup();const before=e['destination-select'].replaceCount;await poll();assert.equal(e['destination-select'].replaceCount,before);
});