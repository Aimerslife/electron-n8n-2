import type { Database } from 'better-sqlite3'
import { dropEntryRoot, dropOutRoot, migrateCustomNodeDef, migrateProjectCanvas, migrateWorkflowGraph } from './expr-migration'

/**
 * 版本化迁移：以 SQLite 内置 `user_version` 作为迁移游标，
 * 每个迁移在独立事务内执行 —— 中途失败可回滚，不会留下半套表结构。
 */
export interface Migration {
  version: number
  name: string
  up: (db: Database) => void
}

/**
 * JSON 列的原地改写：解析 → 变换 → 序列化。
 * 坏数据不阻断迁移（返回 null 表示跳过该行，编辑器读的时候有 safeParse 兜底）。
 */
function rewriteJsonColumn(
  raw: unknown,
  transform: (value: Record<string, unknown>) => void
): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    transform(parsed)
    return JSON.stringify(parsed)
  } catch {
    return null
  }
}

export const migrations: Migration[] = [
  {
    version: 1,
    name: 'init-core-schema',
    up(db) {
      db.exec(`
        -- 项目：可调度、可发布的运行单元
        CREATE TABLE IF NOT EXISTS project (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
          canvas_json TEXT,                 -- DAG 画布（工作流引用 + 连线 + 坐标）
          trigger_type TEXT DEFAULT 'manual',
          cron_expr TEXT, timezone TEXT,
          resource_json TEXT,               -- { maxMemoryMB, maxBrowsers, maxPages }
          status TEXT DEFAULT 'draft',      -- draft | tested | published
          created_at TEXT, updated_at TEXT
        );

        -- 工作流：草稿与发布快照分离，type 区分三类编辑器
        CREATE TABLE IF NOT EXISTS workflow (
          id TEXT PRIMARY KEY, name TEXT NOT NULL,
          type TEXT NOT NULL,               -- page | http | script
          description TEXT, tags_json TEXT,
          draft_json TEXT NOT NULL,         -- 草稿节点图 { nodes, edges }
          target_url TEXT,
          login_mode TEXT DEFAULT 'guest',  -- guest | authed
          credential_id TEXT,
          archived INTEGER DEFAULT 0,
          created_at TEXT, updated_at TEXT
        );

        -- 发布快照：项目引用快照而非草稿，避免源工作流被编辑后行为漂移
        CREATE TABLE IF NOT EXISTS workflow_version (
          id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL,
          version INTEGER NOT NULL, snapshot_json TEXT NOT NULL,
          published_at TEXT,
          UNIQUE(workflow_id, version)
        );

        -- 画布内的工作流实例引用
        CREATE TABLE IF NOT EXISTS project_workflow_ref (
          project_id TEXT, workflow_id TEXT, version_id TEXT,
          node_key TEXT,
          PRIMARY KEY(project_id, node_key)
        );

        -- 凭证：safeStorage 密文，绝不明文落盘
        CREATE TABLE IF NOT EXISTS credential (
          id TEXT PRIMARY KEY, name TEXT, site TEXT,
          encrypted_payload TEXT,
          storage_state_path TEXT,          -- 登录态快照（加密文件）
          created_at TEXT, updated_at TEXT
        );

        -- 运行记录
        CREATE TABLE IF NOT EXISTS run_record (
          id TEXT PRIMARY KEY, project_id TEXT, workflow_id TEXT,
          trigger TEXT,                     -- manual | cron | upstream
          status TEXT,                      -- queued|running|paused|success|failed|stopped
          started_at TEXT, ended_at TEXT, duration_ms INTEGER,
          peak_memory_mb REAL,
          is_test INTEGER DEFAULT 0,
          context_json TEXT,                -- 节点输入/输出快照
          error_json TEXT
        );

        -- 节点级事件流（增长最快，配合保留策略清理）
        CREATE TABLE IF NOT EXISTS run_node_event (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT, node_key TEXT, node_name TEXT,
          event TEXT,                       -- start|success|failed|skipped|log
          status TEXT,
          message TEXT, payload_json TEXT, ts TEXT, duration_ms INTEGER
        );

        -- 数据源（M7）
        CREATE TABLE IF NOT EXISTS data_source (
          id TEXT PRIMARY KEY, name TEXT, type TEXT,
          config_json TEXT, created_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_run_record_status  ON run_record(status, started_at);
        CREATE INDEX IF NOT EXISTS idx_run_record_project ON run_record(project_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_run_record_wf      ON run_record(workflow_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_run_node_event_run ON run_node_event(run_id, ts);
        CREATE INDEX IF NOT EXISTS idx_workflow_updated   ON workflow(archived, updated_at);
        CREATE INDEX IF NOT EXISTS idx_version_workflow   ON workflow_version(workflow_id, version DESC);
      `)
    }
  },
  {
    version: 2,
    name: 'project-last-test-run',
    up(db) {
      // 增量列：项目画布重开后，输出面板据此回填最近一次测试运行的各环节数据。
      // 用 ALTER TABLE 而非重建表 —— 迁移必须是可叠加的，不能动既有数据。
      db.exec(`ALTER TABLE project ADD COLUMN last_test_run_id TEXT`)
    }
  },
  {
    version: 3,
    name: 'project-schedule-state',
    up(db) {
      // 调度状态：下次运行时间（到点由调度器触发）与最近一次按计划触发的时间。
      // 放在 project 表而不是内存里 —— 错过调度检查需要跨启动对比「上次计划执行时间」。
      db.exec(`
        ALTER TABLE project ADD COLUMN next_run_at TEXT;
        ALTER TABLE project ADD COLUMN last_run_at TEXT;
        CREATE INDEX IF NOT EXISTS idx_project_next_run ON project(next_run_at);
      `)
    }
  },
  {
    version: 4,
    name: 'datasource-secret-and-updated',
    up(db) {
      // M7 数据连接器落地：
      //  - secret 存 mysql 密码的 safeStorage 密文（与 credential.encrypted_payload 同策略）；
      //  - updated_at 供管理页排序。
      db.exec(`
        ALTER TABLE data_source ADD COLUMN secret TEXT;
        ALTER TABLE data_source ADD COLUMN updated_at TEXT;
      `)
    }
  },
  {
    version: 5,
    name: 'workflow-environment',
    up(db) {
      // M5 P1：dev / staging / prod 环境变量。整体以 JSON 落一列：
      // 变量表的结构由 shared/env.ts 的 normalizeEnvironment 负责兜底，
      // 未来要加第四个环境不需要再做一次表结构迁移。
      db.exec(`ALTER TABLE workflow ADD COLUMN env_json TEXT`)
    }
  },
  {
    version: 6,
    name: 'run-metric-samples',
    up(db) {
      // M2「运行详情内存曲线」：运行期间每 1.5s 采样一次，随运行记录一起清理。
      // 主键 (run_id, ts) 天然去重，重复采样不会写出两条同一时刻的数据。
      db.exec(`
        CREATE TABLE run_sample (
          run_id        TEXT NOT NULL,
          ts            TEXT NOT NULL,
          cpu           REAL NOT NULL DEFAULT 0,
          memory_mb     INTEGER NOT NULL DEFAULT 0,
          browser_count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (run_id, ts)
        );
        CREATE INDEX idx_run_sample_run ON run_sample (run_id, ts);
      `)
    }
  },
  {
    version: 7,
    name: 'project-retry-and-rate-limit',
    up(db) {
      // M6：项目级失败重试策略（节点未单独配置时生效）与调度触发频率限制。
      // retry_json 存 {count, intervalMs}，由 ProjectRetryPolicy 兜底解析。
      db.exec(`
        ALTER TABLE project ADD COLUMN retry_json TEXT;
        ALTER TABLE project ADD COLUMN min_interval_ms INTEGER NOT NULL DEFAULT 0;
      `)
    }
  },
  {
    version: 8,
    name: 'http-response-cache',
    up(db) {
      // 请求流响应缓存：output_json 存整个节点输出（status/body/headers/cookies/raw + 映射），
      // 命中且未过期时直接返回，不再发请求。expires_at 用毫秒时间戳，便于按时间批量清理。
      db.exec(`
        CREATE TABLE IF NOT EXISTS http_cache (
          key         TEXT PRIMARY KEY,
          method      TEXT NOT NULL,
          url         TEXT NOT NULL,
          status      INTEGER NOT NULL DEFAULT 0,
          output_json TEXT NOT NULL,
          created_at  TEXT NOT NULL,
          expires_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_http_cache_expires ON http_cache(expires_at);
      `)
    }
  },
  {
    version: 9,
    name: 'workflow-folder',
    up(db) {
      // M3「所属目录」：工作流可归到一个自由文本目录下（NULL = 未分类）。
      // 刻意不做独立的 folder 表：目录只是分组标签，重命名应当是「批量改文本」而不是主键迁移。
      db.exec(`
        ALTER TABLE workflow ADD COLUMN folder TEXT;
        CREATE INDEX IF NOT EXISTS idx_workflow_folder ON workflow(folder);
      `)
    }
  },
  {
    version: 10,
    name: 'project-schedule-armed',
    up(db) {
      // 「点击运行后才参与自动调度」：已发布项目配置了 cron 也不会被调度器触发，
      // 直到用户在面板上点击过一次运行（正式运行）点亮该开关。
      // 存量项目统一回到未点亮态，需要手动运行一次后恢复自动调度。
      db.exec(`ALTER TABLE project ADD COLUMN schedule_armed INTEGER NOT NULL DEFAULT 0`)
    }
  },
  {
    version: 11,
    name: 'project-failure-policy',
    up(db) {
      // M6「项目可配置失败处理」：fail-fast = 失败即停（取消其余节点）；
      // continue-independent = 继续执行无依赖分支（v1.0 的固有行为）。
      // 存量项目 NULL → 读取侧回退 continue-independent，行为不变。
      db.exec(`ALTER TABLE project ADD COLUMN failure_policy TEXT`)
    }
  },
  {
    version: 12,
    name: 'custom-nodes',
    up(db) {
      // P2 自定义节点：用户定义的可复用沙盒节点（脚本 + 参数表单）。
      // 定义整体存 JSON —— 结构随版本演进，读取侧以 safeParse 兜底。
      db.exec(`
        CREATE TABLE IF NOT EXISTS custom_node (
          id TEXT PRIMARY KEY,
          def_json TEXT NOT NULL,
          created_at TEXT, updated_at TEXT
        );
      `)
    }
  },
  {
    version: 13,
    name: 'project-popup-policy',
    up(db) {
      // 项目级弹窗策略：自动关闭浮层（升级通知 / 系统错误提示）与自定义关闭选择器。
      // 存量项目 NULL → 读取侧回退「自动关闭 + 无自定义选择器」，与升级前行为一致。
      // v14 起配置入口下放到工作流，此列保留为编排运行的兜底默认。
      db.exec(`ALTER TABLE project ADD COLUMN popup_json TEXT`)
    }
  },
  {
    version: 14,
    name: 'workflow-popup-policy',
    up(db) {
      // 弹窗策略归属挪到工作流：配置入口在页面工作流编辑器，单条工作流测试运行也生效。
      // 存量工作流 NULL → 读取侧回退「自动关闭 + 无自定义选择器」，行为不变。
      db.exec(`ALTER TABLE workflow ADD COLUMN popup_json TEXT`)
    }
  },
  {
    version: 15,
    name: 'credential-auto-login',
    up(db) {
      /**
       * 登录态快照会过期（站点 Cookie 有效期 / 被服务端踢下线），
       * 过期后只有账号密码能救回来。登录页地址与开关跟凭证走：
       * 同一个站点下的多个工作流共用一份登录配置。
       */
      db.exec(`ALTER TABLE credential ADD COLUMN login_url TEXT`)
      // 0 = 关闭（默认）：自动填表登录要显式开启，避免误触站点风控
      db.exec(`ALTER TABLE credential ADD COLUMN auto_login INTEGER NOT NULL DEFAULT 0`)
    }
  },
  {
    version: 16,
    name: 'input-run-reference-swap',
    up(db) {
      /**
       * 引用语义 v2：`input` 从「本节点上游数据」改成「工作流入参（全局，含循环体）」，
       * `run` 从「运行入参」改成「本节点最近的数据」。根名语义整体对调，
       * 存量配置必须逐条改名，否则老工作流会静默取空（undefined 不报错，最难查）。
       * 文本变换见 expr-migration.ts（纯函数，有单测）。
       */
      const rewrite = (raw: unknown, fn: (value: Record<string, unknown>) => void): string | null => {
        if (typeof raw !== 'string' || !raw.trim()) return null
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          if (!parsed || typeof parsed !== 'object') return null
          fn(parsed)
          return JSON.stringify(parsed)
        } catch {
          // 坏数据不阻断迁移：跳过该行，保持原样（编辑器有 safeParse 兜底）
          return null
        }
      }

      const drafts = db.prepare('SELECT id, draft_json AS json FROM workflow').all() as Array<{
        id: string
        json: string
      }>
      const updateDraft = db.prepare('UPDATE workflow SET draft_json = ? WHERE id = ?')
      for (const row of drafts) {
        const next = rewrite(row.json, (graph) => void migrateWorkflowGraph(graph))
        if (next) updateDraft.run(next, row.id)
      }

      const versions = db.prepare('SELECT id, snapshot_json AS json FROM workflow_version').all() as Array<{
        id: string
        json: string
      }>
      const updateVersion = db.prepare('UPDATE workflow_version SET snapshot_json = ? WHERE id = ?')
      for (const row of versions) {
        const next = rewrite(row.json, (graph) => void migrateWorkflowGraph(graph))
        if (next) updateVersion.run(next, row.id)
      }

      const defs = db.prepare('SELECT id, def_json AS json FROM custom_node').all() as Array<{
        id: string
        json: string
      }>
      const updateDef = db.prepare('UPDATE custom_node SET def_json = ? WHERE id = ?')
      for (const row of defs) {
        const next = rewrite(row.json, (def) => void migrateCustomNodeDef(def))
        if (next) updateDef.run(next, row.id)
      }

      const projects = db
        .prepare('SELECT id, canvas_json AS json FROM project WHERE canvas_json IS NOT NULL')
        .all() as Array<{ id: string; json: string }>
      const updateProject = db.prepare('UPDATE project SET canvas_json = ? WHERE id = ?')
      for (const row of projects) {
        const next = rewrite(row.json, (canvas) => void migrateProjectCanvas(canvas))
        if (next) updateProject.run(next, row.id)
      }
    }
  },
  {
    version: 17,
    name: 'input-run-swap-page-scope-only',
    up(db) {
      /**
       * v16 把所有工作流都换成了 page 语义，但新语义只适用于**页面工作流**：
       * 数据加工流（script）与请求流（http）继续沿用 classic（input=最近数据、run=运行入参）。
       * 这里把非页面工作流的草稿/发布快照、以及项目编排画布**换回去**（同一套纯函数，对称可逆）。
       *
       * 自定义节点脚本不在此处回滚：它们是页面工作流里的"数据加工"环节，
       * 归属最近一次页面语义（脚本里的 input 已被换成 run）。
       */
      const swap = (transform: (value: Record<string, unknown>) => void) => {
        const drafts = db
          .prepare("SELECT id, draft_json AS json FROM workflow WHERE type <> 'page'")
          .all() as Array<{ id: string; json: string }>
        const updateDraft = db.prepare('UPDATE workflow SET draft_json = ? WHERE id = ?')
        for (const row of drafts) {
          const next = rewriteJsonColumn(row.json, transform)
          if (next) updateDraft.run(next, row.id)
        }

        const versions = db
          .prepare(
            `SELECT v.id, v.snapshot_json AS json FROM workflow_version v
             JOIN workflow w ON w.id = v.workflow_id
             WHERE w.type <> 'page'`
          )
          .all() as Array<{ id: string; json: string }>
        const updateVersion = db.prepare('UPDATE workflow_version SET snapshot_json = ? WHERE id = ?')
        for (const row of versions) {
          const next = rewriteJsonColumn(row.json, transform)
          if (next) updateVersion.run(next, row.id)
        }
      }

      swap((graph) => void migrateWorkflowGraph(graph))
      // 项目画布的控制节点表达式（items / expression）走 migrateProjectCanvas
      const projects = db
        .prepare('SELECT id, canvas_json AS json FROM project WHERE canvas_json IS NOT NULL')
        .all() as Array<{ id: string; json: string }>
      const updateProject = db.prepare('UPDATE project SET canvas_json = ? WHERE id = ?')
      for (const row of projects) {
        // 上面那轮只处理了 workflow 结构的文本；画布控制节点需要专用迁移（幂等，二次交换即还原）
        const next = rewriteJsonColumn(row.json, (canvas) => void migrateProjectCanvas(canvas))
        if (next) updateProject.run(next, row.id)
      }
    }
  },
  {
    version: 18,
    name: 'unify-ref-semantics',
    up(db) {
      /**
       * 引用语义全局统一（v18 起不再按工作流类型分轨）：所有工作流一律
       * `input` = 工作流入参（全局，含循环体）、`run` = 本节点最近的数据、
       * `$item` = 循环体当前迭代项。v17 把非页面工作流换回了 classic 语义，
       * 这里把同一批数据（非 page 工作流的草稿/快照 + 项目画布）再互换一次，
       * 与页面工作流对齐（同一套纯函数，对称可逆）。
       *
       * 脚本代码里的裸标识符 input ↔ run 由 swapCodeRoots 一并互换（同 v16 口径），
       * 存量数据加工流脚本按旧语义写的引用改名后语义保持不变。
       */
      const swap = (transform: (value: Record<string, unknown>) => void) => {
        const drafts = db
          .prepare("SELECT id, draft_json AS json FROM workflow WHERE type <> 'page'")
          .all() as Array<{ id: string; json: string }>
        const updateDraft = db.prepare('UPDATE workflow SET draft_json = ? WHERE id = ?')
        for (const row of drafts) {
          const next = rewriteJsonColumn(row.json, transform)
          if (next) updateDraft.run(next, row.id)
        }

        const versions = db
          .prepare(
            `SELECT v.id, v.snapshot_json AS json FROM workflow_version v
             JOIN workflow w ON w.id = v.workflow_id
             WHERE w.type <> 'page'`
          )
          .all() as Array<{ id: string; json: string }>
        const updateVersion = db.prepare('UPDATE workflow_version SET snapshot_json = ? WHERE id = ?')
        for (const row of versions) {
          const next = rewriteJsonColumn(row.json, transform)
          if (next) updateVersion.run(next, row.id)
        }
      }

      swap((graph) => void migrateWorkflowGraph(graph))
      // 项目画布的控制节点表达式（items / expression）走 migrateProjectCanvas
      const projects = db
        .prepare('SELECT id, canvas_json AS json FROM project WHERE canvas_json IS NOT NULL')
        .all() as Array<{ id: string; json: string }>
      const updateProject = db.prepare('UPDATE project SET canvas_json = ? WHERE id = ?')
      for (const row of projects) {
        const next = rewriteJsonColumn(row.json, (canvas) => void migrateProjectCanvas(canvas))
        if (next) updateProject.run(next, row.id)
      }
    }
  },
  {
    version: 19,
    name: 'drop-entry-root',
    up(db) {
      /**
       * 删除 `entry` 根（循环入口快照）：循环体内取整份数据统一用 `input`
       * （全局数据：画布顶层 = 循环节点的完整上游输出，工作流内 = 图级入参）。
       * 存量模板 `{{entry.*}}` 统一改写为 `{{input.*}}`，见 expr-migration.ts 的
       * dropEntryRoot（纯函数）。沙盒代码里的裸 entry 标识符无法安全自动改写，
       * 保持原样 —— 运行时会报「entry is not defined」，按行号改成 `input` 即可。
       * 项目画布节点没有模板字段，无需处理。
       */
      const drafts = db.prepare('SELECT id, draft_json AS json FROM workflow').all() as Array<{
        id: string
        json: string
      }>
      const updateDraft = db.prepare('UPDATE workflow SET draft_json = ? WHERE id = ?')
      for (const row of drafts) {
        const next = rewriteJsonColumn(row.json, (graph) => void dropEntryRoot(graph))
        if (next) updateDraft.run(next, row.id)
      }

      const versions = db
        .prepare('SELECT id, snapshot_json AS json FROM workflow_version')
        .all() as Array<{ id: string; json: string }>
      const updateVersion = db.prepare('UPDATE workflow_version SET snapshot_json = ? WHERE id = ?')
      for (const row of versions) {
        const next = rewriteJsonColumn(row.json, (graph) => void dropEntryRoot(graph))
        if (next) updateVersion.run(next, row.id)
      }
    }
  },
  {
    version: 20,
    name: 'drop-out-root',
    up(db) {
      /**
       * 删除 `out` 根（按节点 key 跨节点引用输出）：跨节点取数统一用 `run`
       * 作用域变量 —— 引擎把每个成功节点的输出按「端口键 + 字段铺平」合并进
       * run（同名后写覆盖），本图内任意后续节点（含循环体内）都直接可读。
       * 存量模板 `{{out.<节点key>.<rest>}}` 改写为 `{{run.<rest>}}`，见
       * expr-migration.ts 的 dropOutRoot（纯函数）。项目画布节点没有模板字段，
       * 无需处理。
       */
      const drafts = db.prepare('SELECT id, draft_json AS json FROM workflow').all() as Array<{
        id: string
        json: string
      }>
      const updateDraft = db.prepare('UPDATE workflow SET draft_json = ? WHERE id = ?')
      for (const row of drafts) {
        const next = rewriteJsonColumn(row.json, (graph) => void dropOutRoot(graph))
        if (next) updateDraft.run(next, row.id)
      }

      const versions = db
        .prepare('SELECT id, snapshot_json AS json FROM workflow_version')
        .all() as Array<{ id: string; json: string }>
      const updateVersion = db.prepare('UPDATE workflow_version SET snapshot_json = ? WHERE id = ?')
      for (const row of versions) {
        const next = rewriteJsonColumn(row.json, (graph) => void dropOutRoot(graph))
        if (next) updateVersion.run(next, row.id)
      }
    }
  },
  {
    version: 21,
    name: 'workflow-card-spec',
    up(db) {
      // 工作流卡片（业务说明书）：抽象步骤 + 参考文档，AI 生成工作流后回填修正。
      // 卡片与工作流 1:1，存量工作流 NULL = 没有 AI 卡片，读取侧原样透传。
      db.exec(`ALTER TABLE workflow ADD COLUMN card_json TEXT`)
    }
  },
  {
    version: 22,
    name: 'ai-chat-sessions',
    up(db) {
      // AI 聊天会话（历史任务）从 localStorage 迁到 SQLite：随工作区走、容量不受限。
      // turns 由渲染层序列化后原样落库，主进程不感知轮次结构；
      // 列表查询走瘦列（单会话 JSON 可达 MB 级，列表页不需要正文）。
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_session (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0,
          turns_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE INDEX IF NOT EXISTS idx_ai_session_updated ON ai_session(updated_at DESC);
      `)
    }
  },
  {
    version: 23,
    name: 'run-record-started-index',
    up(db) {
      // started_at 前导索引：日志中心「全部状态」页的 ORDER BY started_at DESC
      // 之前无索引可用（已有索引均为 (条件列, started_at) 复合，缺前导时
      // SQLite 无法用于全局排序），导致全表排序；仪表盘逐日统计、运行统计、
      // prune 按天清理的 started_at 范围扫描同样受益。纯新增索引，写入开销可忽略。
      db.exec(`CREATE INDEX IF NOT EXISTS idx_run_record_started ON run_record(started_at)`)
    }
  },
  {
    version: 24,
    name: 'datasource-last-test',
    up(db) {
      // 数据源健康徽标：最近一次连接测试结果（时间/成败/消息/延迟）。
      // 放在 data_source 表上而非内存——列表页要跨启动展示「上次测试」状态。
      db.exec(`
        ALTER TABLE data_source ADD COLUMN last_test_at TEXT;
        ALTER TABLE data_source ADD COLUMN last_test_ok INTEGER;
        ALTER TABLE data_source ADD COLUMN last_test_message TEXT;
        ALTER TABLE data_source ADD COLUMN last_test_latency_ms INTEGER;
      `)
    }
  },
  {
    version: 25,
    name: 'dashboard-table',
    up(db) {
      // M8 数据看板：看板 = 一份 layout_json（卡片数组 + 每卡取数/绑定/样式），
      // 渲染器与配置器（含未来的 AI 配置器）都只读写这份契约。
      db.exec(`
        CREATE TABLE IF NOT EXISTS dashboard (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          layout_json TEXT NOT NULL,      -- DashboardLayout：{ widgets: [...] }
          refresh_sec INTEGER DEFAULT 0,  -- 自动刷新秒数；0 = 不刷新
          created_at TEXT,
          updated_at TEXT
        );
      `)
    }
  },
  {
    version: 26,
    name: 'report-tables',
    up(db) {
      // M9 AI 数据分析报告：定义（配置态）+ 运行留档（每次生成一条，含 markdown 与推送结果）。
      // 运行留档是核心资产：跨期对比（环比）、失败排查、推送审计全靠它。
      db.exec(`
        CREATE TABLE IF NOT EXISTS report (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          sections_json TEXT NOT NULL,     -- ReportSection[]：与看板卡片同构的取数定义
          narration TEXT DEFAULT 'insight',-- insight=AI 叙述 / template=固定句式
          prompt_hint TEXT,
          channels_json TEXT NOT NULL,     -- { webhookUrl?, email? }
          cron_expr TEXT,
          schedule_armed INTEGER DEFAULT 0,
          next_run_at TEXT,
          last_run_at TEXT,
          created_at TEXT,
          updated_at TEXT
        );
        CREATE TABLE IF NOT EXISTS report_run (
          id TEXT PRIMARY KEY,
          report_id TEXT NOT NULL,
          report_name TEXT NOT NULL,
          trigger_kind TEXT NOT NULL,      -- manual / cron
          started_at TEXT NOT NULL,
          status TEXT NOT NULL,            -- success / failed
          narration_level TEXT NOT NULL,   -- insight / template（AI 失败降级后为 template）
          insight_json TEXT,
          sections_json TEXT NOT NULL,
          markdown TEXT NOT NULL,
          data_hash TEXT,
          pushes_json TEXT,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_report_run_report ON report_run(report_id, started_at DESC);
      `)
    }
  },
  {
    version: 27,
    name: 'report-doc-table',
    up(db) {
      // 结构化数据叙事报告（P1）：文档 = 一份 doc_json（theme + sections/blocks），
      // 块级数据绑定复用看板 WidgetQuery/WidgetBind 契约，渲染器按 blocks 排版。
      db.exec(`
        CREATE TABLE IF NOT EXISTS report_doc (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          doc_json TEXT NOT NULL,        -- ReportDoc：{ theme, sections: [...] }
          created_at TEXT,
          updated_at TEXT
        );
      `)
    }
  },
  {
    version: 28,
    name: 'report-doc-merge-m9',
    up(db) {
      // M9 报告并入叙事报告：report_doc 补推送/调度列 + 推送留档表；
      // 存量 M9 report 定义自动转换（每段 → 一章 table 块），调度/渠道原样迁移，
      // AI 叙述无法静态迁移（置空，用户重新生成），转换后 M9 表保留不再读写（历史留档就地）。
      db.exec(`
        ALTER TABLE report_doc ADD COLUMN channels_json TEXT;
        ALTER TABLE report_doc ADD COLUMN cron_expr TEXT;
        ALTER TABLE report_doc ADD COLUMN schedule_armed INTEGER DEFAULT 0;
        ALTER TABLE report_doc ADD COLUMN next_run_at TEXT;
        ALTER TABLE report_doc ADD COLUMN last_run_at TEXT;
        CREATE TABLE IF NOT EXISTS reportdoc_run (
          id TEXT PRIMARY KEY,
          report_doc_id TEXT NOT NULL,
          report_doc_name TEXT NOT NULL,
          trigger_kind TEXT NOT NULL,      -- manual / cron
          started_at TEXT NOT NULL,
          status TEXT NOT NULL,            -- success / failed
          narration_level TEXT NOT NULL,   -- ai / template
          sections_json TEXT NOT NULL,     -- Array<{ title, conclusions[] }>
          markdown TEXT NOT NULL,
          data_hash TEXT,
          pushes_json TEXT,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_reportdoc_run_doc ON reportdoc_run(report_doc_id, started_at DESC);
      `)
      // ---- M9 存量转换（纯 SQLite 方言：json_each 展开段 → 拼装 ReportDoc JSON）----
      // 每段 {title, query, bind} → 一章 {title, conclusions:[], blocks:[table 块]}。
      db.exec(`
        INSERT INTO report_doc (id, name, doc_json, created_at, updated_at, channels_json, cron_expr, schedule_armed, next_run_at, last_run_at)
        SELECT
          'rdoc_' || substr(r.id, 1, 12),
          r.name,
          json_object(
            'theme', json('{}'),
            'sections', (
              SELECT json_group_array(
                json_object(
                  'title', json_extract(rc.value, '$.title'),
                  'conclusions', json_array(),
                  'blocks', json_array(json_object(
                    'kind', 'table',
                    'query', json_extract(rc.value, '$.query'),
                    'bind', json_extract(rc.value, '$.bind')
                  ))
                )
              )
              FROM json_each(r.sections_json) rc
            )
          ),
          r.created_at,
          r.updated_at,
          r.channels_json,
          r.cron_expr,
          COALESCE(r.schedule_armed, 0),
          r.next_run_at,
          r.last_run_at
        FROM report r
        WHERE NOT EXISTS (
          SELECT 1 FROM report_doc d WHERE d.id = 'rdoc_' || substr(r.id, 1, 12)
        )
      `)
    }
  }
]

export function runMigrations(db: Database): void {
  const current = db.pragma('user_version', { simple: true }) as number
  const pending = migrations.filter((m) => m.version > current)
  if (pending.length === 0) return

  for (const migration of pending) {
    const apply = db.transaction(() => {
      migration.up(db)
      db.pragma(`user_version = ${migration.version}`)
    })
    apply()
  }
}
