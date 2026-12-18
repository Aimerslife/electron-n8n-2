/**
 * 运行结束桌面提醒（主进程自绘 toast）：
 * 主窗口收起（最小化 / 隐藏）时运行结束，在桌面右下角弹出结果通知条，
 * 点击通知聚焦主窗口。设置页「外观」分类的 runNotify 开关控制启停，
 * runNotifyPosition（工作区四角）控制弹出位置。
 *
 * 为什么不用系统 Notification：Windows 上免安装（electron.exe 直跑）的系统
 * toast 依赖开始菜单快捷方式与 AUMID 注册，开发态经常不显示、不可控；
 * 自绘小窗在开发态与打包态行为一致，样式可控，与主窗口自绘风格一致。
 */
import { BrowserWindow, screen } from 'electron'
import { focusMainWindow } from '../window'
import { getSettings } from './config.service'
import { mainLog } from '../utils/logger'

interface RunToastInfo {
  status: 'success' | 'failed' | 'stopped'
  /** 展示名：项目运行=项目名，单工作流运行=工作流名 */
  name: string
  durationMs: number | null
  error: string | null
}

/** 数据告警 toast 信息：severity 决定色条（warn 黄 / danger 红），detail 是指标读数描述 */
export interface AlertToastInfo {
  severity: 'warn' | 'danger'
  title: string
  detail: string
}

const WIDTH = 340
const HEIGHT = 96
const MARGIN = 16
const AUTO_CLOSE_MS = 6000
/** 点击通知时前端把标题改成这个哨兵，主进程据此聚焦主窗口（见 buildHtml） */
const FOCUS_TITLE = 'FP_FOCUS'

let toastWin: BrowserWindow | null = null
let autoCloseTimer: ReturnType<typeof setTimeout> | null = null

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function statusMeta(status: RunToastInfo['status']): { label: string; color: string } {
  switch (status) {
    case 'success':
      return { label: '运行成功', color: '#3fb27f' }
    case 'failed':
      return { label: '运行失败', color: '#e5615c' }
    default:
      return { label: '运行已停止', color: '#9aa0a6' }
  }
}

/** 告警 toast 的元信息：severity 越限等级 → 展示标签与色条颜色 */
function alertMeta(severity: AlertToastInfo['severity']): { label: string; color: string } {
  return severity === 'danger'
    ? { label: '数据告警', color: '#e5615c' }
    : { label: '数据预警', color: '#f5a623' }
}

function durationText(ms: number | null): string {
  if (!ms || ms <= 0) return ''
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m${seconds}s`
}

function buildHtml(info: RunToastInfo): string {
  const meta = statusMeta(info.status)
  const detail = info.error
    ? escapeHtml(info.error.length > 90 ? `${info.error.slice(0, 90)}…` : info.error)
    : [durationText(info.durationMs), '点击查看详情'].filter(Boolean).join(' · ')
  return buildToastHtml({ label: meta.label, color: meta.color, name: info.name, detail })
}

/** 告警 toast：与运行 toast 同壳（自绘窗口），只换文案与色条 */
function buildAlertHtml(info: AlertToastInfo): string {
  const meta = alertMeta(info.severity)
  const detail = escapeHtml(info.detail.length > 110 ? `${info.detail.slice(0, 110)}…` : info.detail)
  return buildToastHtml({ label: meta.label, color: meta.color, name: info.title, detail })
}

function buildToastHtml(meta: { label: string; color: string; name: string; detail: string }): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title></title><style>
  html,body{margin:0;padding:0;height:100%;background:transparent;overflow:hidden;
    font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
    -webkit-user-select:none;user-select:none;cursor:pointer;}
  .toast{box-sizing:border-box;height:100%;display:flex;align-items:stretch;
    background:rgba(30,30,32,.97);border:1px solid rgba(255,255,255,.08);
    border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.45);overflow:hidden;}
  .bar{width:4px;flex:none;background:${meta.color};}
  .body{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;
    gap:4px;padding:12px 14px;}
  .title{font-size:13px;font-weight:600;color:#ececec;white-space:nowrap;
    overflow:hidden;text-overflow:ellipsis;}
  .name{font-size:12px;color:#c9c9c9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  .detail{font-size:11px;color:#8f8f8f;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;
    background:${meta.color};margin-right:6px;vertical-align:1px;}
</style></head>
<body>
  <div class="toast">
    <div class="bar"></div>
    <div class="body">
      <div class="title"><span class="dot"></span>${meta.label}</div>
      <div class="name">${meta.name}</div>
      <div class="detail">${meta.detail}</div>
    </div>
  </div>
  <script>document.body.addEventListener('click',function(){document.title='${FOCUS_TITLE}'});</script>
</body></html>`
}

function clearAutoClose(): void {
  if (autoCloseTimer) {
    clearTimeout(autoCloseTimer)
    autoCloseTimer = null
  }
}

function armAutoClose(win: BrowserWindow): void {
  clearAutoClose()
  autoCloseTimer = setTimeout(() => {
    autoCloseTimer = null
    if (!win.isDestroyed()) win.close()
  }, AUTO_CLOSE_MS)
}

function destroyToast(): void {
  clearAutoClose()
  if (toastWin && !toastWin.isDestroyed()) toastWin.destroy()
  toastWin = null
}

/** 点击通知 → 聚焦主窗口并关掉通知条（page-title-updated 哨兵，免 preload） */
function wireClickToFocus(win: BrowserWindow): void {
  win.webContents.on('page-title-updated', (event, title) => {
    if (title !== FOCUS_TITLE) return
    event.preventDefault()
    focusMainWindow()
    destroyToast()
  })
}

/**
 * 运行结束的桌面提醒入口（run.service 两个收尾点调用）。
 * 只在「没有任何可见窗口」时弹：用户正看着界面时不打扰。
 */
export function notifyRunFinished(info: RunToastInfo): void {
  try {
    if (getSettings().runNotify === false) return
    // 收起判定：除通知条自身外，所有窗口都不可见或已最小化
    const visible = BrowserWindow.getAllWindows().some(
      (win) => win !== toastWin && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
    )
    if (visible) return
    showRunToast(info)
  } catch (error) {
    mainLog.error('运行结束桌面提醒失败', error)
  }
}

/**
 * 数据告警桌面提醒（board-alert.service 评估到越限时调用）。
 * 与运行提醒不同：告警「始终弹」——用户正看着看板时更该立刻知道指标越限。
 * 点击聚焦主窗口（大概率正停在对应看板页）。
 */
export function notifyBoardAlert(info: AlertToastInfo): void {
  try {
    showRunToast(info)
  } catch (error) {
    mainLog.error('数据告警桌面提醒失败', error)
  }
}

/** 按设置算弹窗左上角坐标：工作区（扣掉任务栏）四角内缩 MARGIN，默认右下 = 历史行为 */
function toastOrigin(): { x: number; y: number } {
  const { workArea } = screen.getPrimaryDisplay()
  const position = getSettings().runNotifyPosition ?? 'bottom-right'
  return {
    x: position.endsWith('right')
      ? workArea.x + workArea.width - WIDTH - MARGIN
      : workArea.x + MARGIN,
    y: position.startsWith('top') ? workArea.y + MARGIN : workArea.y + workArea.height - HEIGHT - MARGIN
  }
}

function showRunToast(info: RunToastInfo | AlertToastInfo): void {
  const html = 'status' in info ? buildHtml(info) : buildAlertHtml(info)
  const load = (): string => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
  // 已有通知条：原地换内容、重置计时（连续多条运行时依次展示最后一条）
  if (toastWin && !toastWin.isDestroyed()) {
    void toastWin.loadURL(load())
    armAutoClose(toastWin)
    return
  }

  const { x, y } = toastOrigin()
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    x,
    y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    // 不抢焦点：收起的窗口保持收起，通知条只做展示
    focusable: false,
    backgroundColor: '#00000000',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: false
    }
  })
  toastWin = win

  win.once('closed', () => {
    if (toastWin === win) {
      toastWin = null
      clearAutoClose()
    }
  })

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    mainLog.error('桌面提醒加载失败', { errorCode, errorDescription })
  })

  wireClickToFocus(win)
  win.setAlwaysOnTop(true, 'screen-saver')
  void win.loadURL(load())
  win.once('ready-to-show', () => {
    win.showInactive()
    armAutoClose(win)
  })
}
