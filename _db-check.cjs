const Database = require('better-sqlite3')
const path = require('node:path')
const dbPath = path.join(process.env.USERPROFILE, 'Documents', 'FlowPilot', 'flowpilot.db')
const db = new Database(dbPath, { readonly: true, fileMustExist: true })

const rows = db
  .prepare(
    `SELECT r.id, r.project_id, r.workflow_id, r.trigger, r.status, r.started_at, r.duration_ms,
            p.name AS project_name, w.name AS workflow_name
       FROM run_record r
       LEFT JOIN project p ON p.id = r.project_id
       LEFT JOIN workflow w ON w.id = r.workflow_id
      ORDER BY r.started_at DESC LIMIT 10`
  )
  .all()
console.log(JSON.stringify(rows, null, 2))
db.close()
