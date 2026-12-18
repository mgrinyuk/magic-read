import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {registerProDecks,expiresAt,activeLink,matchesSide} from "../lib/proDecks.js";

test("Pro link deadlines and ownership",()=>{
  const link={owner_id:"a",flashcard_decks:{user_id:"a"},expires_at:null};
  assert.equal(activeLink(link,true),true);
  assert.equal(activeLink(link,false),false);
  assert.equal(activeLink({...link,owner_id:"b"},true),false);
  for(const days of [1,7,30]){
    const end=days*86400000;
    link.expires_at=expiresAt(days,0);
    assert.ok(activeLink(link,true,end-1));
    assert.ok(!activeLink(link,true,end));
  }
  assert.equal(expiresAt(0),null);
  assert.throws(()=>expiresAt(-1));
  assert.throws(()=>expiresAt("7"));
});
test("Audio must match the shared material",()=>{
  const card={word:"种 (zhǒng)",translation:"zhǒng — виды, сорта"};
  for(const text of ["种","виды, сорта",card.word]) assert.ok(matchesSide(card,text));
  for(const text of ["",null,"other deck", "种种"]) assert.ok(!matchesSide(card,text));
});

test("Owner and guest permissions stay separate through join, expiry and revoke",async t=>{
  const id="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const deck={id,user_id:"owner",name:"HSK"};
  const tables={flashcard_decks:[deck],pro_deck_links:[],pro_deck_members:[],
    flashcards:[{id:"1",word:"水",deck_id:id,user_id:"owner"},{id:"2",word:"other",deck_id:"private",user_id:"owner"}]};
  const db={
    from(table){
      let rows=tables[table];
      return {
        select(){return this;},order(){return this;},
        eq(key,value){rows=rows.filter(r=>r[key]===value);return this;},
        maybeSingle(){return {data:rows[0]};},
        range(a,b){return {data:rows.slice(a,b+1)};},
        insert(row){rows.push({...row,flashcard_decks:deck});return {};},
        delete(){return {eq:(key,v)=>{rows=rows.filter(r=>r[key]===v);return {eq:(k,u)=>{
          tables[table]=tables[table].filter(r=>!rows.includes(r)||r[k]!==u);return {};
        }};}};}
      };
    },
    rpc(name,args){
      assert.equal(name,"join_pro_deck");
      tables.pro_deck_members.push({token:args.p_token,guest:args.p_guest});
      return {data:true};
    }
  };
  const app=express();
  app.use(express.json());
  let paid=true;
  const auth=(req,res,next)=>{if(req.headers.user)req.user={id:req.headers.user};next();};
  const guard=(req,res,next)=>req.user?next():res.sendStatus(401);
  const routes=registerProDecks(app,db,auth,guard,async user=>({isPaidPro:paid && user!=="guest"}));
  app.post("/api/pro-decks/:token/:card/tts",auth,guard,routes.member,routes.sponsored,(req,res)=>res.json(req.body));
  const server=app.listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));
  t.after(()=>server.close());
  const call=(user,path="",method="GET",body)=>fetch("http://127.0.0.1:"+server.address().port+"/api/pro-decks"+path,
    {method,headers:{user,"Content-Type":"application/json"},body:JSON.stringify(body)});
  const payload={days:7,deckId:id};
  assert.equal((await call("guest","","POST",payload)).status,403);
  assert.equal((await call("other","","POST",payload)).status,404);
  const {token}=await (await call("owner","","POST",payload)).json();
  assert.match(token,/^pro_[\w-]{32}$/);
  const path="/"+token;
  assert.equal((await call("",path+"/cards")).status,401);
  assert.equal((await call("guest",path+"/cards")).status,403);
  assert.equal((await call("guest",path+"/join","POST",{name:"M"})).status,200);
  assert.equal((await (await call("guest",path+"/cards")).json()).length,1);
  assert.equal((await call("guest",path+"/2/tts","POST",{text:"other"})).status,404);
  assert.equal((await call("guest",path+"/1/tts","POST",{text:"other"})).status,400);
  const audio=await call("guest",path+"/1/tts","POST",{text:"水",sourceLang:"zh",words:["other"]});
  assert.deepEqual(await audio.json(),{text:"水",sourceLang:"zh"});
  paid=false;
  assert.equal((await call("guest",path+"/cards")).status,404);
  paid=true;
  await call("other",path,"DELETE");
  assert.equal((await call("guest",path+"/cards")).status,200);
  await call("owner",path,"DELETE");
  assert.equal((await call("guest",path+"/cards")).status,404);
});
