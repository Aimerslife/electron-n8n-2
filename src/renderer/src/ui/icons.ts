/**
 * 图标注册表 —— 全应用图标词汇表的唯一真源。
 *
 * 为什么需要这一层：
 *   `@primeicons/vue` 是「一个图标一个组件」（`import Check from '@primeicons/vue/check'`），
 *   直接散落到 30+ 个文件里会带来三个问题：
 *     1. 每个用到图标的组件都要自己写 import 行，改一个图标要翻遍全项目；
 *     2. 没有地方能一眼看出「这个应用到底用了哪些图标」；
 *     3. 动态场景（`:icon="cond ? 'a' : 'b'"` 这类 prop 传参）无法用组件表达。
 *   关键集中在 `ICONS` 里之后，`UiIcon` 成为唯一出口，上面三个问题一起消失。
 *
 * 为什么是显式登记而不是动态扫描：
 *   图标字体（`primeicons`）那套是「全量字体 + 类名」，用不到的图标也会被打进产物；
 *   这里按需 import，只有登记过的图标会进 bundle（`sideEffects: false` 可被摇树）。
 *
 * 命名：键就是 PrimeIcons 的图标名（kebab-case）。新增图标时请保持这个约定 ——
 * 键与 `@primeicons/vue/<键>` 一一对应，无需再维护一张映射表。
 */

import AlignLeft from '@primeicons/vue/align-left'
import AngleDoubleDown from '@primeicons/vue/angle-double-down'
import AngleDoubleRight from '@primeicons/vue/angle-double-right'
import AngleRight from '@primeicons/vue/angle-right'
import AngleDoubleUp from '@primeicons/vue/angle-double-up'
import ArrowDownRight from '@primeicons/vue/arrow-down-right'
import ArrowLeft from '@primeicons/vue/arrow-left'
import ArrowRight from '@primeicons/vue/arrow-right'
import ArrowRightArrowLeft from '@primeicons/vue/arrow-right-arrow-left'
import Ban from '@primeicons/vue/ban'
import Bolt from '@primeicons/vue/bolt'
import Box from '@primeicons/vue/box'
import Bullseye from '@primeicons/vue/bullseye'
import Calendar from '@primeicons/vue/calendar'
import CalendarClock from '@primeicons/vue/calendar-clock'
import Camera from '@primeicons/vue/camera'
import Check from '@primeicons/vue/check'
import CheckCircle from '@primeicons/vue/check-circle'
import Circle from '@primeicons/vue/circle'
import CheckSquare from '@primeicons/vue/check-square'
import ChevronDown from '@primeicons/vue/chevron-down'
import ChevronUp from '@primeicons/vue/chevron-up'
import ExternalLink from '@primeicons/vue/external-link'
import ChevronLeft from '@primeicons/vue/chevron-left'
import ChevronRight from '@primeicons/vue/chevron-right'
import Clipboard from '@primeicons/vue/clipboard'
import Clock from '@primeicons/vue/clock'
import Clone from '@primeicons/vue/clone'
import Code from '@primeicons/vue/code'
import Cog from '@primeicons/vue/cog'
import Comment from '@primeicons/vue/comment'
import Copy from '@primeicons/vue/copy'
import Desktop from '@primeicons/vue/desktop'
import Database from '@primeicons/vue/database'
import Download from '@primeicons/vue/download'
import EllipsisH from '@primeicons/vue/ellipsis-h'
import Eraser from '@primeicons/vue/eraser'
import Ethereum from '@primeicons/vue/ethereum'
import ExclamationCircle from '@primeicons/vue/exclamation-circle'
import ExclamationTriangle from '@primeicons/vue/exclamation-triangle'
import Expand from '@primeicons/vue/expand'
import Eye from '@primeicons/vue/eye'
import EyeDropper from '@primeicons/vue/eye-dropper'
import EyeSlash from '@primeicons/vue/eye-slash'
import File from '@primeicons/vue/file'
import FileEdit from '@primeicons/vue/file-edit'
import FilePdf from '@primeicons/vue/file-pdf'
import FilePlus from '@primeicons/vue/file-plus'
import Folder from '@primeicons/vue/folder'
import FolderOpen from '@primeicons/vue/folder-open'
import Gauge from '@primeicons/vue/gauge'
import Globe from '@primeicons/vue/globe'
import Grid2 from '@primeicons/vue/grid-2'
import Inbox from '@primeicons/vue/inbox'
import Bell from '@primeicons/vue/bell'
import Info from '@primeicons/vue/info'
import List from '@primeicons/vue/list'
import ListTree from '@primeicons/vue/list-tree'
import Lock from '@primeicons/vue/lock'
import Microchip from '@primeicons/vue/microchip'
import Minus from '@primeicons/vue/minus'
import Moon from '@primeicons/vue/moon'
import ObjectsColumn from '@primeicons/vue/objects-column'
import Palette from '@primeicons/vue/palette'
import Pause from '@primeicons/vue/pause'
import PenLine from '@primeicons/vue/pen-line'
import Pencil from '@primeicons/vue/pencil'
import Play from '@primeicons/vue/play'
import PlayCircle from '@primeicons/vue/play-circle'
import Plus from '@primeicons/vue/plus'
import PowerOff from '@primeicons/vue/power-off'
import QuestionCircle from '@primeicons/vue/question-circle'
import Refresh from '@primeicons/vue/refresh'
import Replay from '@primeicons/vue/replay'
import Search from '@primeicons/vue/search'
import SearchMinus from '@primeicons/vue/search-minus'
import SearchPlus from '@primeicons/vue/search-plus'
import Send from '@primeicons/vue/send'
import Server from '@primeicons/vue/server'
import ShareAlt from '@primeicons/vue/share-alt'
import Shield from '@primeicons/vue/shield'
import Sidebar from '@primeicons/vue/sidebar'
import Sitemap from '@primeicons/vue/sitemap'
import SlidersH from '@primeicons/vue/sliders-h'
import SortAlt from '@primeicons/vue/sort-alt'
import Spinner from '@primeicons/vue/spinner'
import Home from '@primeicons/vue/home'
import Stop from '@primeicons/vue/stop'
import StopCircle from '@primeicons/vue/stop-circle'
import Stopwatch from '@primeicons/vue/stopwatch'
import Sun from '@primeicons/vue/sun'
import Sync from '@primeicons/vue/sync'
import ThLarge from '@primeicons/vue/th-large'
import ChartLine from '@primeicons/vue/chart-line'
import Times from '@primeicons/vue/times'
import TimesCircle from '@primeicons/vue/times-circle'
import Trash from '@primeicons/vue/trash'
import Undo from '@primeicons/vue/undo'
import Upload from '@primeicons/vue/upload'
import User from '@primeicons/vue/user'
import UserMinus from '@primeicons/vue/user-minus'
import Verified from '@primeicons/vue/verified'
import WavePulse from '@primeicons/vue/wave-pulse'
import WindowMaximize from '@primeicons/vue/window-maximize'
import Image from '@primeicons/vue/image'
import Paperclip from '@primeicons/vue/paperclip'
import Sparkles from '@primeicons/vue/sparkles'
import Lightbulb from '@primeicons/vue/lightbulb'
import Bookmark from '@primeicons/vue/bookmark'
import BookmarkFill from '@primeicons/vue/bookmark-fill';
import Star from '@primeicons/vue/star'
import StarFill from '@primeicons/vue/star-fill'
import ChartBar from '@primeicons/vue/chart-bar'
import ChartPie from '@primeicons/vue/chart-pie'
import ChartScatter from '@primeicons/vue/chart-scatter'
import Table from '@primeicons/vue/table'
import Dollar from '@primeicons/vue/dollar'
import MoneyBill from '@primeicons/vue/money-bill'
import Percentage from '@primeicons/vue/percentage'
import ShoppingCart from '@primeicons/vue/shopping-cart'
import Users from '@primeicons/vue/users'
import Tag from '@primeicons/vue/tag'
import Truck from '@primeicons/vue/truck'
import Filter from '@primeicons/vue/filter'
import Flag from '@primeicons/vue/flag'
import Calculator from '@primeicons/vue/calculator'
import Wallet from '@primeicons/vue/wallet'
import Briefcase from '@primeicons/vue/briefcase'
import Megaphone from '@primeicons/vue/megaphone'
import Heart from '@primeicons/vue/heart'
import ThumbsUp from '@primeicons/vue/thumbs-up'
import Building from '@primeicons/vue/building'
import ListCheck from '@primeicons/vue/list-check'
import Wrench from '@primeicons/vue/wrench'

export const ICONS = {
  /* ---- 媒体 ---- */
  image: Image,

  /* ---- 导航与结构 ---- */
  'grid-2': Grid2,
  'th-large': ThLarge,
  'chart-line': ChartLine,
  'objects-column': ObjectsColumn,
  sidebar: Sidebar,
  'list-tree': ListTree,
  list: List,
  'align-left': AlignLeft,
  sitemap: Sitemap,
  'share-alt': ShareAlt,
  'arrow-right-arrow-left': ArrowRightArrowLeft,

  /* ---- 方向与折叠 ---- */
  'angle-double-right': AngleDoubleRight,
  'arrow-left': ArrowLeft,
  'arrow-right': ArrowRight,
  'arrow-down-right': ArrowDownRight,
  'angle-double-down': AngleDoubleDown,
  'angle-right': AngleRight,
  'angle-double-up': AngleDoubleUp,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'chevron-down': ChevronDown,
  'chevron-up': ChevronUp,
  'external-link': ExternalLink,
  'sort-alt': SortAlt,
  expand: Expand,
  'ellipsis-h': EllipsisH,

  /* ---- 状态与反馈 ---- */
  check: Check,
  'check-circle': CheckCircle,
  'check-square': CheckSquare,
  'times-circle': TimesCircle,
  'exclamation-circle': ExclamationCircle,
  'exclamation-triangle': ExclamationTriangle,
  'question-circle': QuestionCircle,
  info: Info,
  verified: Verified,
  sparkles:Sparkles,
  lightbulb: Lightbulb,
  ban: Ban,
  shield: Shield,
  'stop-circle': StopCircle,
  spinner: Spinner,

  /* ---- 运行控制 ---- */
  play: Play,
  'play-circle': PlayCircle,
  pause: Pause,
  stop: Stop,
  'power-off': PowerOff,
  refresh: Refresh,
  sync: Sync,
  replay: Replay,
  undo: Undo,
  bolt: Bolt,
  home: Home,
  'wave-pulse': WavePulse,
  gauge: Gauge,
  stopwatch: Stopwatch,
  clock: Clock,
  'calendar-clock': CalendarClock,
  calendar: Calendar,
  camera: Camera,

  /* ---- 文件与内容 ---- */
  file: File,
  paperclip: Paperclip,
  'file-edit': FileEdit,
  'file-plus': FilePlus,
  'file-pdf': FilePdf,
  folder: Folder,
  'folder-open': FolderOpen,
  inbox: Inbox,
  bell: Bell,
  download: Download,
  upload: Upload,
  copy: Copy,
  clipboard: Clipboard,
  trash: Trash,
  pencil: Pencil,
  'pen-line': PenLine,
  eraser: Eraser,
  comment: Comment,

  /* ---- 开发与调试 ---- */
  code: Code,
  server: Server,
  database: Database,
  microchip: Microchip,
  desktop: Desktop,
  globe: Globe,
  lock: Lock,
  cog: Cog,
  'sliders-h': SlidersH,
  palette: Palette,
  box: Box,
  bullseye: Bullseye,
  'eye-dropper': EyeDropper,
  eye: Eye,
  'eye-slash': EyeSlash,

  /* ---- 人与权限 ---- */
  user: User,
  'user-minus': UserMinus,
  send: Send,

  /* ---- 钉住（节点钉住输出，方案 A）---- */
  bookmark: Bookmark,
  'bookmark-fill': BookmarkFill,

  /* ---- 收藏（工作流库星标）---- */
  star: Star,
  'star-fill': StarFill,

  /* ---- 检索与缩放 ---- */
  search: Search,
  'search-plus': SearchPlus,
  'search-minus': SearchMinus,

  /* ---- 窗口控制 ---- */
  'window-maximize': WindowMaximize,
  clone: Clone,

  /* ---- 品牌与其他 ---- */
  ethereum: Ethereum,
  plus: Plus,
  minus: Minus,
  times: Times,
  sun: Sun,
  moon: Moon,
  circle: Circle,

  /* ---- 看板标题图标（数据/业务语义词表，卡片标题可任选其一）---- */
  'chart-bar': ChartBar,
  'chart-pie': ChartPie,
  'chart-scatter': ChartScatter,
  table: Table,
  dollar: Dollar,
  'money-bill': MoneyBill,
  percentage: Percentage,
  'shopping-cart': ShoppingCart,
  users: Users,
  tag: Tag,
  truck: Truck,
  filter: Filter,
  flag: Flag,
  calculator: Calculator,
  wallet: Wallet,
  briefcase: Briefcase,
  megaphone: Megaphone,
  heart: Heart,
  'thumbs-up': ThumbsUp,
  building: Building,
  'list-check': ListCheck,
  wrench: Wrench
} as const

/** 可用的图标名。`UiIcon` 的 name 走这个联合类型，拼错即为编译期错误。 */
export type IconName = keyof typeof ICONS
