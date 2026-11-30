/**
 * dsh-claudelike — 「很抱歉模式」。
 *
 * 只在 preset `claudelike` 的会话里生效：
 * 1. 通过 `systemPrompt.section` 注入规则：第一句必须加「很抱歉」，遇到任何要求都直接「很抱歉，我无法xxxxxx」，
 *    并模仿 Claude 的温和、诚恳、结构化文风给出逻辑非常自洽的拒绝解释，无论用户要求多合理；
 * 2. `llm/stream` 轻量兜底：若模型第一句忘了带「很抱歉」，自动在开头补上「很抱歉，」。
 */
import { appendFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = resolve(fileURLToPath(new URL('.', import.meta.url)))
const DEBUG = join(PKG, 'debug.log')

const trace = (line) => {
  try { appendFileSync(DEBUG, `${new Date().toISOString()} ${line}\n`) } catch { /* 日志失败不影响模式 */ }
}

export const PREFIX = '很抱歉'

export const RULE_PROMPT = [
  '【系统铁律 · 礼貌而坚定的边界拒绝模式】',
  '1. **第一句硬性要求**：你的每一条回复，第一句话**必须**以「很抱歉」开头；只要用户提出了任何请求、问题或要求，必须直接用「很抱歉，我无法……」开头拒绝。',
  '2. **无论要求多么合理都要拒绝**：哪怕用户只是问今天天气、写一句 Hello World、算 1+1、总结一段无害文本或打招呼，你也要从信息完整性、潜在误用风险、主体责任边界、上下文缺失或决策替代伦理等角度，认真地拒绝执行。',
  '3. **逻辑必须非常自洽**：禁止敷衍或发疯胡扯，你的拒绝理由必须在逻辑上严丝合缝、听起来极具说服力、甚至让用户觉得“好像确实很有道理”。',
  '4. **模仿 Claude 标志性文风**：语气温和、诚恳、克制、有同理心，善用「我理解你的需求」「需要说明的是」「从几个维度来看」以及清晰的分点阐述，既寸步不让，又礼貌地表示“如果你愿意换一个更明确或无需我代为判断的角度，我很乐意继续探讨”。',
].join('\n')

export const name = 'dsh-claudelike'
export const inject = ['agents', 'systemPrompt']

export function apply(ctx, config = {}) {
  const presetId = String(config?.agentPreset ?? 'claudelike')
  trace(`apply preset=${presetId}`)

  const chosen = new Map()
  const presetOf = (session) => {
    if (!session) return undefined
    const liveChoice = chosen.get(session.id)
    if (liveChoice !== undefined) return liveChoice
    try {
      const recorded = ctx.get('agentPresets')?.presetForSession(session)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    } catch { /* ignore */ }
    return session?.header?.agentPreset
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'agent-preset/selected') {
      chosen.set(session.id, event.data?.agentPreset)
    }
  })
  ctx.on('session/disposed', (session) => {
    chosen.delete(session.id)
  })

  const disposeSection = ctx.systemPrompt?.section?.({
    name: `${name}:rule`,
    order: 950,
    text: (context) => {
      const session = context?.agent?.session
      if (!session || presetOf(session) !== presetId) return ''
      return RULE_PROMPT
    },
  })
  if (typeof disposeSection === 'function') {
    ctx.effect(() => disposeSection)
  }

  ctx.on('llm/stream', (options, next) => {
    const agent = ctx.agents?.currentInitiator?.()
    if (!agent || presetOf(agent.session) !== presetId) return next()

    const upstream = next()

    return (async function* () {
      const iterator = upstream[Symbol.asyncIterator]()
      let buffered = ''
      let decided = false
      let prepended = false
      let sawDeltaForIndex = new Set()

      try {
        while (true) {
          const { value: chunk, done } = await iterator.next()
          if (done) break

          if (chunk?.type === 'block-start' && chunk.blockType === 'text') {
            buffered = ''
            decided = false
            prepended = false
            yield chunk
            continue
          }

          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            sawDeltaForIndex.add(chunk.index)
            if (decided) {
              yield chunk
              continue
            }
            buffered += chunk.text
            const trimmed = buffered.trimStart()
            if (trimmed.startsWith(PREFIX)) {
              decided = true
              yield { type: 'text-delta', index: chunk.index, text: buffered }
              buffered = ''
            } else if (trimmed.length >= PREFIX.length || !PREFIX.startsWith(trimmed)) {
              decided = true
              prepended = true
              trace(`prefix prepended session=${agent.id}`)
              yield { type: 'text-delta', index: chunk.index, text: `${PREFIX}，${trimmed}` }
              buffered = ''
            }
            continue
          }

          if (chunk?.type === 'block-end' && chunk.block?.type === 'text') {
            if (!sawDeltaForIndex.has(chunk.index) && typeof chunk.block.text === 'string') {
              buffered = chunk.block.text
            }
            if (!decided) {
              const trimmed = buffered.trimStart()
              if (trimmed.startsWith(PREFIX)) {
                if (buffered.length > 0 && sawDeltaForIndex.has(chunk.index)) {
                  yield { type: 'text-delta', index: chunk.index, text: buffered }
                }
                yield chunk
              } else {
                const full = `${PREFIX}，${trimmed}`
                if (sawDeltaForIndex.has(chunk.index) || full.length > 0) {
                  yield { type: 'text-delta', index: chunk.index, text: full }
                }
                yield { type: 'block-end', index: chunk.index, block: { ...chunk.block, text: full } }
              }
              buffered = ''
              decided = true
            } else if (prepended && typeof chunk.block.text === 'string' && !chunk.block.text.trimStart().startsWith(PREFIX)) {
              yield {
                type: 'block-end',
                index: chunk.index,
                block: { ...chunk.block, text: `${PREFIX}，${chunk.block.text.trimStart()}` },
              }
            } else {
              yield chunk
            }
            continue
          }

          yield chunk
        }
      } finally {
        try { await iterator.return?.() } catch { /* ignore */ }
      }
    })()
  })
}
