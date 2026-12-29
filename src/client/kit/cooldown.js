// 通用限流倒计时：provider 只声明数据，计时与渲染留在 kit。
export function Cooldown({ limit }) {
  const secondsLeft = () => Math.max(0, Math.ceil((limit.until - Date.now()) / 1000))
  const [seconds, setSeconds] = React.useState(secondsLeft)
  React.useEffect(() => {
    const initial = secondsLeft()
    setSeconds(initial)
    if (!initial) return
    const timer = setInterval(() => {
      const next = secondsLeft()
      setSeconds(next)
      if (!next) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [limit.until])
  if (!seconds) return '可重试'
  const label = limit.reason === 'rpm' ? '请求频率受限（RPM）' : limit.reason === 'tpm' ? 'Token 速率受限（TPM）' : '请求限速'
  return h('span', { role: 'timer' }, `${label} · ${limit.estimated ? '预计' : '剩余'} ${seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ` : ''}${seconds % 60} 秒`)
}
