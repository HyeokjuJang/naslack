import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { config } from '../config'
import { schemaV1, schemaV2, schemaV3, schemaV4, schemaV5, schemaV6, schemaV7, schemaV8, schemaV9, schemaV10, schemaV11, schemaV12 } from './schema'

export const db = new Database(config.dbPath)
db.pragma('journal_mode = WAL')
db.pragma('synchronous = NORMAL')
db.pragma('foreign_keys = OFF')
db.pragma('busy_timeout = 5000')
sqliteVec.load(db)

/** 순서대로 적용되는 마이그레이션. index+1 이 user_version 이 된다. */
const migrations: string[] = [schemaV1, schemaV2, schemaV3, schemaV4, schemaV5, schemaV6, schemaV7, schemaV8, schemaV9, schemaV10, schemaV11, schemaV12]

function migrate() {
  const current = db.pragma('user_version', { simple: true }) as number
  for (let v = current; v < migrations.length; v++) {
    db.transaction(() => {
      db.exec(migrations[v])
      db.pragma(`user_version = ${v + 1}`)
    })()
  }
}
migrate()

type Params = unknown[] | Record<string, unknown>
const cache = new Map<string, Database.Statement>()
function stmt(sql: string) {
  let s = cache.get(sql)
  if (!s) {
    s = db.prepare(sql)
    cache.set(sql, s)
  }
  return s
}
function bind(s: Database.Statement, p?: Params) {
  return p === undefined ? [] : Array.isArray(p) ? p : [p]
}

/** 얇은 쿼리 헬퍼 */
export const q = {
  get<T = any>(sql: string, p?: Params): T | undefined {
    const s = stmt(sql)
    return s.get(...bind(s, p)) as T | undefined
  },
  all<T = any>(sql: string, p?: Params): T[] {
    const s = stmt(sql)
    return s.all(...bind(s, p)) as T[]
  },
  run(sql: string, p?: Params) {
    const s = stmt(sql)
    return s.run(...bind(s, p))
  },
  tx<T>(fn: () => T): T {
    return db.transaction(fn)()
  },
}

/** INSERT 헬퍼: 객체 키 → 컬럼 */
export function insert(table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row).filter((k) => row[k] !== undefined)
  const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map((k) => '@' + k).join(',')})`
  const obj: Record<string, unknown> = {}
  for (const k of keys) obj[k] = normalize(row[k])
  return q.run(sql, obj)
}

/** UPDATE 헬퍼: 허용된 키만 반영 */
export function update(table: string, where: Record<string, unknown>, patch: Record<string, unknown>) {
  const keys = Object.keys(patch).filter((k) => patch[k] !== undefined)
  if (!keys.length) return
  const wk = Object.keys(where)
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k}=@s_${k}`).join(',')} WHERE ${wk.map((k) => `${k}=@w_${k}`).join(' AND ')}`
  const obj: Record<string, unknown> = {}
  for (const k of keys) obj['s_' + k] = normalize(patch[k])
  for (const k of wk) obj['w_' + k] = normalize(where[k])
  return q.run(sql, obj)
}

function normalize(v: unknown) {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v !== null && typeof v === 'object' && !(v instanceof Buffer) && !ArrayBuffer.isView(v)) return JSON.stringify(v)
  return v
}

export function parseJSON<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback
  try {
    return JSON.parse(s) as T
  } catch {
    return fallback
  }
}

// ───────── 설정 ─────────
export function getSetting<T>(key: string, fallback: T): T {
  const row = q.get<{ value: string }>('SELECT value FROM settings WHERE key=?', [key])
  return row ? parseJSON<T>(row.value, fallback) : fallback
}
export function setSetting(key: string, value: unknown) {
  q.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [
    key,
    JSON.stringify(value),
  ])
}

// ───────── 벡터 테이블 (차원 수는 설정에 따라 결정) ─────────
export function vecDims(): number {
  const row = q.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='chunks_vec'")
  const m = row?.sql.match(/float\[(\d+)\]/)
  return m ? Number(m[1]) : 0
}

/** 모달리티(text/image/audio)별로 나눠 KNN 을 돌릴 수 있도록 partition key 를 둔다 */
function vecHasModality() {
  return /partition key/i.test(q.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='chunks_vec'")?.sql ?? '')
}

/** 임베딩 차원이나 테이블 구조가 바뀌면 벡터 테이블을 새로 만들고 true 를 돌려준다 (전체 재색인 필요). */
export function ensureVecTable(dims: number): boolean {
  const cur = vecDims()
  if (cur === dims && vecHasModality()) return false
  q.tx(() => {
    db.exec('DROP TABLE IF EXISTS chunks_vec')
    db.exec(`CREATE VIRTUAL TABLE chunks_vec USING vec0(modality text partition key, embedding float[${dims}] distance_metric=cosine)`)
    db.exec('UPDATE chunks SET embedded=0')
  })
  return cur !== 0
}
// 예전 구조(모달리티 구분 없음)의 벡터 테이블은 시작할 때 바꿔 둔다. 벡터는 모델이 연결되면 다시 채운다.
if (vecDims() && !vecHasModality()) ensureVecTable(vecDims())
