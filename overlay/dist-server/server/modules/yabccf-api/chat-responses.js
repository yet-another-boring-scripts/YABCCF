// Chat Completions <-> Responses API. Some upstreams have switched /v1/chat/completions off and only take /v1/responses (Codex's protocol), so every
// other client (opencode, Cline, Cursor, LiteLLM...) failed on those models. The gateway then turns the client's chat request into a Responses
// request and the answer, streamed or not, back into a chat completion.

const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((part) => (part?.type === 'text' ? part.text : '')).join(''));
const imageOf = (part) => ({ type: 'input_image', image_url: typeof part.image_url === 'string' ? part.image_url : part.image_url?.url });

/** A chat/completions request body -> a /responses request body. */
export function chatToResponses(body) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const input = [];
    for (const message of messages) {
        if (message.role === 'system' || message.role === 'developer') continue;
        if (message.role === 'tool') input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: textOf(message.content) });
        else if (message.role === 'assistant') {
            const text = textOf(message.content);
            if (text) input.push({ role: 'assistant', content: [{ type: 'output_text', text }] });
            for (const call of message.tool_calls ?? []) input.push({ type: 'function_call', call_id: call.id, name: call.function?.name, arguments: call.function?.arguments ?? '{}' });
        }
        else input.push({ role: 'user', content: typeof message.content === 'string' ? [{ type: 'input_text', text: message.content }] : (message.content ?? []).map((part) => (part.type === 'image_url' ? imageOf(part) : { type: 'input_text', text: part.text ?? '' })) });
    }
    const instructions = messages.filter((message) => message.role === 'system' || message.role === 'developer').map((message) => textOf(message.content)).join('\n\n');
    const out = { model: body.model, input, store: false, ...(instructions ? { instructions } : {}), ...(body.stream ? { stream: true } : {}) };
    const limit = body.max_completion_tokens ?? body.max_tokens;
    if (limit) out.max_output_tokens = limit;
    for (const field of ['temperature', 'top_p', 'parallel_tool_calls']) if (body[field] !== undefined) out[field] = body[field];
    if (body.reasoning_effort) out.reasoning = { effort: body.reasoning_effort };
    if (body.tools?.length) out.tools = body.tools.map((tool) => (tool.function ? { type: 'function', name: tool.function.name, description: tool.function.description, parameters: tool.function.parameters ?? { type: 'object', properties: {} } } : tool));
    if (body.tool_choice) out.tool_choice = body.tool_choice?.function ? { type: 'function', name: body.tool_choice.function.name } : body.tool_choice;
    const format = body.response_format;
    if (format?.type === 'json_object') out.text = { format: { type: 'json_object' } };
    else if (format?.type === 'json_schema') out.text = { format: { type: 'json_schema', name: format.json_schema?.name ?? 'output', schema: format.json_schema?.schema, strict: format.json_schema?.strict } };
    return out;
}

const finishOf = (response, calls) => (calls ? 'tool_calls' : response.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens' ? 'length' : 'stop');
const usageOf = (usage) => (usage ? { prompt_tokens: usage.input_tokens ?? 0, completion_tokens: usage.output_tokens ?? 0, total_tokens: usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) } : undefined);

/** A /responses answer -> a chat completion. */
export function responsesToChat(response, model) {
    const items = response.output ?? [];
    const content = items.filter((item) => item.type === 'message').flatMap((item) => item.content ?? []).filter((part) => part.type === 'output_text').map((part) => part.text).join('');
    const calls = items.filter((item) => item.type === 'function_call').map((item) => ({ id: item.call_id ?? item.id, type: 'function', function: { name: item.name, arguments: item.arguments ?? '' } }));
    return {
        id: `chatcmpl-${response.id ?? Date.now()}`, object: 'chat.completion', created: response.created_at ?? Math.floor(Date.now() / 1000), model,
        choices: [{ index: 0, message: { role: 'assistant', content: content || (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finishOf(response, calls.length) }],
        usage: usageOf(response.usage),
    };
}

/** The upstream's event stream (bytes) -> chat.completion.chunk lines; `usage` adds the usage chunk clients ask for with stream_options. */
export async function* streamResponsesToChat(chunks, model, { usage = false, errorMessage } = {}) {
    const decoder = new TextDecoder();
    const toolIndex = new Map(); // item id -> tool call index
    let buffer = '', id = `chatcmpl-${Date.now()}`, started = false, calls = 0;
    const created = Math.floor(Date.now() / 1000);
    const chunk = (delta, finish = null, extra = {}) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
    const open = () => { if (started) return ''; started = true; return chunk({ role: 'assistant', content: '' }); };
    const handle = (event) => {
        let out = '';
        switch (event.type) {
            case 'response.created': id = `chatcmpl-${event.response?.id ?? Date.now()}`; out += open(); break;
            case 'response.output_text.delta': out += open() + chunk({ content: event.delta }); break;
            case 'response.output_item.added':
                if (event.item?.type === 'function_call') {
                    toolIndex.set(event.item.id, calls);
                    out += open() + chunk({ tool_calls: [{ index: calls, id: event.item.call_id ?? event.item.id, type: 'function', function: { name: event.item.name, arguments: '' } }] });
                    calls += 1;
                }
                break;
            case 'response.function_call_arguments.delta': out += chunk({ tool_calls: [{ index: toolIndex.get(event.item_id) ?? calls - 1, function: { arguments: event.delta } }] }); break;
            case 'response.completed': case 'response.incomplete': {
                const response = event.response ?? {};
                out += open() + chunk({}, finishOf(response, calls));
                if (usage && response.usage) out += `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usageOf(response.usage) })}\n\n`;
                out += 'data: [DONE]\n\n';
                break;
            }
            case 'response.failed': case 'error': out += `data: ${JSON.stringify({ error: { message: errorMessage ?? event.response?.error?.message ?? event.message ?? 'The upstream failed', type: 'api_error' } })}\n\ndata: [DONE]\n\n`; break;
            default: break;
        }
        return out;
    };
    for await (const bytes of chunks) {
        buffer += decoder.decode(bytes, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop();
        for (const frame of frames) {
            const data = frame.split('\n').find((line) => line.startsWith('data:'));
            if (!data) continue;
            let event;
            try { event = JSON.parse(data.slice(5)); } catch { continue; }
            const out = handle(event);
            if (out) yield out;
        }
    }
}
