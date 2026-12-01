// 챗봇 응답 읽기.
// 서버는 답변 조각을 SSE 이벤트로 보낸다.
//   event:chunk  data:"<JSON 문자열>"   답변 조각. 이어 붙이면 전체 답변
//   event:error  data:"<JSON 문자열>"   복구할 수 없는 오류 안내. 항상 마지막
// 연결이 닫히면 답변이 끝난 것이다.
// 예전 서버는 본문 전체를 일반 글로 한 번에 보냈으므로, 본문 앞부분을 보고 두 형식을 가려 읽는다.

const SSE_START = /^(event|data|id|retry):|^:/;

/** 버퍼에서 끝난 SSE 이벤트를 꺼낸다. 아직 끝나지 않은 뒷부분은 rest 로 돌려준다. */
export function parseSseEvents(buffer) {
    const blocks = buffer.replace(/\r\n?/g, "\n").split("\n\n");
    const rest = blocks.pop(); // 마지막 덩어리는 아직 덜 왔을 수 있다
    const events = [];
    for (const block of blocks) {
        const event = parseBlock(block);
        if (event) events.push(event);
    }
    return { events, rest };
}

function parseBlock(block) {
    let name = "message";
    const data = [];
    for (const line of block.split("\n")) {
        if (line === "" || line.startsWith(":")) continue; // 빈 줄, keep-alive 주석
        const i = line.indexOf(":");
        const field = i < 0 ? line : line.slice(0, i);
        let value = i < 0 ? "" : line.slice(i + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") name = value;
        else if (field === "data") data.push(value);
    }
    return data.length ? { event: name, data: data.join("\n") } : null;
}

/** data 의 JSON 문자열을 풀어 원문을 얻는다. JSON 이 아니면 그대로 쓴다. */
export function decodeData(data) {
    try {
        const value = JSON.parse(data);
        return typeof value === "string" ? value : String(value);
    } catch {
        return data;
    }
}

/**
 * 응답 본문을 끝까지 읽는다.
 * - SSE: chunk 가 올 때마다 onText(지금까지 받은 답변)를 부른다.
 * - 일반 글(예전 서버): 다 받은 뒤 text 로 돌려준다. onText 는 부르지 않는다.
 * @returns {Promise<{mode: "sse" | "plain", text: string, error: string | null}>}
 */
export async function readChatResponse(response, { onText } = {}) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let raw = ""; // 받은 본문 전체. 형식 판단과 일반 글에 쓴다
    let buffer = ""; // SSE 에서 아직 처리하지 않은 부분
    let mode = null;
    let text = "";
    let error = null;

    const handle = (events) => {
        for (const event of events) {
            if (event.event === "error") {
                error = decodeData(event.data);
                continue;
            }
            const piece = event.event === "chunk" ? decodeData(event.data) : event.data;
            if (!piece) continue;
            text += piece;
            if (onText) onText(text);
        }
    };

    const drain = () => {
        const { events, rest } = parseSseEvents(buffer);
        buffer = rest;
        handle(events);
    };

    const feed = (chunk) => {
        if (!chunk) return;
        raw += chunk;
        if (mode === "sse") {
            buffer += chunk;
            drain();
            return;
        }
        if (mode === null) {
            const head = raw.trimStart();
            if (SSE_START.test(head)) {
                mode = "sse";
                buffer = raw;
                drain();
            } else if (head.length >= 6) {
                mode = "plain";
            }
            // 아직 판단할 만큼 오지 않았으면 다음 조각을 기다린다
        }
    };

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        feed(decoder.decode(value, { stream: true }));
    }
    feed(decoder.decode());

    if (mode === null) mode = SSE_START.test(raw.trimStart()) ? "sse" : "plain";
    if (mode === "sse") {
        // 빈 줄 없이 끝난 마지막 이벤트도 처리한다
        const { events } = parseSseEvents(buffer + "\n\n");
        handle(events);
        return { mode, text, error };
    }
    return { mode, text: raw, error: null };
}
