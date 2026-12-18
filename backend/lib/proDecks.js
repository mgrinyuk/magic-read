import { randomBytes } from "node:crypto";
import rateLimit from "express-rate-limit";

const valid = token => typeof token === "string" && /^pro_[\w-]{32}$/.test(token);
export function expiresAt(days, now = Date.now()) {
  if (![1, 7, 30, 0].includes(days)) throw new Error("Invalid duration");
  return days ? new Date(now + days * 86400000).toISOString() : null;
}
export function activeLink(link, paid, now = Date.now()) {
  return !!(paid && link && link.flashcard_decks?.user_id === link.owner_id &&
    (link.expires_at === null || Date.parse(link.expires_at) > now));
}
async function query(request) {
  const {data, error} = await request;
  if (error) throw error;
  return data;
}

export function registerProDecks(app, db, auth, requireUser, getPlan) {
  const limit = (max, windowMs) => rateLimit({limit:max, windowMs, keyGenerator:req=>req.user.id,
    message:{error:"Practice limit reached. Try later."}});
  const manage = limit(60, 3600000);
  const speech = limit(100, 86400000);
  const audio = limit(600, 86400000);
  const route = handler => async (req,res,next) => {
    res.set("Cache-Control", "private, no-store");
    try { await handler(req,res,next); }
    catch (err) {
      console.error("[Pro decks]", err.code || err.message);
      res.status(503).json({error:"Sharing unavailable"});
    }
  };
  const links = () => db.from("pro_deck_links");
  const paid = async id => (await getPlan(id)).isPaidPro;
  const load = async token => {
    if (!valid(token)) return null;
    const link = await query(links().select("*,flashcard_decks(name,user_id)").eq("token",token).maybeSingle());
    return link && activeLink(link,await paid(link.owner_id)) ? link : null;
  };
  const api = "/api/pro-decks";
  app.post(api, auth, requireUser, manage, route(async (req,res) => {
    const {deckId,days} = req.body || {};
    const owner = req.user.id;
    if (!/^[a-f0-9-]{36}$/i.test(deckId) || ![0,1,7,30].includes(days)) return res.sendStatus(400);
    if (!await paid(owner)) return res.sendStatus(403);
    const deck = await query(db.from("flashcard_decks").select("id").eq("id",deckId).eq("user_id",owner).maybeSingle());
    if (!deck) return res.sendStatus(404);
    const token = "pro_" + randomBytes(24).toString("base64url");
    const expires_at = expiresAt(days);
    await query(links().insert({token,owner_id:owner,deck_id:deckId,expires_at}));
    res.json({token,expires_at});
  }));
  app.get(api, auth, requireUser, route(async (req,res) => {
    const rows = await query(links().select("*,flashcard_decks(name,user_id),pro_deck_members(nickname)")
      .eq("owner_id",req.user.id).order("created_at",{ascending:false}));
    const pro = await paid(req.user.id);
    res.json(rows.map(r=>({name:r.flashcard_decks?.name, token:r.token, expires_at:r.expires_at,
      active:activeLink(r,pro), guests:r.pro_deck_members.map(g=>g.nickname)})));
  }));
  app.delete(api+"/:token", auth, requireUser, route(async (req,res) => {
    if (!valid(req.params.token)) return res.sendStatus(400);
    await query(links().delete().eq("token",req.params.token).eq("owner_id",req.user.id));
    res.sendStatus(204);
  }));
  app.get(api+"/:token", auth, route(async (req,res) => {
    const link = await load(req.params.token);
    if (!link) return res.sendStatus(404);
    res.json({name:link.flashcard_decks.name, expires_at:link.expires_at, owner:req.user?.id===link.owner_id});
  }));
  app.post(api+"/:token/join", auth, requireUser, manage, route(async (req,res) => {
    const link = await load(req.params.token);
    if (!link) return res.sendStatus(404);
    const name = String(req.body?.name || "").trim();
    if (!name || name.length>60) return res.sendStatus(400);
    if (!await query(db.rpc("join_pro_deck",{p_token:link.token,p_guest:req.user.id,p_name:name}))) return res.sendStatus(409);
    res.json({ok:true});
  }));
  const member = route(async (req,res,next) => {
    const link = await load(req.params.token);
    if (!link) return res.sendStatus(404);
    const joined = await query(db.from("pro_deck_members").select("guest").eq("token",link.token)
      .eq("guest",req.user.id).maybeSingle());
    if (!joined) return res.sendStatus(403);
    req.proDeck = link;
    next();
  });
  app.get(api+"/:token/access", auth, requireUser, member, (_req,res)=>res.sendStatus(204));
  const cards = req => db.from("flashcards").select("id,word,pinyin,translation,image_url,image_alt,image_credit")
    .eq("deck_id",req.proDeck.deck_id).eq("user_id",req.proDeck.owner_id);
  app.get(api+"/:token/cards", auth, requireUser, member, route(async (req,res) => {
    const all = [];
    for (;;) {
      const batch = await query(cards(req).order("created_at").order("id").range(all.length,all.length+499));
      all.push(...batch);
      if (batch.length < 500) break;
    }
    res.json(all);
  }));
  // Only accept sponsored audio for text from a card in this specific deck.
  const sponsored = route(async (req,res,next) => {
    const id = req.params.card;
    if (!/^(?:[a-f0-9-]{36}|[0-9]+)$/i.test(id)) return res.sendStatus(400);
    const card = await query(cards(req).eq("id",id).maybeSingle());
    if (!card) return res.sendStatus(404);
    if (req.path.endsWith("/tts")) {
      const {text,sourceLang,speakingRate} = req.body || {};
      if (!matchesSide(card,text)) return res.sendStatus(400);
      req.body = {text,sourceLang,speakingRate};
    }
    req.sponsoredCard = true;
    next();
  });
  return {member,sponsored,speech,audio};
}

export function matchesSide(card,text) {
  if (typeof text!=="string" || !text.trim() || text.length>1000) return false;
  return [card.word,card.translation].some(raw => {
    const value = (raw || "").normalize("NFC").trim();
    if (value === text.normalize("NFC")) return true;
    const cleaned = value.replace(/\s*\(\s*CL:[^)]*\)/g,"").replace(/[;,]?\s*\bCL:[^;]*/g,"")
      .replace(/\*\*|\[.*?\]/g,"").replace(/^\s*\d+\.\s*/g,"").replace(/^[·•\-–—]\s*/g,"")
      .replace(/^["']+|["']+$/g,"").trim();
    return [cleaned,cleaned.replace(/^[^—–:：-]+[—–:：-]\s*/u,""),
      cleaned.replace(/\s*[（(][^()（）]+[）)]/gu,"").trim()].includes(text.normalize("NFC"));
  });
}
