import client, { reissueAccessToken } from './client';
import { readEvents } from './sse';
import { getAccessToken } from './tokenStore';

// 품종 의미 검색 (공개). query 2 ~ 100자, size 1 ~ 10(기본 5)
// → data: { items: [{ speciesId, name, similarity, productIds }] } (유사도 순, productIds는 판매 중 최신 3개)
export function searchSpeciesBySentence(query, size = 5) {
  return client.get('/api/v1/speciesSearches', { params: { query, size } });
}

// 챗봇 답변 스트리밍 (로그인, POST chatbot/messages/stream, SSE). message 1 ~ 300자, conversationId가 없으면 새 대화
// 이벤트 순서: products 1번 → delta 0번 이상 → done 1번 (서버 오류면 done 대신 error)
// - onProducts({ products, species }): 검색이 끝나자마자 질문과 맞는 상품
// - onDelta(text): 답변 조각 (이어 붙여 표시)
// → done의 data { conversationId, messageId, answer, answerGenerated, products, species } 로 resolve
//   products: [{ productId, title, price, thumbnailUrl, speciesId, speciesName }]
//   답변 생성이 실패하면 조각 뒤라도 고정 문장이 오므로, 화면은 글을 answer로 · 카드를 products로 바꿔 씀
// 실패는 axios 에러와 같은 모양({ response: { status, data } } · code 'ECONNABORTED')으로 throw → getChatErrorInfo 그대로 사용
// axios는 응답을 다 받은 뒤에야 넘겨 주므로 fetch 스트림으로 읽음 (sse.js의 readEvents)
const CHAT_STREAM_TIMEOUT_MS = 60000;

export async function streamChatMessage({ conversationId, message, onProducts, onDelta }) {
  const url = `${import.meta.env.VITE_API_BASE_URL ?? ''}/api/v1/chatbot/messages/stream`;
  const body = JSON.stringify({ conversationId: conversationId ?? null, message });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHAT_STREAM_TIMEOUT_MS);

  const post = () =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${getAccessToken()}`,
      },
      credentials: 'include',
      body,
      signal: controller.signal,
    });

  try {
    let response = await post();
    if (response.status === 401) {
      // 토큰 만료: 한 번만 재발급하고 다시 보냄 (재발급이 실패하면 401 그대로)
      try {
        await reissueAccessToken();
        response = await post();
      } catch {
        // 아래에서 401로 처리
      }
    }
    if (!response.ok || !response.body) {
      // 검색 전 오류(400 · 401 · 403 · 404 · 429 · 503)는 일반 ApiResponse JSON
      const data = await response.json().catch(() => null);
      throw { response: { status: response.status, data } };
    }

    let result = null;
    let failure = null;
    await readEvents(response.body, ({ name, data }) => {
      const payload = JSON.parse(data);
      if (name === 'products') onProducts?.(payload);
      else if (name === 'delta') onDelta?.(payload.text ?? '');
      else if (name === 'done') result = payload;
      else if (name === 'error') failure = payload;
    });

    if (failure) throw { response: { status: 503, data: failure } };
    if (!result) throw { response: { status: 502, data: null } }; // done 없이 연결이 끊김
    return result;
  } catch (error) {
    if (error?.name === 'AbortError') throw { code: 'ECONNABORTED' };
    if (error?.response) throw error;
    throw { response: { status: 0, data: null } }; // 네트워크 오류
  } finally {
    clearTimeout(timer);
  }
}
