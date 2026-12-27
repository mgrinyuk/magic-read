import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const src=readFileSync(new URL("../../frontend/news-opt-in.js",import.meta.url),"utf8");
for(const platform of ["ios","android"]) for(const mode of ["later","enable","denied","subscribed","busy"]) test(platform+" news invitation "+mode,async t=>{
  const storage=new Map(),events={},buttons={},timers=[];
  let requests=0,shown=0,posts=0,busy=mode==="busy";
  if(mode==="subscribed")storage.set("mr_"+platform+"_news",JSON.stringify({user:"me",endpoint:"apns:"+"a".repeat(64)}));
  const b={querySelector:()=>({}),setAttribute(){},click(){return this.onclick()}};
  const plugin={
    addListener:async(name,fn)=>{events[name]=fn;return {remove(){}}},
    checkPermissions:async()=>({receive:mode==="denied"?"denied":mode==="subscribed"?"granted":"prompt"}),
    requestPermissions:async()=>{requests++;return {receive:"granted"}},
    register:async()=>events.registration({value:"Ab".repeat(32)})
  };
  const mocks={window:{Capacitor:{getPlatform:()=>platform,Plugins:{PushNotifications:plugin}}},
    document:{getElementById:()=>b,querySelector:s=>s.includes("screen-home")||busy,
      body:{appendChild(){shown++}},createElement:()=>({remove(){},querySelector:s=>buttons[s]??={focus(){}}})},
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    setTimeout:fn=>timers.push(fn)};
  for(const [key,value] of Object.entries(mocks)){
    const old=globalThis[key];globalThis[key]=value;t.after(()=>{globalThis[key]=old});
  }
  const {setupNativeNews}=await import("data:text/javascript;base64,"+Buffer.from(src).toString("base64")+"#"+platform+mode);
  await setupNativeNews("me",async()=>{posts++;return {ok:true}});
  timers.shift()?.();
  if(busy){assert.equal(shown,0);busy=false;timers.shift()()}
  assert.equal(requests,0);
  if(["subscribed","denied"].includes(mode))return assert.equal(shown,0);
  assert.equal(shown,1);
  assert.equal(storage.get("mr_"+platform+"_news_invite_v1"),"1");
  buttons[mode==="enable"?".modal-confirm":".modal-cancel"].onclick();
  await new Promise(r=>setImmediate(r));
  assert.equal(requests,mode==="enable"?1:0);
  assert.equal(posts,requests);
  if(requests) assert.equal(JSON.parse(storage.get("mr_"+platform+"_news")).endpoint,
    platform==="android"?"fcm:"+"Ab".repeat(32):"apns:"+"ab".repeat(32));
});
