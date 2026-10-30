/**
 * PrimeVue 主题预设 —— Aura 设计语言的运行时映射。
 *
 * 分工：
 *  1. design/tokens.css 是「我们自己的 CSS 变量」的唯一真源（视图与自研原子组件读它）。
 *  2. 本文件把 Aura 的语义映射进 PrimeVue 的 design token 体系，让 PrimeVue 组件
 *     （Dialog / Select / DataTable / ToggleSwitch / Toast / Menu / Paginator …）
 *     自动获得同一套色板、圆角与焦点环 —— 两条体系不会互相打架。
 *
 * 关键映射（对应 DESIGN.md）：
 *  - primary 色阶 = slate 全阶：PrimeVue 所有「主色」形态（主按钮、选中态、分页激活、
 *    进度填充）都落到 Ink 族，chrome 里不会混进任何品牌色。
 *    亮色下激活/文字统一取 800（#1e293b 深灰）降低黑色凸显（用户要求），暗色反转不变。
 *  - borderRadius 的 md/lg/xl 分别落 8/12/16px，一处改完全局圆角阶梯对齐。
 *  - 暗色不是「换色」而是「反转表面逻辑」：面板转 ink 族，主按钮转白底深字。
 */
import { definePreset } from '@primeuix/themes'
import Aura from '@primeuix/themes/aura'

/** Ink 色阶（= Tailwind slate，950 即 #020617，与 DESIGN.md 的 Ink Black 完全一致） */
const ink = {
  50: '#f8fafc',
  100: '#f1f5f9',
  200: '#e2e8f0',
  300: '#cbd5e1',
  400: '#94a3b8',
  500: '#64748b',
  600: '#475569',
  700: '#334155',
  800: '#1e293b',
  900: '#0f172a',
  950: '#020617'
} as const

/** 表面色阶：与 ink 同阶，靠「引用哪一档」区分明暗，避免维护两套色板 */
const surface = { 0: '#ffffff', ...ink } as const

/** 状态三件套（Aura 成对约定：tint 作底 / text 作字 / 主色作点与线） */
const state = {
  light: {
    /* 亮色降凸显：Ink 激活/文字整体从 950（#020617 纯黑）降到 700（#334155 深灰），
       与 tokens.css 的 --surface-inverse / --text-primary 同步；边框走语义变量 */
    primary: { color: ink[700], contrastColor: '#ffffff', hoverColor: ink[600], activeColor: ink[700] },
    highlight: {
      background: 'var(--surface-chip)',
      focusBackground: 'var(--surface-chip)',
      color: ink[700],
      focusColor: ink[700]
    },
    formField: {
      background: '#ffffff',
      disabledBackground: ink[100],
      filledBackground: ink[50],
      filledHoverBackground: ink[50],
      filledFocusBackground: ink[50],
      borderColor: 'var(--border-default)',
      hoverBorderColor: 'var(--border-strong)',
      focusBorderColor: ink[400],
      invalidBorderColor: '#ef4444',
      color: ink[600],
      disabledColor: ink[400],
      placeholderColor: ink[400],
      invalidPlaceholderColor: '#ef4444',
      floatLabelColor: ink[500],
      floatLabelFocusColor: ink[500],
      floatLabelActiveColor: ink[500],
      floatLabelInvalidColor: '#ef4444',
      iconColor: ink[400],
      shadow: 'none'
    },
    text: { color: ink[700], hoverColor: ink[700], mutedColor: ink[500], hoverMutedColor: ink[600] },
    content: {
      background: '#ffffff',
      hoverBackground: ink[50],
      borderColor: 'var(--border-default)',
      color: ink[600],
      hoverColor: ink[700]
    },
    overlay: {
      /* 浮层背景随主题走：彩色主题（sunset/ocean/…）的 app 表面带主题色，
         下拉/弹出层不再是一成不变的纯白；亮色下 --surface-app 仍是纯白，外观不变 */
      select: { background: 'var(--surface-app)', borderColor: 'var(--border-default)', color: ink[600] },
      popover: { background: 'var(--surface-app)', borderColor: 'var(--border-default)', color: ink[600] },
      modal: { background: 'var(--surface-panel)', borderColor: 'var(--border-default)', color: ink[600] }
    },
    list: {
      option: {
        focusBackground: 'var(--surface-chip)',
        selectedBackground: 'var(--surface-selected)',
        selectedFocusBackground: 'var(--surface-selected)',
        color: ink[600],
        focusColor: ink[700],
        selectedColor: ink[700],
        selectedFocusColor: ink[700],
        icon: { color: ink[400], focusColor: ink[400] }
      },
      optionGroup: { background: 'transparent', color: ink[400] }
    },
    navigation: {
      item: {
        focusBackground: ink[50],
        activeBackground: ink[100],
        color: ink[600],
        focusColor: ink[700],
        activeColor: ink[700],
        icon: { color: ink[500], focusColor: ink[500], activeColor: ink[700] }
      },
      submenuLabel: { background: 'transparent', color: ink[400] },
      submenuIcon: { color: ink[400], focusColor: ink[400], activeColor: ink[700] }
    },
    /* 遮罩：墨色半透明（不是纯黑），走语义变量随主题调淡 */
    mask: { background: 'var(--surface-scrim)', color: ink[700] }
  },
  dark: {
    /* 暗色反转：主色变白底深字，Ink 依然是「激活信号」 */
    primary: { color: '#ffffff', contrastColor: ink[950], hoverColor: ink[100], activeColor: ink[200] },
    highlight: {
      background: 'rgba(248,250,252,0.10)',
      focusBackground: 'rgba(248,250,252,0.14)',
      color: '#f8fafc',
      focusColor: '#ffffff'
    },
    formField: {
      background: ink[900],
      disabledBackground: ink[800],
      filledBackground: ink[900],
      filledHoverBackground: ink[800],
      filledFocusBackground: ink[800],
      borderColor: 'rgba(248,250,252,0.10)',
      hoverBorderColor: 'rgba(248,250,252,0.18)',
      focusBorderColor: ink[500],
      invalidBorderColor: '#f87171',
      color: '#cbd5e1',
      disabledColor: ink[500],
      placeholderColor: ink[500],
      invalidPlaceholderColor: '#fca5a5',
      floatLabelColor: ink[400],
      floatLabelFocusColor: ink[400],
      floatLabelActiveColor: ink[400],
      floatLabelInvalidColor: '#fca5a5',
      iconColor: ink[400],
      shadow: 'none'
    },
    text: { color: '#f8fafc', hoverColor: '#ffffff', mutedColor: ink[400], hoverMutedColor: ink[300] },
    content: {
      background: ink[950],
      hoverBackground: ink[900],
      borderColor: 'rgba(248,250,252,0.10)',
      color: '#cbd5e1',
      hoverColor: '#f8fafc'
    },
    overlay: {
      select: { background: ink[900], borderColor: 'rgba(248,250,252,0.10)', color: '#cbd5e1' },
      popover: { background: ink[900], borderColor: 'rgba(248,250,252,0.10)', color: '#cbd5e1' },
      modal: { background: ink[950], borderColor: 'rgba(248,250,252,0.10)', color: '#cbd5e1' }
    },
    list: {
      option: {
        focusBackground: ink[800],
        selectedBackground: ink[800],
        selectedFocusBackground: ink[700],
        color: '#cbd5e1',
        focusColor: '#f8fafc',
        selectedColor: '#f8fafc',
        selectedFocusColor: '#ffffff',
        icon: { color: ink[400], focusColor: ink[400] }
      },
      optionGroup: { background: 'transparent', color: ink[500] }
    },
    navigation: {
      item: {
        focusBackground: ink[900],
        activeBackground: ink[800],
        color: '#cbd5e1',
        focusColor: '#f8fafc',
        activeColor: '#ffffff',
        icon: { color: ink[400], focusColor: ink[400], activeColor: '#ffffff' }
      },
      submenuLabel: { background: 'transparent', color: ink[500] },
      submenuIcon: { color: ink[400], focusColor: ink[400], activeColor: '#ffffff' }
    },
    mask: { background: 'rgba(2,6,23,0.72)', color: ink[300] }
  }
}

export const AuraPreset = definePreset(Aura, {
  /**
   * primitive 是「原始值层」：组件 token 通过 {border.radius.md} 之类引用它，
   * 因此在这里钉住圆角阶梯，全局的输入框 / 按钮 / 浮层圆角会一次性对齐 Aura。
   */
  primitive: {
    borderRadius: {
      none: '0',
      xs: '4px',
      sm: '6px',
      md: '8px',
      lg: '12px',
      xl: '16px'
    }
  },
  semantic: {
    primary: ink,
    transitionDuration: '120ms',
    disabledOpacity: '0.5',
    iconSize: '14px',
    anchorGutter: '2px',
    /* 焦点环：Aura = 1px #94a3b8 描边 + 3px 柔和外环（不是反色内嵌环） */
    focusRing: {
      width: '1px',
      style: 'solid',
      color: 'var(--ring-border)',
      offset: '0',
      shadow: '0 0 0 3px var(--ring-color)'
    },
    formField: {
      /* 控件字号由 tokens.css 统一给出：与自研的 UiInput 保持一致（原先走 1rem = 16px，比输入框大一号） */
      fontSize: 'var(--fs-control)',
      paddingX: '10px',
      paddingY: '6px',
      borderRadius: '8px',
      sm: { fontSize: 'var(--fs-control-sm)', paddingX: '8px', paddingY: '3px' },
      lg: { fontSize: '13px', paddingX: '12px', paddingY: '8px' },
      transitionDuration: '120ms'
    },
    list: {
      padding: '4px',
      gap: '2px',
      header: { padding: '6px 8px' },
      option: { padding: '6px 8px', borderRadius: '6px' },
      optionGroup: { padding: '6px 8px', fontWeight: '600' }
    },
    content: { borderRadius: '12px' },
    mask: { transitionDuration: '180ms' },
    navigation: {
      list: { padding: '4px', gap: '2px' },
      item: { padding: '6px 8px', borderRadius: '8px', gap: '6px' },
      submenuLabel: { padding: '6px 8px', fontWeight: '600' },
      submenuIcon: { size: '12px' }
    },
    overlay: {
      select: { borderRadius: '8px', shadow: 'var(--shadow-2)' },
      popover: { borderRadius: '12px', padding: '16px', shadow: 'var(--shadow-float)' },
      modal: { borderRadius: '16px', padding: '20px', shadow: 'var(--shadow-float)' },
      navigation: { shadow: 'var(--shadow-2)' }
    },
    colorScheme: {
      light: { surface, ...state.light },
      dark: { surface, ...state.dark }
    }
  },
  components: {
    button: {
      root: {
        /* 按钮圆角与 tokens.css 的 --r-btn 同档：12px */
        borderRadius: '12px',
        roundedBorderRadius: '999px',
        fontSize: 'var(--fs-control-sm)',
        gap: '6px',
        paddingX: '12px',
        paddingY: '5px',
        iconOnlyWidth: '28px',
        label: { fontWeight: '600' },
        badgeSize: '0.8rem',
        transitionDuration: '120ms',
        sm: { fontSize: 'var(--fs-control-sm)', paddingX: '8px', paddingY: '3px', iconOnlyWidth: '24px' },
        lg: { fontSize: 'var(--fs-control)', paddingX: '14px', paddingY: '7px', iconOnlyWidth: '32px' }
      },
      colorScheme: {
        light: {
          root: {
            primary: {
              /* 明亮主题：与 UiBadge 同一套主色语言——Ink 深灰底 + 白字（--surface-inverse），
                 与次要按钮（白底描边）拉开层级；不用硬编码色值，深浅主题各自反转为对应变量 */
              background: 'var(--surface-inverse)',
              hoverBackground: 'var(--surface-inverse-hover)',
              activeBackground: 'var(--surface-inverse-active)',
              borderColor: 'var(--surface-inverse)',
              hoverBorderColor: 'var(--surface-inverse-hover)',
              activeBorderColor: 'var(--surface-inverse-active)',
              color: '#ffffff',
              hoverColor: '#ffffff',
              activeColor: '#ffffff',
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            },
            /* Neutral Gray：与主按钮并排时的「常规确认」动作 */
            secondary: {
              background: 'var(--fill-neutral)',
              hoverBackground: 'var(--fill-neutral-hover)',
              activeBackground: 'var(--fill-neutral)',
              borderColor: 'var(--fill-neutral)',
              hoverBorderColor: 'var(--fill-neutral-hover)',
              activeBorderColor: 'var(--fill-neutral)',
              color: '#ffffff',
              hoverColor: '#ffffff',
              activeColor: '#ffffff',
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            },
            success: {
              background: 'var(--state-success)',
              hoverBackground: 'var(--state-success-text)',
              activeBackground: 'var(--state-success)',
              borderColor: 'var(--state-success)',
              hoverBorderColor: 'var(--state-success-text)',
              activeBorderColor: 'var(--state-success)',
              color: '#ffffff',
              hoverColor: '#ffffff',
              activeColor: '#ffffff',
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            },
            warn: {
              background: 'var(--state-warning)',
              hoverBackground: 'var(--state-warning-text)',
              activeBackground: 'var(--state-warning)',
              borderColor: 'var(--state-warning)',
              hoverBorderColor: 'var(--state-warning-text)',
              activeBorderColor: 'var(--state-warning)',
              color: '#ffffff',
              hoverColor: '#ffffff',
              activeColor: '#ffffff',
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            },
            danger: {
              background: 'var(--state-danger)',
              hoverBackground: 'var(--state-danger-text)',
              activeBackground: 'var(--state-danger)',
              borderColor: 'var(--state-danger)',
              hoverBorderColor: 'var(--state-danger-text)',
              activeBorderColor: 'var(--state-danger)',
              color: '#ffffff',
              hoverColor: '#ffffff',
              activeColor: '#ffffff',
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            }
          },
          /* White Outline：默认的次级动作。白底 + hairline，hover 抬到 #f8fafc */
          outlined: {
            primary: {
              hoverBackground: 'var(--surface-hover)',
              activeBackground: 'var(--surface-chip)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-body)'
            },
            secondary: {
              hoverBackground: 'var(--surface-hover)',
              activeBackground: 'var(--surface-chip)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-body)'
            },
            danger: {
              hoverBackground: 'var(--state-danger-tint)',
              activeBackground: 'var(--state-danger-tint)',
              borderColor: 'var(--border-default)',
              color: 'var(--state-danger-text)'
            },
            contrast: {
              hoverBackground: 'var(--surface-hover)',
              activeBackground: 'var(--surface-chip)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-body)'
            },
            plain: {
              hoverBackground: 'var(--surface-hover)',
              activeBackground: 'var(--surface-chip)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-body)'
            }
          },
          /* Ghost：图标按钮与工具栏动作 */
          text: {
            primary: { hoverBackground: 'var(--surface-chip)', activeBackground: 'var(--surface-selected)', color: 'var(--text-body)' },
            secondary: { hoverBackground: 'var(--surface-chip)', activeBackground: 'var(--surface-selected)', color: 'var(--text-body)' },
            contrast: { hoverBackground: 'var(--surface-chip)', activeBackground: 'var(--surface-selected)', color: 'var(--text-body)' },
            plain: { hoverBackground: 'var(--surface-chip)', activeBackground: 'var(--surface-selected)', color: 'var(--text-body)' },
            danger: { hoverBackground: 'var(--state-danger-tint)', activeBackground: 'var(--state-danger-tint)', color: 'var(--state-danger-text)' }
          },
          link: { color: 'var(--text-primary)', hoverColor: 'var(--text-primary)', activeColor: 'var(--text-primary)' }
        },
        dark: {
          root: {
            primary: {
              background: '#ffffff',
              hoverBackground: ink[100],
              activeBackground: ink[200],
              borderColor: '#ffffff',
              hoverBorderColor: ink[100],
              activeBorderColor: ink[200],
              color: ink[950],
              hoverColor: ink[950],
              activeColor: ink[950],
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            },
            secondary: {
              background: 'var(--fill-neutral)',
              hoverBackground: 'var(--fill-neutral-hover)',
              activeBackground: 'var(--fill-neutral)',
              borderColor: 'var(--fill-neutral)',
              hoverBorderColor: 'var(--fill-neutral-hover)',
              activeBorderColor: 'var(--fill-neutral)',
              color: '#ffffff',
              hoverColor: '#ffffff',
              activeColor: '#ffffff',
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            },
            success: {
              background: 'var(--state-success)',
              hoverBackground: 'var(--state-success-text)',
              activeBackground: 'var(--state-success)',
              borderColor: 'var(--state-success)',
              hoverBorderColor: 'var(--state-success-text)',
              activeBorderColor: 'var(--state-success)',
              color: ink[950],
              hoverColor: ink[950],
              activeColor: ink[950],
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            },
            warn: {
              background: 'var(--state-warning)',
              hoverBackground: 'var(--state-warning-text)',
              activeBackground: 'var(--state-warning)',
              borderColor: 'var(--state-warning)',
              hoverBorderColor: 'var(--state-warning-text)',
              activeBorderColor: 'var(--state-warning)',
              color: ink[950],
              hoverColor: ink[950],
              activeColor: ink[950],
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            },
            danger: {
              background: 'var(--state-danger)',
              hoverBackground: 'var(--state-danger-text)',
              activeBackground: 'var(--state-danger)',
              borderColor: 'var(--state-danger)',
              hoverBorderColor: 'var(--state-danger-text)',
              activeBorderColor: 'var(--state-danger)',
              color: ink[950],
              hoverColor: ink[950],
              activeColor: ink[950],
              focusRing: { color: 'var(--ring-border)', shadow: '0 0 0 3px var(--ring-color)' }
            }
          },
          outlined: {
            primary: {
              hoverBackground: 'var(--surface-hover)',
              activeBackground: 'var(--surface-selected)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-body)'
            },
            secondary: {
              hoverBackground: 'var(--surface-hover)',
              activeBackground: 'var(--surface-selected)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-body)'
            },
            danger: {
              hoverBackground: 'var(--state-danger-tint)',
              activeBackground: 'var(--state-danger-tint)',
              borderColor: 'var(--border-default)',
              color: 'var(--state-danger-text)'
            },
            contrast: {
              hoverBackground: 'var(--surface-hover)',
              activeBackground: 'var(--surface-selected)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-body)'
            },
            plain: {
              hoverBackground: 'var(--surface-hover)',
              activeBackground: 'var(--surface-selected)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-body)'
            }
          },
          text: {
            primary: { hoverBackground: 'var(--surface-chip)', activeBackground: 'var(--surface-selected)', color: 'var(--text-body)' },
            secondary: { hoverBackground: 'var(--surface-chip)', activeBackground: 'var(--surface-selected)', color: 'var(--text-body)' },
            contrast: { hoverBackground: 'var(--surface-chip)', activeBackground: 'var(--surface-selected)', color: 'var(--text-body)' },
            plain: { hoverBackground: 'var(--surface-chip)', activeBackground: 'var(--surface-selected)', color: 'var(--text-body)' },
            danger: { hoverBackground: 'var(--state-danger-tint)', activeBackground: 'var(--state-danger-tint)', color: 'var(--state-danger-text)' }
          },
          link: { color: 'var(--text-primary)', hoverColor: 'var(--text-primary)', activeColor: 'var(--text-primary)' }
        }
      }
    },
    inputtext: {
      root: {
        borderRadius: '8px',
        focusRing: { width: '1px', style: 'solid', offset: '0' }
      }
    },
    textarea: {
      root: { borderRadius: '8px' }
    },
    select: {
      root: { borderRadius: '8px' },
      overlay: { borderRadius: '8px' },
      option: { borderRadius: '6px' },
      optionGroup: { fontWeight: '600' }
    },
    dialog: {
      root: { borderRadius: '16px' },
      header: { padding: '20px 20px 0' },
      title: { fontSize: '16px', fontWeight: '600' },
      content: { padding: '16px 20px 20px' },
      footer: { padding: '0 20px 20px', gap: '8px' }
    },
    toggleswitch: {
      root: {
        width: '32px',
        height: '18px',
        borderRadius: '999px',
        transitionDuration: '120ms',
        slideDuration: '120ms'
      },
      handle: { size: '14px', borderRadius: '999px' },
      colorScheme: {
        light: {
          root: {
            background: 'var(--border-strong)',
            hoverBackground: 'var(--border-strong)',
            checkedBackground: 'var(--surface-inverse)',
            checkedHoverBackground: 'var(--surface-inverse-hover)',
            borderColor: 'transparent',
            hoverBorderColor: 'transparent',
            checkedBorderColor: 'transparent',
            checkedHoverBorderColor: 'transparent',
            invalidBorderColor: '#ef4444'
          },
          handle: {
            background: '#ffffff',
            hoverBackground: '#ffffff',
            checkedBackground: '#ffffff',
            checkedHoverBackground: '#ffffff',
            color: ink[500],
            hoverColor: ink[500],
            checkedColor: ink[500],
            checkedHoverColor: ink[500]
          }
        },
        dark: {
          root: {
            background: ink[700],
            hoverBackground: ink[600],
            checkedBackground: '#ffffff',
            checkedHoverBackground: ink[100],
            borderColor: 'transparent',
            hoverBorderColor: 'transparent',
            checkedBorderColor: 'transparent',
            checkedHoverBorderColor: 'transparent',
            invalidBorderColor: '#f87171'
          },
          handle: {
            background: '#ffffff',
            hoverBackground: '#ffffff',
            checkedBackground: ink[950],
            checkedHoverBackground: ink[950],
            color: ink[500],
            hoverColor: ink[500],
            checkedColor: ink[400],
            checkedHoverColor: ink[400]
          }
        }
      }
    },
    tag: {
      root: { fontSize: '11px', fontWeight: '600', padding: '3px 8px', gap: '4px', borderRadius: '6px' },
      colorScheme: {
        light: {
          primary: { background: 'var(--surface-inverse)', color: '#ffffff' },
          secondary: { background: ink[100], color: ink[600] }
        },
        dark: {
          primary: { background: '#ffffff', color: ink[950] },
          secondary: { background: ink[800], color: '#cbd5e1' }
        }
      }
    },
    toast: {
      root: { width: '340px', borderRadius: '12px' },
      content: { padding: '12px 14px', gap: '10px' },
      text: { gap: '2px' },
      summary: { fontWeight: '600', fontSize: '12px' },
      detail: { fontWeight: '400', fontSize: '11px' }
    },
    paginator: {
      root: { padding: '8px 0', gap: '4px', borderRadius: '0' },
      navButton: { width: '28px', height: '28px', borderRadius: '999px' },
      jumpToPageInput: { maxWidth: '3rem' }
    },
    progressbar: {
      root: { height: '4px', borderRadius: '999px' },
      value: { background: 'var(--surface-inverse)' }
    },
    datatable: {
      headerCell: { padding: '10px 16px' },
      bodyCell: { padding: '12px 16px' },
      colorScheme: {
        light: {
          headerCell: { background: 'transparent', hoverBackground: 'transparent', borderColor: 'var(--border-default)', color: ink[500] },
          row: { background: 'transparent', hoverBackground: ink[50], color: ink[600] },
          bodyCell: { borderColor: 'var(--border-default)' },
          columnTitle: { fontWeight: '500' }
        },
        dark: {
          headerCell: {
            background: 'transparent',
            hoverBackground: 'transparent',
            borderColor: 'rgba(248,250,252,0.10)',
            color: ink[400]
          },
          row: { background: 'transparent', hoverBackground: ink[900], color: '#cbd5e1' },
          bodyCell: { borderColor: 'rgba(248,250,252,0.10)' },
          columnTitle: { fontWeight: '500' }
        }
      }
    },
    tooltip: {
      root: {
        background: 'var(--surface-inverse)',
        color: 'var(--text-inverse)',
        borderRadius: '6px',
        padding: '6px 10px',
        shadow: 'var(--shadow-2)'
      }
    },
    menu: {
      root: { borderRadius: '8px' },
      item: { borderRadius: '6px', padding: '6px 8px', gap: '6px' }
    },
    tieredmenu: {
      root: { borderRadius: '8px' },
      item: { borderRadius: '6px', padding: '6px 8px', gap: '6px' }
    },
    message: {
      root: { borderRadius: '10px' },
      text: { fontSize: '12px' }
    },
    /* ConfirmDialog 的圆角/内边距继承 semantic.overlay.modal，无需单独覆盖 */
    panel: {
      root: { borderRadius: '12px' },
      header: { padding: '16px' },
      title: { fontWeight: '600' },
      content: { padding: '0 16px 16px' }
    },
    card: {
      root: { borderRadius: '12px' },
      body: { padding: '16px' },
      title: { fontWeight: '600' },
      subtitle: { color: 'var(--text-secondary)' }
    },
    avatar: {
      root: { width: '32px', height: '32px', borderRadius: '999px', fontSize: '11px' }
    },
    badge: {
      root: { borderRadius: '999px', fontSize: '11px', minWidth: '18px', height: '18px' }
    },
    breadcrumb: {
      root: { background: 'transparent', padding: '0' },
      separator: { color: 'var(--text-tertiary)' }
    },
    tabs: {
      tablist: { borderWidth: '0', background: 'transparent' },
      tab: { padding: '6px 10px', fontWeight: '500' },
      tabpanel: { background: 'transparent' }
    },
    togglebutton: {
      root: { borderRadius: '8px', padding: '6px 10px', fontWeight: '500' }
    },
    checkbox: {
      root: { borderRadius: '4px', width: '15px', height: '15px' },
      icon: { size: '10px' }
    },
    radiobutton: {
      root: { width: '16px', height: '16px' }
    },
    slider: {
      root: { transitionDuration: '120ms' },
      track: { background: 'var(--border-default)', size: '4px', borderRadius: '999px' },
      range: { background: 'var(--surface-inverse)' },
      handle: { width: '14px', height: '14px', borderRadius: '999px', background: '#ffffff' }
    },
    splitter: {
      root: { background: 'transparent' },
      gutter: { background: 'transparent' }
    },
    tree: {
      root: { background: 'transparent', padding: '0', gap: '2px' },
      nodeToggleButton: { size: '20px', borderRadius: '6px' }
    }
  }
})

/**
 * PrimeVue 全局配置。
 * - darkModeSelector 绑定到我们自己的 data-theme 属性，明暗只由一处控制。
 * - cssLayer 关闭：我们自己的样式不加 layer，若 PrimeVue 另起 layer 会失去优先级，
 *   Aura 皮肤需要对它的组件做定点覆盖。
 *
 * 版本：PrimeVue ~5.0.1 + @primeuix/themes ^3.0.1，授权在 main.ts 里通过
 * registerLicense() 注册（见 design/license.ts）。
 */
export const primevueOptions = {
  ripple: false,
  inputVariant: 'outlined' as const,
  theme: {
    preset: AuraPreset,
    options: {
      darkModeSelector: '[data-theme="dark"]',
      cssLayer: false
    }
  },
  zIndex: {
    modal: 1100,
    overlay: 1000,
    menu: 1000,
    tooltip: 1100
  }
}
