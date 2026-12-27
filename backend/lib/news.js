import {androidDevice,androidSender} from "./fcm.js";
import {appleDevice,appleSender} from "./apns.js";
import webpush from "web-push";

const copy = {
  en:["More ways to learn for free","Read 2 texts and check your pronunciation 5 times a day. Save 3 texts and up to 50 cards across 2 decks. Watch 1 YouTube video a week. Add pictures to your cards and try writing Chinese characters with your finger in Cards → Write.","Explore cards"],
  ru:["Больше возможностей бесплатно","Каждый день читай 2 текста и проверяй произношение 5 раз. Сохрани 3 текста и до 50 карточек в двух колодах. Смотри одно видео YouTube в неделю. Добавляй картинки к карточкам и пиши иероглифы пальцем в разделе «Карточки» → «Письмо».","Открыть карточки"],
  zh:["更多免费学习功能","每天可读 2 篇文本、评测发音 5 次。可保存 3 篇文本，在 2 个卡组中共保存 50 张卡片。每周可观看 1 个 YouTube 视频。给卡片配图，还可以在「卡片」→「写字」里用手指练写汉字。","打开卡片"],
  de:["Mehr kostenlos üben","Lies täglich 2 Texte und prüfe deine Aussprache 5-mal. Speichere 3 Texte und bis zu 50 Karten in 2 Stapeln. Schau jede Woche ein YouTube-Video. Ergänze deine Karten mit Bildern und übe unter Karten → Schreiben chinesische Zeichen mit dem Finger.","Karten öffnen"],
  es:["Más opciones para aprender gratis","Lee 2 textos y revisa tu pronunciación 5 veces al día. Guarda 3 textos y hasta 50 tarjetas en 2 mazos. Mira un vídeo de YouTube por semana. Añade imágenes a tus tarjetas y escribe caracteres chinos con el dedo en Tarjetas → Escribir.","Abrir tarjetas"],
  fr:["Plus de possibilités gratuites","Lis 2 textes et vérifie ta prononciation 5 fois par jour. Enregistre 3 textes et jusqu’à 50 cartes dans 2 paquets. Regarde une vidéo YouTube par semaine. Ajoute des images et trace des caractères chinois avec le doigt dans Cartes → Écrire.","Ouvrir les cartes"],
  tr:["Ücretsiz öğrenmenin yeni yolları","Her gün 2 metin oku ve telaffuzunu 5 kez kontrol et. 3 metin ve 2 destede toplam 50 kart kaydet. Haftada 1 YouTube videosu izle. Kartlarına resim ekle ve Kartlar → Yaz bölümünde parmağınla Çince karakterleri yaz.","Kartları aç"],
  ja:["無料でできる練習が増えました","毎日テキスト2件の読解と5回の発音チェックができます。テキスト3件と、2デッキに合計50枚のカードを保存できます。YouTube動画は週1本。カードに画像を追加したり、「カード」→「書く」で指で漢字を書いたりしてみましょう。","カードを開く"]
};

export function localized(row, lang) {
  if (row.template !== "free-v3") return row;
  const [title,body,cta_label] = copy[lang] || copy.en;
  return {...row,title,body,cta_label,cta_action:"cards"};
}

export function eligible(row, plan, now=Date.now()) {
  switch (row.audience || "all") {
    case "all": return true;
    case "existing": return !!plan.accountCreatedAt && Date.parse(plan.accountCreatedAt)<Date.parse(row.created_at);
    case "free": return plan.effectivePlan==="free";
    case "pro": return plan.isPaidPro===true;
    case "expired": return plan.effectivePlan==="free" && !!plan.trialEndsAt && Date.parse(plan.trialEndsAt)<=now;
    default: return false;
  }
}

export function validDevice({endpoint,keys}={}) {
  try {
    const u=new URL(endpoint);
    const hosts=["fcm.googleapis.com","updates.push.services.mozilla.com","web.push.apple.com","notify.windows.com"];
    return u.protocol==="https:" && !u.username && !u.password && !u.port && endpoint.length<1800 &&
      hosts.some(h=>u.hostname===h || u.hostname.endsWith("."+h)) &&
      /^[\w-]{87}$/.test(keys?.p256dh) && /^[\w-]{22}$/.test(keys?.auth);
  } catch { return false; }
}

export function newsPush(app,db,auth,requireUser,getPlan) {
  async function keys() {
    const read=()=>db.from("news_keys").select("publicKey,privateKey").eq("id",1).maybeSingle();
    const initial=await read();
    if(initial.error) throw initial.error;
    if(initial.data) return initial.data;
    const result=await db.from("news_keys").insert({id:1,...webpush.generateVAPIDKeys()});
    if(result.error && result.error.code!=="23505") throw result.error;
    const final=await read();
    if(!final.data) throw Error("Push unavailable");
    return final.data;
  }
  app.get("/api/news/key",auth,requireUser,async(req,res)=>{
    try {res.json({publicKey:(await keys()).publicKey});}
    catch {res.sendStatus(503);}
  });
  app.post("/api/news/device",auth,requireUser,async(req,res)=>{
    const {endpoint,keys:deviceKeys,lang,remove}=req.body||{};
    const mobile=appleDevice(endpoint)||androidDevice(endpoint);
    if(!mobile && !validDevice({endpoint,keys:deviceKeys})) return res.sendStatus(400);
    const table=db.from("news_devices");
    const {error}=remove ? await table.delete().eq("endpoint",endpoint).eq("user_id",req.user.id)
      : await table.upsert({endpoint,keys:mobile?{}:deviceKeys,user_id:req.user.id,lang:/^[a-z]{2}$/.test(lang)?lang:"en"});
    res.sendStatus(error?503:204);
  });
  return async (row,{web=true,ios=false,android=false}={})=>{
    const firebase=android?androidSender():null;
    const apple=ios?appleSender():null;
    const vapidDetails=web && {subject:"mailto:support@magicread.app",...await keys()};
    const stats={accepted:0,failed:0};
    let cursor="";
    try { while(true){
      let q=db.from("news_devices").select("*").order("endpoint").limit(100);
      if(cursor) q=q.gt("endpoint",cursor);
      if(row.ui_lang) q=q.eq("lang",row.ui_lang);
      const {data,error}=await q;
      if(error) throw error;
      if(!data.length) break;
      cursor=data.at(-1).endpoint;
      for(let i=0;i<data.length;i+=10) await Promise.all(data.slice(i,i+10).map(async device=>{
        try {
          const native=appleDevice(device.endpoint);
          const fcm=androidDevice(device.endpoint);
          if(native ? !ios : fcm ? !android : !web || !validDevice(device)) return;
          if(!eligible(row,await getPlan(device.user_id))) return;
          const {title,body,cta_action}=localized(row,device.lang);
          const TTL=row.ends_at?Math.min(86400,Math.floor((Date.parse(row.ends_at)-Date.now())/1000)):86400;
          if(TTL<=0) return;
          if(native) await apple.send(device.endpoint,{title,body,cta_action},TTL);
          else if(fcm) await firebase.send(device.endpoint,{title,body,cta_action},TTL);
          else await webpush.sendNotification({endpoint:device.endpoint,keys:device.keys},JSON.stringify({id:row.id,title,body,action:cta_action}),{vapidDetails,TTL,timeout:8000});
          stats.accepted++;
        } catch(e){
          stats.failed++;
          if(e.statusCode===410 || (e.statusCode===404 && validDevice(device)))
            await db.from("news_devices").delete().eq("endpoint",device.endpoint).eq("user_id",device.user_id);
        }
      }));
      if(data.length<100) break;
    }
    } finally { apple?.close(); }
    return stats;
  };
}
