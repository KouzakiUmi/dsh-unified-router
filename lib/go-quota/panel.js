// 原生面板的展示模型。渠道投影只认公开快照；页面导航不影响会话的真实模型。
import { CHANNEL_SPECS, channelSpec, familyOwnerOf, settingsChannelForRoute } from '../channel-specs.js'
import { quotaChannelVisible } from '../quota-channel-state.js'
import { channelFor, isUnifiedRaccoon, timeText } from './channels.js'

const overview = { label: '全部渠道', action: 'overview', icon: 'list' }
const follow = { label: '跟随当前模型', action: 'follow', icon: 'model' }
const refresh = { label: '重读快照', action: 'refresh', icon: 'refresh' }
const copy = { label: '复制摘要', action: 'copy', icon: 'copy' }
// 面板总数据上限 32 KiB。列表行也可能含多字节账号名/套餐名，不能只限行数。
const bounded = rows => {
  const result = []
  let bytes = 0
  for (const row of rows) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1
    if (bytes > 24 * 1024 || (result.length === 49 && rows.length > 50)) break
    result.push(row)
  }
  if (result.length < rows.length) result.push({ title: '其余明细', trailing: `${rows.length - result.length} 项` })
  return result
}
const joinText = (...parts) => parts.filter(Boolean).join(' · ')

export function buildQuotaData(doc, selection = {}, navigation = null) {
  const visible = id => quotaChannelVisible(doc?.entries, id)
  // 会话选择给的是**推理路由**（独立渠道为 `unified-router-*`），设置卡片按渠道 id：
  // 只转换会话选择，手动导航（`navigation`）本来就是设置 id，不转换。外部同名短 id
  // 不是本插件的路由，`settingsChannelForRoute` 不认，回总览。
  const route = typeof selection?.provider === 'string' ? settingsChannelForRoute(selection.provider) : undefined
  const selected = visible(route) ? route : null
  const id = navigation ? (visible(navigation) ? navigation : null) : selected
  let data
  if (id) {
    // 手动从总览进入的是渠道明细，即使会话正选中它。只有「跟随」才按型号过滤。
    const model = !navigation && id === selected ? selection.model : ''
    const channel = channelFor(doc, id, model)
    const multi = channel.accounts.length > 1 ? channel.accounts : []
    const details = [...multi.map(row => [row.title, row.trailing]), ...channel.details]
    const rows = bounded([...multi, ...channel.details.map(([title, trailing]) => ({ title, trailing }))])
    const noReading = !channel.hasReading && channel.summary === '—'
    data = { ...channel, providerLabel: channel.title, details, rows,
      plan: channel.plan || '', caption: joinText(channel.summary.endsWith('%') ? '剩余额度' : '', channel.plan || (multi.length ? `${multi.length} 个账号` : channel.accounts[0]?.subtitle), model),
      status: channel.status || (noReading ? '暂无额度数据' : ''),
      actions: [overview, ...(navigation && selected ? [follow] : []), refresh, ...(channel.hasReading || channel.hasReference ? [copy] : [])] }
  } else {
    const hasData = channel => channel.hasReading || !!channel.referenceSummary
    const channels = CHANNEL_SPECS.filter(spec => visible(spec.id) &&
      !(isUnifiedRaccoon(doc) && familyOwnerOf(spec.id) !== spec.id && channelSpec(familyOwnerOf(spec.id))?.capabilities.unifiedModels))
      .map(spec => channelFor(doc, spec.id, '')).filter(channel => channel.hasReading || channel.configured)
      .sort((a, b) => Number(hasData(b)) - Number(hasData(a)))
    const known = channels.filter(hasData)
    const rows = channels.map(channel => ({ title: channel.title, trailing: channel.referenceSummary || channel.summary,
      subtitle: joinText(channel.plan, channel.status || (!channel.hasReading && channel.summary === '—' ? '暂无额度数据' : '')),
      tone: channel.tone, action: { id: 'channel', args: { provider: channel.id } } }))
    const times = known.map(channel => channel.at).filter(at => Number.isFinite(at) && at > 0)
    data = { id: 'all', providerLabel: '全部渠道', summary: `${known.length} 个渠道有读数`, tone: 'info',
      hasReading: known.length > 0, accounts: [], rows: bounded(rows), details: rows.map(row => [row.title, row.trailing]),
      at: known.length && times.length === known.length ? Math.min(...times) : null,
      plan: channels.length > known.length ? `另有 ${channels.length - known.length} 个渠道无读数` : '',
      status: !channels.length ? '暂无可展示的渠道额度' : '',
      actions: [...(selected ? [follow] : []), refresh, ...(known.length ? [copy] : [])] }
  }
  const stamp = timeText(data.at)
  data.updated = stamp ? `${data.id === 'all' ? '最早更新' : '更新于'} ${stamp}` : ''
  return describeQuota(data)
}

// 重读失败时也用同一份状态生成屏幕与剪贴板，不能把上次结果复制成「最新」。
export function describeQuota(data, status = data.status) {
  const meta = joinText(status, data.updated)
  const caption = (data.caption ?? data.plan ?? '').slice(0, 200)
  const body = []
  if (meta) body.push({ type: 'text', text: meta, tone: 'muted' })
  if (data.rows.length) {
    if (data.id === 'all' || data.accounts.length > 1) body.push({ type: 'list', items: data.rows })
    else for (let i = 0; i < data.rows.length; i += 24) {
      body.push({ type: 'keyValue', items: data.rows.slice(i, i + 24).map(row => [row.title, row.trailing]) })
    }
  }
  const summaryText = [data.providerLabel, data.summary, caption, meta,
    ...data.rows.map(row => `${row.title}：${joinText(row.trailing, row.subtitle)}`)].filter(Boolean).join('\n').slice(0, 8000)
  return { ...data, caption, status, meta, body, summaryText }
}

export function goQuotaView() {
  return { type: 'stack', children: [
    { type: 'metric', label: { $: 'data.providerLabel' }, value: { $: 'data.summary' }, caption: { $: 'data.caption' }, tone: { $: 'data.tone' } },
    { type: 'stack', children: { $: 'data.body' } },
    { type: 'actions', items: { $: 'data.actions' } },
  ] }
}
