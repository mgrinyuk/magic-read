const labels={
  en:["News notifications","On","Off","Check browser permissions and try again."],
  ru:["Уведомления о новостях","Вкл.","Выкл.","Проверь разрешения браузера и попробуй ещё раз."],
  zh:["新功能通知","开","关","请检查浏览器权限后重试。"],
  ja:["新着情報の通知","オン","オフ","ブラウザの許可を確認してください。"],
  de:["Neuigkeiten","An","Aus","Bitte prüfe die Browserberechtigungen."],
  tr:["Yenilik bildirimleri","Açık","Kapalı","Tarayıcı izinlerini kontrol et."],
  fr:["Notifications de nouveautés","Oui","Non","Vérifie les autorisations du navigateur."],
  es:["Avisos de novedades","Sí","No","Comprueba los permisos del navegador."]
};
const lang=()=>localStorage.getItem("magicread_ui_lang")||"en";
let subscription, request;
const button=()=>document.getElementById("newsToggle");
function render(){
  const t=labels[lang()]||labels.en;
  button().querySelector(".acct-ml").textContent=t[0];
  button().querySelector(".acct-mv").textContent=t[subscription?1:2];
  button().setAttribute("aria-pressed",String(!!subscription));
}
async function sync(remove=false){
  if(!subscription) return;
  const res=await request("/device",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({...subscription.toJSON(),lang:lang(),remove})});
  if(!res.ok) throw Error("Subscription unavailable");
}
export function newsLanguageChanged(){
  if(request){render();sync().catch(()=>{});}
}
export async function unsubscribeNews(){
  stopInvite();
  nativeOwner=null;
  cancelRegistration?.();
  if(!subscription) return;
  const old=subscription;
  await sync(true).catch(()=>{});
  await old.unsubscribe().catch(()=>{});
  subscription=null;
  render();
}
export async function setupNews(fetcher,notify){
  if(!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) return;
  const reg=await navigator.serviceWorker.getRegistration("/");
  if(reg?.active?.scriptURL.endsWith("/news-sw.js")) subscription=await reg.pushManager.getSubscription();
  request=fetcher;
  const b=button();
  b.hidden=false;
  render();
  b.onclick=async()=>{
    b.disabled=true;
    try{
      if(subscription) return await unsubscribeNews();
      if(await Notification.requestPermission()!=="granted") throw Error("Denied");
      const response=await request("/key");
      if(!response.ok) throw Error("No key");
      const {publicKey}=await response.json();
      await navigator.serviceWorker.register("/news-sw.js");
      const ready=await navigator.serviceWorker.ready;
      subscription=await ready.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:publicKey});
      await sync();
    }catch{
      if(subscription) await unsubscribeNews();
      notify((labels[lang()]||labels.en)[3],"error");
    }finally{render(); b.disabled=false;}
  };
}

let nativeOwner, cancelRegistration, actionListener;
const android=window.Capacitor?.getPlatform?.()==="android";
const storageKey=android?"mr_android_news":"mr_ios_news";
function nativeSubscription(plugin,endpoint){
  return {
    toJSON:()=>({endpoint}),
    async unsubscribe(){
      localStorage.removeItem(storageKey);
      await plugin.unregister();
    }
  };
}
async function registerNative(plugin){
  const listeners=[];
  let timer;
  try {
    let resolve,reject;
    const pending=new Promise((ok,fail)=>{resolve=ok;reject=fail;});
    listeners.push(await plugin.addListener("registration",({value})=>resolve(value)));
    listeners.push(await plugin.addListener("registrationError",()=>reject(Error("Registration failed"))));
    cancelRegistration=()=>reject(Error("Cancelled"));
    timer=setTimeout(cancelRegistration,15000);
    plugin.register().catch(reject);
    const token=await pending;
    return android?"fcm:"+token:"apns:"+token.toLowerCase();
  }finally{
    cancelRegistration=null;
    clearTimeout(timer);
    await Promise.all(listeners.map(l=>l.remove()));
  }
}
export async function setupNativeNews(user,fetcher,notify,open){
  const plugin=window.Capacitor?.Plugins?.PushNotifications;
  if(!plugin || !user || nativeOwner===user) return;
  stopInvite();
  nativeOwner=user;
  request=fetcher;
  actionListener ||= plugin.addListener("pushNotificationActionPerformed",event=>{
    const action=event.notification?.data?.action;
    if(nativeOwner && action) open(action);
  });
  const b=button();
  const saved=JSON.parse(localStorage.getItem(storageKey)||"null");
  if(saved && saved.user!==user){
    localStorage.removeItem(storageKey);
    await plugin.unregister().catch(()=>{});
    subscription=null;
  }
  if(saved?.user===user) subscription=nativeSubscription(plugin,saved.endpoint);
  b.hidden=false;
  render();
  async function toggle(refresh){
    b.disabled=true;
    try{
      if(!refresh && subscription){
        await sync(true);
        await subscription.unsubscribe();
        subscription=null;
        return;
      }
      const permission=refresh?await plugin.checkPermissions():await plugin.requestPermissions();
      if(permission.receive!=="granted"){
        if(refresh) await unsubscribeNews();
        nativeOwner=user;
        if(!refresh) throw Error("Permission denied");
        return;
      }
      if(nativeOwner!==user) return;
      const endpoint=await registerNative(plugin);
      if(nativeOwner!==user) return;
      if(subscription && saved?.endpoint!==endpoint) await sync(true);
      subscription=nativeSubscription(plugin,endpoint);
      await sync();
      if(nativeOwner===user) localStorage.setItem(storageKey,JSON.stringify({user,endpoint}));
    }catch{
      if(!refresh && nativeOwner===user){
        if(!localStorage.getItem(storageKey)) {
          subscription=null;
          await plugin.unregister().catch(()=>{});
        }
        notify(lang()==="ru"?"Проверь разрешение на уведомления в настройках устройства и подключение к сети.":"Check device notification permissions and your connection.","error");
      }
    }finally{render();b.disabled=false;}
  }
  b.onclick=()=>{
    stopInvite();
    localStorage.setItem(inviteKey,"1");
    return toggle(false);
  };
  if(subscription){
    localStorage.setItem(inviteKey,"1");
    await toggle(true);
  } else if(!localStorage.getItem(inviteKey)){
    const permission=await plugin.checkPermissions();
    if(nativeOwner===user && permission.receive!=="denied" && !localStorage.getItem(inviteKey))
      scheduleInvite(user,b);
  }
}

const inviteKey=storageKey+"_invite_v1";
const inviteCopy={
  en:["Stay in the loop!","Get notified about new features, learning tools and special offers. Turn these notifications off anytime in your profile.","Enable notifications","Maybe later"],
  ru:["Будь в курсе!","Узнавай о новых функциях, инструментах для учёбы и специальных предложениях. Уведомления можно отключить в профиле в любой момент.","Включить уведомления","Позже"],
  zh:["别错过新消息！","接收新功能、学习工具和优惠活动的通知。你可以随时在个人资料中关闭通知。","开启通知","以后再说"],
  ja:["最新情報を受け取ろう！","新機能や学習ツール、特別オファーをお知らせします。通知はプロフィールでいつでもオフにできます。","通知をオンにする","あとで"],
  de:["Bleib auf dem Laufenden!","Erhalte Nachrichten zu neuen Funktionen, Lernhilfen und Sonderangeboten. Du kannst sie jederzeit im Profil ausschalten.","Benachrichtigungen aktivieren","Später"],
  es:["¡Ponte al día!","Recibe avisos de nuevas funciones, herramientas de aprendizaje y ofertas especiales. Puedes desactivarlos en tu perfil cuando quieras.","Activar notificaciones","Más tarde"],
  fr:["Gardez le fil !","Découvrez les nouveautés, les outils pédagogiques et les offres spéciales. Vous pouvez désactiver les notifications dans votre profil à tout moment.","Activer les notifications","Plus tard"],
  tr:["Haberdar ol!","Yeni özellikler, öğrenme araçları ve özel teklifler hakkında bildirim al. Bildirimleri istediğin zaman profilinden kapatabilirsin.","Bildirimleri aç","Daha sonra"]
};
let inviteTimer, invite;
function stopInvite(){
  clearTimeout(inviteTimer);
  invite?.remove();
  invite=null;
}
function scheduleInvite(user,b){
  let attempts=120;
  function show(){
    if(nativeOwner!==user || subscription || localStorage.getItem(inviteKey)) return;
    if(document.hidden || !document.querySelector("body.is-logged-in #screen-home.active") ||
       document.querySelector(".modal-overlay,dialog[open],[aria-modal=true]:not([hidden])")){
      if(--attempts) inviteTimer=setTimeout(show,1000);
      return;
    }
    const [title,body,enable,later]=inviteCopy[lang()]||inviteCopy.en;
    invite=document.createElement("div");
    invite.className="modal-overlay";
    invite.innerHTML=`<div class="modal-box report-box" role="dialog" aria-modal="true" aria-labelledby="newsInviteTitle" aria-describedby="newsInviteBody">
      <h3 class="report-title" id="newsInviteTitle">🔔 ${title}</h3>
      <p class="report-sub" id="newsInviteBody">${body}</p>
      <div class="modal-actions" style="flex-direction:column;align-items:stretch">
        <button type="button" class="primary-btn modal-confirm" style="white-space:normal">${enable}</button>
        <button type="button" class="ghost-btn modal-cancel">${later}</button>
      </div></div>`;
    invite.querySelector(".modal-cancel").onclick=stopInvite;
    invite.querySelector(".modal-confirm").onclick=()=>{
      stopInvite();
      if(nativeOwner===user && !subscription) b.click();
    };
    invite.onkeydown=e=>{if(e.key==="Escape") stopInvite();};
    document.body.appendChild(invite);
    localStorage.setItem(inviteKey,"1");
    invite.querySelector(".modal-confirm").focus();
  }
  inviteTimer=setTimeout(show,1800);
}
