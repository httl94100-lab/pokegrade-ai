// 센터링 측정은 휴대폰 안에서 계산하므로 서버는 화면 파일만 전달합니다.
export default {
  fetch(request, env) {
    return env.ASSETS.fetch(request);
  }
};