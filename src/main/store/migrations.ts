import type { Database } from 'better-sqlite3'

/**
 * 版本化迁移：以 SQLite 内置 `user_version` 作为迁移游标，
 * 每个迁移在独立事务内执行 —— 中途失败可回滚，不会留下半套表结构。
 */
export interface Migration {
  version: number
  name: string
  up: (db: Database) => void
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
