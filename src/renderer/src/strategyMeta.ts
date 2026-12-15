// 策略元数据（渲染进程缓存）：从主进程策略注册表拉取，页面不硬编码策略名称/列表。
// 新增策略时只需在主进程注册，设置页多选、详情页标签、复盘切换会自动跟随。
import { ref } from 'vue'

export const strategyMetas = ref<StrategyMeta[]>([])
let loading: Promise<void> | null = null

export function loadStrategyMetas(): Promise<void> {
  if (strategyMetas.value.length > 0) return Promise.resolve()
  if (!loading) {
    loading = window.api
      .strategiesList()
      .then((list) => {
        strategyMetas.value = list
      })
      .catch(() => {
        // 主进程未就绪/调用失败时保持空列表，调用方用 id 兜底显示
      })
      .finally(() => {
        loading = null
      })
  }
  return loading
}

export function strategyName(id: string): string {
  return strategyMetas.value.find((s) => s.id === id)?.name ?? id
}

export function strategyShort(id: string): string {
  return strategyMetas.value.find((s) => s.id === id)?.shortName ?? id
}

export function strategyOrder(id: string): number {
  const i = strategyMetas.value.findIndex((s) => s.id === id)
  return i < 0 ? strategyMetas.value.length : i
}
