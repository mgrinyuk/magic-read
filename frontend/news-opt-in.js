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
  appleOwner=null;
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

let appleOwner, cancelRegistration, actionListener;
const storageKey="mr_ios_news";
function appleSubscription(plugin,endpoint){
  return {
    toJSON:()=>({endpoint}),
    async unsubscribe(){
      localStorage.removeItem(storageKey);
      await plugin.unregister();
    }
  };
}
async function registerApple(plugin){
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
    return "apns:"+(await pending).toLowerCase();
  }finally{
    cancelRegistration=null;
    clearTimeout(timer);
    await Promise.all(listeners.map(l=>l.remove()));
  }
}
export async function setupAppleNews(user,fetcher,notify,open){
  const plugin=window.Capacitor?.Plugins?.PushNotifications;
  if(!plugin || !user || appleOwner===user) return;
  appleOwner=user;
  request=fetcher;
  actionListener ||= plugin.addListener("pushNotificationActionPerformed",event=>{
    const action=event.notification?.data?.action;
    if(appleOwner && action) open(action);
  });
  const b=button();
  const saved=JSON.parse(localStorage.getItem(storageKey)||"null");
  if(saved && saved.user!==user){
    localStorage.removeItem(storageKey);
    await plugin.unregister().catch(()=>{});
    subscription=null;
  }
  if(saved?.user===user) subscription=appleSubscription(plugin,saved.endpoint);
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
        appleOwner=user;
        if(!refresh) throw Error("Permission denied");
        return;
      }
      if(appleOwner!==user) return;
      const endpoint=await registerApple(plugin);
      if(appleOwner!==user) return;
      if(subscription && saved?.endpoint!==endpoint) await sync(true);
      subscription=appleSubscription(plugin,endpoint);
      await sync();
      if(appleOwner===user) localStorage.setItem(storageKey,JSON.stringify({user,endpoint}));
    }catch{
      if(!refresh && appleOwner===user){
        if(!localStorage.getItem(storageKey)) {
          subscription=null;
          await plugin.unregister().catch(()=>{});
        }
        notify(lang()==="ru"?"Проверь разрешение на уведомления в настройках iOS и подключение к сети.":"Check iOS notification permissions and your connection.","error");
      }
    }finally{render();b.disabled=false;}
  }
  b.onclick=()=>toggle(false);
  if(subscription) await toggle(true);
}
