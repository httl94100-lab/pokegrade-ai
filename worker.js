// PokéGrade AI - Cloudflare Worker
// 필수 Secret: GEMINI_API_KEY   /   선택 변수: GEMINI_MODEL (모델 교체용)

const DEFAULT_MODEL = "gemini-3.8-flash";
const FALLBACK_MODEL = "gemini-3.5-flash-lite";
const MAX_IMAGES = 10;

const PROMPT = `당신은 포켓몬 TCG 카드 상태를 PSA 기준으로 사전 점검하는 검수관입니다.
첨부 사진만 근거로 판단하고, 보이지 않는 것은 절대 추측하지 마세요.

[판정 규칙]
- 사진 앞의 라벨이 실제 내용과 다르면 실제 내용을 우선하세요.
- 센터링은 앞면/뒷면 정면 사진에서 테두리 폭을 비교해 "좌:우", "상:하" 비율(합계 100, 예 "53:47")로 추정하세요. 기울어졌거나 테두리가 잘려 측정이 어려우면 null.
- PSA 10 센터링 기준: 앞면 약 55:45 이내, 뒷면 약 75:25 이내.
- 모서리와 가장자리의 백화는 위치(좌상/우상/좌하/우하)를 명시하세요. 흐리거나 해상도가 부족하면 "확인 불가"라고 쓰세요.
- 빛 반사, 슬리브 흠집, 먼지를 카드 결함으로 단정하지 마세요.
- 모서리 접사가 없으면 백화를 확신할 수 없으므로 psa10_prob를 보수적으로 잡고 retake에 필요한 컷을 적으세요.
- 카드명, 세트, 번호는 인쇄된 글자가 읽힐 때만 적고, 읽히지 않으면 null로 두세요.
- 시세나 가격은 절대 언급하지 마세요.

[출력] 아래 키를 가진 JSON 객체 하나만 출력하세요. 설명과 값은 한국어로 쓰세요.
{
  "card_name": "카드 한글명 또는 null",
  "card_name_ja": "카드 일본어명 또는 null",
  "language": "한글판 / 일본판 / 영문판 / 기타",
  "set_name": "확장팩명 또는 null",
  "card_code": "세트코드와 번호 (예: SV5a 090/066) 또는 null",
  "id_confidence": "높음 / 보통 / 낮음",
  "front_lr": "앞면 좌:우 또는 null",
  "front_tb": "앞면 상:하 또는 null",
  "back_lr": "뒷면 좌:우 또는 null",
  "back_tb": "뒷면 상:하 또는 null",
  "front_corners": "앞면 모서리와 가장자리 상태",
  "back_corners": "뒷면 모서리와 가장자리 상태",
  "surface_comment": "표면 상태",
  "psa10_prob": 0에서 100 사이 정수,
  "summary": "등급 판단 근거 2문장 이내",
  "retake": ["다시 찍거나 추가하면 좋은 컷 (없으면 빈 배열)"]
}`;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });

class ApiError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

export function parseModelJson(raw) {
  const text = String(raw || "").replace(/```(?:json)?/gi, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new ApiError("AI 응답에서 결과를 찾지 못했습니다. 다시 시도해 주세요.", 502);
  }
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new ApiError("AI 응답 형식이 깨졌습니다. 다시 시도해 주세요.", 502);
  }
}

// "53:47" -> 53 (넓은 쪽 비율). 읽을 수 없으면 null
function wideSide(ratio) {
  const m = String(ratio ?? "").match(/(\d+(?:\.\d+)?)\s*[:\/]\s*(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  return a + b > 0 ? (Math.max(a, b) / (a + b)) * 100 : null;
}

// 센터링이 PSA 10 기준을 벗어나면 AI가 말한 확률에 상한을 둔다
export function finalize(r) {
  const str = (v) => {
    const s = v === null || v === undefined ? "" : String(v).trim();
    return s && s.toLowerCase() !== "null" ? s : null;
  };
  const front = Math.max(wideSide(r.front_lr) ?? 0, wideSide(r.front_tb) ?? 0);
  const back = Math.max(wideSide(r.back_lr) ?? 0, wideSide(r.back_tb) ?? 0);

  const n = r.psa10_prob === null || r.psa10_prob === "" ? NaN : parseFloat(r.psa10_prob);
  let prob = Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : null;
  if (prob !== null) {
    if (front > 60.5 || back > 75.5) prob = Math.min(prob, 5);
    else if (front > 55.5) prob = Math.min(prob, 30);
  }

  const out = {};
  for (const k of ["card_name", "card_name_ja", "language", "set_name", "card_code", "id_confidence",
    "front_lr", "front_tb", "back_lr", "back_tb", "front_corners", "back_corners", "surface_comment", "summary"]) {
    out[k] = str(r[k]);
  }
  out.psa10_prob = prob;
  out.predicted_grade = prob === null ? "판정 불가" : prob >= 70 ? "PSA 10 유력" : prob >= 40 ? "PSA 9~10 경계" : "PSA 9 이하";
  out.front_ok = front ? front <= 55.5 : null;
  out.back_ok = back ? back <= 75.5 : null;
  out.retake = Array.isArray(r.retake) ? r.retake.map(str).filter(Boolean).slice(0, 5) : [];
  return out;
}

async function callGemini(model, parts, key) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: { responseMimeType: "application/json" }
    })
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function explain(status, message) {
  const detail = message ? ` (${String(message).slice(0, 200)})` : "";
  if (status === 429) return "Gemini 사용량 한도를 초과했습니다. 잠시 후 다시 시도해 주세요." + detail;
  if (status === 401 || status === 403) return "GEMINI_API_KEY 권한 문제입니다. 키를 확인해 주세요." + detail;
  if (status === 503) return "Gemini 서버가 혼잡합니다. 잠시 후 다시 시도해 주세요." + detail;
  return `Gemini API 오류 ${status}` + detail;
}

async function analyze(request, env) {
  if (!env.GEMINI_API_KEY) throw new ApiError("Cloudflare에 GEMINI_API_KEY가 등록되지 않았습니다.");

  const body = await request.json().catch(() => null);
  const images = (Array.isArray(body?.images) ? body.images : [])
    .map((x, i) => (typeof x === "string" ? { data: x, label: `컷 ${i + 1}` } : x))
    .filter((x) => x && typeof x.data === "string" && x.data)
    .slice(0, MAX_IMAGES);
  if (images.length < 2) throw new ApiError("앞면과 뒷면 사진을 최소 2장 보내 주세요.", 400);

  const parts = [{ text: PROMPT }];
  for (const img of images) {
    parts.push({ text: `[${String(img.label || "라벨 없음").slice(0, 20)}]` });
    parts.push({ inline_data: { mime_type: "image/jpeg", data: img.data } });
  }

  let model = env.GEMINI_MODEL || DEFAULT_MODEL;
  let r = await callGemini(model, parts, env.GEMINI_API_KEY);
  if (!r.ok && [404, 429, 500, 503].includes(r.status) && model !== FALLBACK_MODEL) {
    const second = await callGemini(FALLBACK_MODEL, parts, env.GEMINI_API_KEY);
    if (second.ok) {
      r = second;
      model = FALLBACK_MODEL;
    }
  }
  if (!r.ok) throw new ApiError(explain(r.status, r.data.error?.message), 502);

  const cand = r.data.candidates?.[0];
  const text = (cand?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join("");
  if (!text) {
    const why = r.data.promptFeedback?.blockReason || cand?.finishReason || "빈 응답";
    throw new ApiError(`AI가 결과를 내지 못했습니다 (${why}). 사진을 바꿔 다시 시도해 주세요.`, 502);
  }
  return { ...finalize(parseModelJson(text)), model };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/analyze") {
      if (request.method !== "POST") return json({ error: "POST 요청만 지원합니다." }, 405);
      try {
        return json(await analyze(request, env));
      } catch (err) {
        return json({ error: err.message || "알 수 없는 오류" }, err.status || 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};