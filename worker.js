export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/analyze" && request.method === "POST") {
      try {
        const body = await request.json();
        const images = body.images || [];

        if (!env.GEMINI_API_KEY) {
          return new Response(
            JSON.stringify({ error: "Cloudflare에 GEMINI_API_KEY가 등록되지 않았습니다." }),
            { status: 500, headers: { "Content-Type": "application/json" } }
          );
        }

        const prompt = `당신은 15년 경력의 포켓몬 TCG 그레이딩 사전 검수관이자 시세 애널리스트입니다.
업로드된 포켓몬 카드 사진들을 정밀 분석하세요.
카드 일러스트와 하단 세트코드·번호·언어를 식별하고, 2026년 12월 기준 한국 KREAM과 일본 SNKRDUNK의 싱글카드(A급) 및 PSA 10 최근 시세를 반영하여 반드시 순수 JSON 객체만 출력하세요. 마크다운 기호(\`\`\`)는 절대 넣지 마세요.

{
  "card_name": "카드 한글명 (예: 개굴닌자 ex SAR)",
  "language": "한글판 또는 일본판",
  "set_name": "확장팩명 (예: 크림슨헤이즈)",
  "card_code": "세트코드 번호 (예: SV5a 090/066)",
  "predicted_grade": "PSA 10 유력 / PSA 9~10 경계 / PSA 9 이하",
  "psa10_prob": 90,
  "action_badge": "감정 강력 추천 / 뒷면 재확인 / 싱글카드 매도 추천",
  "kream_raw": "예: 76,000원",
  "kream_psa10": "예: 165,000원",
  "snkr_raw": "예: ¥23,500",
  "snkr_psa10": "예: ¥39,800",
  "front_centering": "앞 51:49 (합격)",
  "back_centering": "뒤 54:46 (합격)",
  "front_corners": "4곳 모두 날카로움",
  "back_corners": "미세 백화 0곳 (완벽)",
  "surface_comment": "홀로그램 및 표면 특이 결함 미발견",
  "expert_tip": "감정비(3.5만원) 제외 예상 순수익 및 리셀 조언 2줄"
}`;

        const parts = [{ text: prompt }];
        images.forEach((b64, idx) => {
          if (b64) {
            parts.push({ text: `[컷 ${idx + 1}]` });
            parts.push({ inline_data: { mime_type: "image/jpeg", data: b64 } });
          }
        });

        const apiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts }],
              generationConfig: { responseMimeType: "application/json" }
            })
          }
        );

        const apiJson = await apiRes.json();
        if (!apiRes.ok) {
          throw new Error(apiJson.error?.message || `Gemini API 오류 (${apiRes.status})`);
        }

        let rawText = apiJson.candidates?.[0]?.content?.parts?.[0]?.text || "";
        rawText = rawText.replace(/```json/gi, "").replace(/```/g, "").trim();

        const startIdx = rawText.indexOf("{");
        const endIdx = rawText.lastIndexOf("}");
        if (startIdx === -1 || endIdx === -1) {
          throw new Error("AI가 올바른 JSON 형식을 반환하지 않았습니다: " + rawText.slice(0, 80));
        }

        const cleanJson = rawText.slice(startIdx, endIdx + 1);
        JSON.parse(cleanJson);

        return new Response(cleanJson, {
          headers: { "Content-Type": "application/json" }
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
