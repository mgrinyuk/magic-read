export function setupProDecks({writing, api, request, esc, texts, url, copy, paid, deck, ordinary,
  session, clear, login, stop, play, speak, definition, upgrade}) {
  const language = () => localStorage.getItem("magicread_ui_lang") || "en";
  const l = (ru,en,zh) => language()==="ru" ? ru : language()==="zh" ? zh : en;
  const mine = () => l("Мои Pro-ссылки","Shared by me","我分享的链接");
  const until = link => link.expires_at ? new Date(link.expires_at).toLocaleString(language()) :
    l("Пока действует Pro","While Pro is active","Pro 有效期内");
  const failure = () => l("Не удалось выполнить действие. Попробуй ещё раз.","Could not complete this. Try again.","操作失败，请重试。");
  async function call(path,method="GET",body) {
    const response = await request(api+path,{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    if (!response.ok) throw Object.assign(new Error("Pro deck"),{status:response.status});
    return response.status===204 ? null : response.json();
  }
  function dialog(title) {
    document.querySelector("dialog.pro-deck")?.close();
    const d = document.createElement("dialog");
    d.className="pro-deck";
    d.setAttribute("aria-labelledby","pd-title");
    d.innerHTML='<header><h2 id="pd-title"></h2><button class="ghost-btn" type="button">×</button></header><section></section><p role="status"></p>';
    d.querySelector("h2").textContent=title;
    d.querySelector("button").ariaLabel=texts().dialogClose;
    d.querySelector("button").onclick=()=>d.close();
    d.onclose=()=>{stop();d.remove();};
    document.body.append(d);
    d.showModal();
    const view=d.querySelector("section");
    const notice=msg=>d.querySelector("[role=status]").textContent=msg;
    function bind(selector,fn) {
      const btn=view.querySelector(selector);
      if (!btn) return;
      btn.onclick=async () => {
        btn.disabled=true;
        notice("");
        try {await fn(btn);}
        catch(e){notice(e.status===409?l("Все 5 мест заняты.","All 5 places are taken.","5 个名额已满。"):failure());}
        finally {btn.disabled=false;}
      };
    }
    return {d,view,notice,bind};
  }
  function showLink(link,title) {
    const {view,bind,notice}=dialog(title);
    const address=url(link.token);
    view.innerHTML=`<p>Pro · ${esc(until(link))}</p>
      <input class="auth-input" readonly value="${esc(address)}">
      <button class="primary-btn" id="pd-copy">${esc(texts().copyLink)}</button>
      ${navigator.share || window.Capacitor?.Plugins?.Share ? '<button class="ghost-btn" id="pd-share">'+esc(texts().shareLinkBtn)+'</button>':''}
      <button class="auth-link-btn" id="pd-list">${mine()}</button>`;
    view.querySelector("input").onfocus=e=>e.target.select();
    bind("#pd-copy",async()=>notice(await copy(address)?texts().linkCopied:failure()));
    bind("#pd-share",async()=>{
      const native=window.Capacitor?.Plugins?.Share;
      if(native) await native.share({title,url:address});
      else await navigator.share({title,url:address});
    });
    bind("#pd-list",manage);
  }
  async function manage() {
    const {view,bind,notice,d}=dialog(mine());
    view.textContent="…";
    try {
      const rows=await call("");
      view.textContent=rows.length?"":l("Ссылок пока нет","No links yet","暂无链接");
      rows.forEach((row,i)=>{
        const block=document.createElement("article");
        block.innerHTML=`<strong>${esc(row.name || "")}</strong>
          <p>${row.active?"":l("Неактивна","Inactive","未启用")+" · "}${esc(until(row))}</p>
          <p>${l("Участники","Guests","参与者")} (${row.guests.length}) · ${esc(row.guests.join(", ")||"—")}</p>
          ${row.active?'<button class="ghost-btn" id="open'+i+'">'+esc(texts().shareLinkBtn)+'</button>':''}
          <button class="auth-link-btn" id="end${i}">${esc(texts().stopSharing)}</button>`;
        view.append(block);
        bind("#open"+i,()=>showLink(row,row.name));
        bind("#end"+i,async()=>{
          if (!window.confirm(l("Отключить эту ссылку для всех?","Revoke this link for everyone?","关闭此链接？"))) return;
          await call("/"+row.token,"DELETE");
          if(d.open) await manage();
        });
      });
    } catch {view.textContent="";notice(failure());}
  }
  const menu=document.getElementById("proDeckList");
  menu.textContent=mine();
  menu.onclick=manage;
  function choose() {
    const current=deck();
    if(!current?.cards.length) return ordinary();
    const {d,view,bind}=dialog(current.name);
    view.innerHTML=`<button id="pd-normal" class="ghost-btn">${l("Поделиться обычной ссылкой","Share normally","普通分享")}</button>
      <p>${esc(texts().shareDeckNote)}</p><hr>
      <strong>${l("Поделиться с доступом Pro","Share with Pro access","分享 Pro 权限")}</strong>
      <p>${l("До 5 гостей на все ссылки. Нужен бесплатный аккаунт. Тренировки доступны только в этой колоде, пока у тебя есть Pro.",
        "Up to 5 guests across all links. Guests need a free account. Practice is limited to this deck while your Pro is active.",
        "所有链接共限 5 位访客。访客需免费账户。仅在你的 Pro 有效期内练习此词组。")}</p>
      <select class="auth-input" aria-label="${l("Срок","Duration","有效期")}">
        <option value="1">24 ${l("часа","hours","小时")}</option>
        <option value="7" selected>7 ${l("дней","days","天")}</option>
        <option value="30">30 ${l("дней","days","天")}</option>
        <option value="0">${until({})}</option>
      </select>
      <button class="primary-btn" id="pd-pro">${l("Создать Pro-ссылку","Create Pro link","创建 Pro 链接")}</button>
      <button class="auth-link-btn" id="pd-list">${mine()}</button>`;
    bind("#pd-normal",()=>{d.close();return ordinary();});
    bind("#pd-list",manage);
    bind("#pd-pro",async()=>{
      if(!paid()){d.close();upgrade();return;}
      const link=await call("","POST",{deckId:current.id,days:Number(view.querySelector("select").value)});
      if(d.open) showLink(link,current.name);
    });
  }
  async function open(token) {
    const path="/"+encodeURIComponent(token);
    const {d,view,notice,bind}=dialog("Magic Read · Pro");
    view.textContent="…";
    d.addEventListener("cancel",clear);
    d.querySelector("header button").addEventListener("click",clear);
    try {
      const [link,user]=await Promise.all([call(path),session()]);
      if(!d.open)return;
      if(link.owner){clear();return manage();}
      const nick=localStorage.getItem("pd-name:"+user?.id)||"";
      view.innerHTML=`<strong>${esc(link.name)}</strong><p>${esc(until(link))}</p>
        <p>${l("В этой колоде доступны просмотр, тренировка, проверка и произношение. Для китайских иероглифов есть тренировка письма. Автор увидит твой псевдоним.",
        "Browse, Learn, Check and Speak in this deck. You can also practice writing Chinese characters. The owner will see your nickname.",
        "可浏览、学习、测验和练习口语，还可以练习写汉字。分享者将看到你的昵称。")}</p>
        ${user?'<input class="auth-input" maxlength="60" placeholder="'+l("Твой псевдоним","Nickname","昵称")+'" value="'+esc(nick)+'">':''}
        <button class="primary-btn">${user?l("Начать","Start","开始"):l("Войти бесплатно","Sign in for free","免费登录")}</button>`;
      bind("button",async()=>{
        if(!user){d.close();login();return;}
        const name=view.querySelector("input").value.trim();
        if(!name){view.querySelector("input").focus();return;}
        await call(path+"/join","POST",{name});
        localStorage.setItem("pd-name:"+user.id,name);
        const cards=await call(path+"/cards");
        if(!d.open)return;
        clear();
        practice({d,view,notice,bind},path,link,cards,user.id);
      });
    } catch(e) {
      if(e.status===404)clear();
      view.textContent=e.status===404?l("Ссылка больше не действует.","Link no longer active.","链接已失效。"):failure();
    }
  }
  function practice({d,view,notice,bind},path,link,cards,userId) {
    const t=texts();
    d.querySelector("h2").textContent=link.name;
    let index=0,mode="browse",version=0;
    // Keep a single handwriting canvas and restore its original location on exit.
    const panel=document.getElementById("fcWritePanel");
    const anchor=document.createComment("writing panel");
    const canWrite=writing.available(cards);
    function releasePanel() {
      if (!anchor.parentNode) return;
      anchor.replaceWith(panel);
      writing.render([], "browse", 0, null, null, d.querySelector("#pd-write"));
      panel.querySelectorAll("button").forEach(b=>{ b.onclick=null; });
      for (const id of ["hwWord","hwMeaning","hwPinyin","hwChars"]) panel.querySelector("#"+id).textContent="";
      writing.restore();
    }
    d.addEventListener("close",releasePanel);
    const finish=()=>{releasePanel();clearInterval(timer);stop();version++;view.textContent=l("Доступ завершён","Access ended","权限已结束");};
    const check=async()=>{
      try {
        if ((await session())?.id!==userId) return finish();
        await call(path+"/access");
      } catch {finish();}
    };
    const timer=setInterval(check,60000);
    const resume=()=>{if(!document.hidden)check();};
    document.addEventListener("visibilitychange",resume);
    d.addEventListener("close",()=>{
      clearInterval(timer);
      document.removeEventListener("visibilitychange",resume);
    });
    const normalize=s=>s.trim().normalize("NFC").toLowerCase();
    function draw() {
      if(link.expires_at && Date.parse(link.expires_at)<=Date.now())return finish();
      stop();
      notice("");
      releasePanel();
      const turn=++version;
      const card=cards[index];
      if(!card){view.textContent=t.noCardsInDeck;return;}
      const base=api+path+"/"+encodeURIComponent(card.id);
      const answer=definition(card.translation||"");
      const term=esc(card.word);
      const choices=mode==="learn" ? [...new Set(cards.map(c=>definition(c.translation||"")).filter(v=>v && v!==answer))] : [];
      const options=[answer];
      while(choices.length && options.length<4) options.push(choices.splice(Math.floor(Math.random()*choices.length),1)[0]);
      const pos=Math.floor(Math.random()*options.length);
      [options[0],options[pos]]=[options[pos],options[0]];
      const tabs={browse:t.fcBrowse||"Browse",learn:t.fcLearnTab,check:t.fcCheckTab,speak:t.fcSpeakTab};
      if(canWrite) tabs.write=writing.label();
      view.innerHTML=`<div class="pd-row">${Object.entries(tabs).map(([id,label])=>`<button id="pd-${id}" aria-pressed="${mode===id}" class="ghost-btn">${esc(label)}</button>`).join("")}</div>
        <article class="pd-card">
          ${mode!=="check"?`<strong>${term}</strong><small>${esc(card.pinyin||"")}</small>`:""}
          ${mode==="browse" && /^https:\/\//i.test(card.image_url)?`<img referrerpolicy="no-referrer" src="${esc(card.image_url)}" alt="${esc(card.image_alt||"")}"><small>${esc(card.image_credit||"")}</small>`:""}
          ${mode!=="learn"?`<p>${esc(answer)}</p>`:""}
          <div class="pd-row">
          ${mode!=="check"?`<button id="pd-term" class="ghost-btn">🔊 ${esc(t.cardTerm||"Term")}</button>`:""}
          ${mode!=="learn" && answer?`<button id="pd-definition" class="ghost-btn">🔊 ${esc(t.cardDefinition||"Definition")}</button>`:""}</div>
        </article>
        ${mode==="learn"?options.map((v,i)=>`<button class="ghost-btn" id="option${i}">${esc(v||"—")}</button>`).join(""):""}
        ${mode==="check"?`<input class="auth-input" placeholder="${esc(t.cardTerm||"Term")}"><button class="primary-btn" id="grade">${l("Проверить","Check answer","检查答案")}</button>`:""}
        ${mode==="speak"?`<button class="primary-btn" id="record">🎙 ${esc(t.fcSpeakTab)}</button><div id="result"></div>`:""}
        <div class="pd-row"><button class="ghost-btn" id="prev">‹</button>${index+1} / ${cards.length}<button class="ghost-btn" id="next">${esc(t.next)} ›</button></div>`;
      for(const id of Object.keys(tabs))bind("#pd-"+id,()=>{mode=id;draw();});
      if(mode==="write") {
        panel.before(anchor);
        view.replaceChildren(view.firstElementChild,panel);
        writing.render(cards,mode,index,i=>{index=i;},(_,selected,side)=>
          play(selected,side,api+path+"/"+encodeURIComponent(selected.id)).catch(()=>notice(failure())),
          view.querySelector("#pd-write"));
        return;
      }
      for(const side of ["term","definition"])bind("#pd-"+side,()=>play(card,side,base));
      options.forEach((v,i)=>bind("#option"+i,()=>notice(v===answer?"✓ "+answer:"✗ "+answer)));
      bind("#grade",()=>notice((normalize(view.querySelector("input").value)===normalize(card.word)?"✓ ":"✗ ")+card.word));
      bind("#record",()=>speak(card,base,view.querySelector("#result")));
      for(const [id,delta] of [["prev",-1],["next",1]])bind("#"+id,()=>{
        index=(index+delta+cards.length)%cards.length;draw();
      });
      if(mode==="browse")play(card,"term",base,true).catch(()=>{if(turn===version)notice(failure());});
    }
    draw();
  }
  return {choose,open};
}
