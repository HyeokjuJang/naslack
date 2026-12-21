import { settings, llmEnabled } from './settings'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

/**
 * 외부 LLM (회의록 요약, 검색 답변 등). 설정이 없으면 null.
 *  - anthropic: Claude Messages API
 *  - openai:    OpenAI 호환 /chat/completions (OpenAI, Groq, vLLM, LM Studio 등)
 *  - ollama:    맥미니 로컬 LLM (/api/chat)
 */
export async function chat(system: string, messages: ChatMessage[], maxTokens = 4096): Promise<string | null> {
  if (!llmEnabled()) return null
  const s = settings().llm
  if (s.provider === 'anthropic') {
    const res = await fetch(`${s.baseUrl || 'https://api.anthropic.com'}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': s.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: s.model, max_tokens: maxTokens, system, messages }),
      signal: AbortSignal.timeout(10 * 60_000),
    })
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 500)}`)
    const j: any = await res.json()
    return (j.content ?? [])
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text)
      .join('')
  }
  if (s.provider === 'openai') {
    const res = await fetch(`${(s.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s.apiKey}` },
      body: JSON.stringify({ model: s.model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, ...messages] }),
      signal: AbortSignal.timeout(10 * 60_000),
    })
    if (!res.ok) throw new Error(`LLM API ${res.status}: ${(await res.text()).slice(0, 500)}`)
    const j: any = await res.json()
    return j.choices?.[0]?.message?.content ?? ''
  }
  if (s.provider === 'ollama') {
    const base = s.baseUrl || settings().ai.ollamaUrl
    const res = await fetch(`${base.replace(/\/$/, '')}/api/chat`, {
      method: 'POST',
      body: JSON.stringify({ model: s.model, stream: false, messages: [{ role: 'system', content: system }, ...messages] }),
      signal: AbortSignal.timeout(20 * 60_000),
    })
    if (!res.ok) throw new Error(`Ollama chat ${res.status}: ${(await res.text()).slice(0, 500)}`)
    const j: any = await res.json()
    return j.message?.content ?? ''
  }
  return null
}

/** 로컬 비전 LLM(Ollama) 으로 이미지 설명 생성 (선택 기능) */
export async function captionImage(b64: string): Promise<string | null> {
  const ai = settings().ai
  if (!ai.captionModel) return null
  try {
    const res = await fetch(`${ai.ollamaUrl.replace(/\/$/, '')}/api/generate`, {
      method: 'POST',
      body: JSON.stringify({
        model: ai.captionModel,
        stream: false,
        prompt: '이 이미지를 검색에 쓸 수 있도록 한국어로 2~3문장으로 자세히 설명해줘. 보이는 글자가 있으면 그대로 적어줘.',
        images: [b64],
      }),
      signal: AbortSignal.timeout(120_000),
    })
    if (!res.ok) return null
    const j: any = await res.json()
    return String(j.response ?? '').trim() || null
  } catch {
    return null
  }
}
