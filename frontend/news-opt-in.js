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
