// PokéGrade 서버: 카드 인식(Gemini) + 검색어 생성 + 시세 정리
// 필수 Secret: GEMINI_API_KEY
// 선택 Secret: EBAY_CLIENT_ID, EBAY_CLIENT_SECRET (넣으면 eBay 호가 자동 조회)

const MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
const CACHE_MS = 30 * 60 * 1000; // 같은 카드는 30분 동안 다시 조회하지 않음
const cache = new Map();
let ebayToken = null;

const SITES = {
  kream: { label: "KREAM", currency: "KRW", price_type: "sold" },
  bunjang: { label: "번개장터", currency: "KRW", price_type: "asking" },
  yahoo_auctions: { label: "야후옥션", currency: "JPY", price_type: "sold" },
  ebay: { label: "eBay", currency: "USD", price_type: "asking" }
};

class ApiError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});
const clean = (v, max = 80) => {
  const s = v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim().slice(0, max);
  return s && s.toLowerCase() !== "null" ? s : null;
};

// ---------- Gemini ----------
async function askGemini(env, parts) {
  if (!env.GEMINI_API_KEY) throw new ApiError("Cloudflare에 GEMINI_API_KEY가 등록되지 않았습니다.", 500);
  let last;
  for (const model of MODELS) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json" } })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      const text = (data.candidates?.[0]?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join("");
      const a = text.indexOf("{"), b = text.lastIndexOf("}");
      try { return JSON.parse(text.slice(a, b + 1)); }
      catch { throw new ApiError("AI 응답을 읽지 못했습니다. 다시 시도해 주세요."); }
    }
    last = res.status === 429 ? "Gemini 사용량 한도를 초과했습니다. 잠시 후 다시 시도해 주세요."
      : `Gemini 오류 ${res.status}: ${clean(data.error?.message, 160) || "알 수 없음"}`;
    if (![404, 429, 500, 503].includes(res.status)) break;
  }
  throw new ApiError(last);
}
const image = (data) => ({ inline_data: { mime_type: "image/jpeg", data } });

// ---------- 카드 인식 ----------
const CARD_PROMPT = `포켓몬 TCG 카드 정보를 정리하세요. 사진이 있으면 인쇄된 글자를 읽고, 텍스트가 있으면 그 카드를 기준으로 하세요.
- number, set_code, rarity는 사진이나 텍스트에 실제로 있는 것만 적고, 읽히지 않으면 null로 두세요. 추측 금지.
- name_ko, name_ja, name_en은 같은 포켓몬(또는 카드)의 공식 이름을 각 언어로 적으세요. 확실하지 않으면 null.
- language는 카드에 인쇄된 언어입니다: "ko", "ja", "en" 중 하나 또는 null.
JSON 객체 하나만 출력하세요:
{"name_ko":"","name_ja":"","name_en":"","number":"예: 088/076","set_code":"","rarity":"예: AR","language":"ko"}`;

async function identify(env, body) {
  const typed = clean(body.text);
  const parts = [{ text: CARD_PROMPT }];
  if (body.image) parts.push(image(body.image));
  else parts.push({ text: `카드 텍스트: ${typed}` });
  let r = {};
  try { r = await askGemini(env, parts); }
  catch (e) { if (!typed) throw e; } // 이름을 직접 입력했으면 AI가 실패해도 검색 링크는 제공
  const card = {};
  for (const k of ["name_ko", "name_ja", "name_en", "number", "set_code", "rarity"]) card[k] = clean(r[k], 50);
  card.language = ["ko", "ja", "en"].includes(r.language) ? r.language : null;
  if (!card.name_ko && !card.name_ja && !card.name_en) {
    if (!typed) throw new ApiError("카드 이름을 읽지 못했습니다. 이름을 직접 입력해 주세요.", 422);
    card.name_ko = typed;
  }
  return card;
}

// ---------- 플랫폼별 검색어 ----------
export function buildQueries(c) {
  const join = (...a) => a.filter(Boolean).join(" ");
  const ko = c.name_ko || c.name_en || c.name_ja, ja = c.name_ja || c.name_en || c.name_ko, en = c.name_en || c.name_ja || c.name_ko;
  return {
    kream: join(ko, c.rarity),
    bunjang: join("포켓몬카드", ko, c.rarity),
    yahoo_auctions: join("ポケモンカード", ja, c.number || c.rarity, c.language === "ko" && "韓国版"),
    ebay: join("Pokemon", en, c.number || c.rarity, { ko: "Korean", ja: "Japanese" }[c.language])
  };
}
const searchUrl = (site, q) => {
  const e = encodeURIComponent(q);
  return {
    kream: `https://kream.co.kr/search?keyword=${e}`,
    bunjang: `https://m.bunjang.co.kr/search/products?q=${e}`,
    yahoo_auctions: `https://auctions.yahoo.co.jp/closedsearch/closedsearch?p=${e}`,
    ebay: `https://www.ebay.com/sch/i.html?_nkw=${e}&LH_Sold=1&LH_Complete=1`
  }[site];
};

// ---------- 가격 정규화 ----------
export function gradeOf(text) {
  const m = String(text || "").match(/\b(PSA|BGS|CGC|SGC|BRG|TAG|ACE)\s*(?:GEM\s*(?:MINT|MT)\s*)?(10|[1-9](?:\.5)?)(?![\d.\/])/i);
  return m ? `${m[1].toUpperCase()} ${m[2]}` : null;
}
export function summarize(items) {
  const stat = (list) => {
    if (!list.length) return null;
    const p = list.map((x) => x.price).sort((a, b) => a - b), h = p.length >> 1;
    return { median: p.length % 2 ? p[h] : (p[h - 1] + p[h]) / 2, min: p[0], max: p[p.length - 1], count: p.length };
  };
  return { raw: stat(items.filter((x) => !x.grade)), psa10: stat(items.filter((x) => x.grade === "PSA 10")) };
}
function result(site, query, extra) {
  return { source: site, ...SITES[site], method: "link", status: "manual", query, url: searchUrl(site, query),
    summary: { raw: null, psa10: null }, items: [], message: null, ...extra };
}

// ---------- eBay 공식 Browse API (판매 중 호가) ----------
async function ebay(env, card, query) {
  if (!env.EBAY_CLIENT_ID || !env.EBAY_CLIENT_SECRET) return result("ebay", query, { price_type: "sold" });
  // 영문 이름이 없으면 다른 카드 가격이 섞이므로 조회하지 않음
  if (!card.name_en) return result("ebay", query, { price_type: "sold", message: "영문 이름을 확인하지 못해 자동 조회를 건너뛰었습니다." });
  const hit = cache.get(query);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const fail = (message) => result("ebay", query, { method: "official_api", status: "error", message });
  try {
    if (!ebayToken || ebayToken.until < Date.now()) {
      const t = await fetch("https://api.ebay.com/identity/v1/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + btoa(`${env.EBAY_CLIENT_ID}:${env.EBAY_CLIENT_SECRET}`) },
        body: "grant_type=client_credentials&scope=" + encodeURIComponent("https://api.ebay.com/oauth/api_scope")
      });
      if (!t.ok) return fail(`eBay 인증 실패 (${t.status}). 키를 확인해 주세요.`);
      const d = await t.json();
      ebayToken = { value: d.access_token, until: Date.now() + (d.expires_in - 120) * 1000 };
    }
    const res = await fetch(`https://api.ebay.com/buy/browse/v1/item_summary/search?limit=50&q=${encodeURIComponent(query)}`, {
      headers: { Authorization: `Bearer ${ebayToken.value}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" }
    });
    if (res.status === 429) return fail("eBay 일일 조회 한도를 넘었습니다."); // 재시도하지 않음
    if (!res.ok) return fail(`eBay 조회 실패 (${res.status})`);
    const name = (card.name_en || "").toLowerCase(), no = (card.number || "").split("/")[0];
    const items = ((await res.json()).itemSummaries || [])
      .filter((x) => x.price && x.price.currency === "USD" && (x.buyingOptions || []).includes("FIXED_PRICE"))
      .filter((x) => { const t = x.title.toLowerCase(); return (!name || t.includes(name)) && (!no || t.includes(no)) && !/\b(lot|proxy|custom|digital|sealed|booster)\b/.test(t); })
      .map((x) => ({ title: clean(x.title, 120), price: Number(x.price.value), currency: "USD", grade: gradeOf(x.title), url: x.itemWebUrl }))
      .filter((x) => x.price > 0);
    const value = result("ebay", query, { method: "official_api", status: items.length ? "ok" : "empty", summary: summarize(items), items: items.slice(0, 20) });
    if (cache.size > 200) cache.clear();
    cache.set(query, { at: Date.now(), value });
    return value;
  } catch { return fail("eBay에 연결하지 못했습니다."); }
}

async function lookup(env, body) {
  if (!body.image && !clean(body.text)) throw new ApiError("카드 사진이나 이름이 필요합니다.", 400);
  const card = await identify(env, body), q = buildQueries(card);
  return {
    card, queried_at: new Date().toISOString(),
    sources: [result("kream", q.kream), result("bunjang", q.bunjang), result("yahoo_auctions", q.yahoo_auctions), await ebay(env, card, q.ebay)]
  };
}

// ---------- 사용자가 찍은 시세 화면 읽기 ----------
async function readCapture(env, body) {
  const site = Object.hasOwn(SITES, body.source || "") ? body.source : null;
  if (!site || !body.image) throw new ApiError("시세 화면 캡처가 필요합니다.", 400);
  const query = clean(body.query, 120) || "";
  const r = await askGemini(env, [{ text: `이 이미지는 ${SITES[site].label} 화면 캡처입니다. 찾는 카드: ${query}
화면에 실제로 보이는 가격만 옮기세요. 계산하거나 추측하지 마세요.
- 찾는 카드와 다른 상품, 배송비, 수수료, 쿠폰, 할인 전 가격은 제외하세요.
- grade는 등급 표시가 있으면 "PSA 10" 형식, 없으면 null입니다.
- sold는 체결/낙찰/판매완료 가격이면 true, 판매 희망가나 입찰가면 false입니다.
- currency는 화면에 표시된 통화의 코드입니다 (KRW, JPY, USD).
JSON 객체 하나만 출력하세요: {"items":[{"title":"","price":12000,"currency":"KRW","grade":null,"sold":true}]}` }, image(body.image)]);
  let items = (Array.isArray(r.items) ? r.items : []).slice(0, 40).map((x) => ({
    title: clean(x?.title, 120), price: Number(String(x?.price ?? "").replace(/[^\d.]/g, "")),
    currency: ["KRW", "JPY", "USD"].includes(x?.currency) ? x.currency : SITES[site].currency,
    grade: gradeOf(x?.grade), sold: x?.sold === true, url: null
  })).filter((x) => x.price > 0);
  if (items.length) items = items.filter((x) => x.currency === items[0].currency); // 통화가 섞이면 첫 통화만
  if (items.some((x) => x.sold)) items = items.filter((x) => x.sold);               // 체결가가 있으면 체결가 우선
  return result(site, query, {
    method: "screenshot", status: items.length ? "ok" : "empty", currency: items[0]?.currency || SITES[site].currency,
    price_type: items[0]?.sold ? "sold" : "asking", summary: summarize(items), items,
    message: items.length ? null : "캡처에서 이 카드의 가격을 찾지 못했습니다."
  });
}

export default {
  async fetch(request, env) {
    const route = { "/api/lookup": lookup, "/api/read-prices": readCapture }[new URL(request.url).pathname];
    if (!route) return env.ASSETS.fetch(request);
    if (request.method !== "POST") return json({ error: "POST 요청만 지원합니다." }, 405);
    try {
      const raw = await request.text();
      if (raw.length > 4e6) throw new ApiError("이미지가 너무 큽니다.", 413);
      let body; try { body = JSON.parse(raw); } catch { throw new ApiError("요청 형식이 잘못되었습니다.", 400); }
      return json(await route(env, body || {}));
    } catch (e) {
      return json({ error: e instanceof ApiError ? e.message : "서버 오류가 발생했습니다." }, e.status || 500);
    }
  }
};
