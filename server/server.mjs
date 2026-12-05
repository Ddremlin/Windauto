// Windauto — сервер синхронизации.
// Node 24: node:http + node:sqlite, фото — файлы на диске. Единственная зависимость — Anthropic SDK
// для распознавания VIN и номера по фото (нужен ANTHROPIC_API_KEY, без него распознавание выключено).
//
// Компании изолированы друг от друга: у каждой своя база и папки с фото и видео — data/orgs/<id>/.
// Общая только база аккаунтов data/accounts.db: компании, пользователи, сессии, одноразовые ссылки из писем.
import Anthropic from '@anthropic-ai/sdk'
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mailFor, sendMail } from './mail.mjs'
import { changedKeys, getField, mergeOrders, sameOrder } from './merge.mjs'
import { sendTelegram, telegramReady } from './telegram.mjs'
import { periodEnd, periodOf, stripe, stripeReady, verifyWebhook } from './stripe.mjs'
import { legalPage, messagePage, pageText, passwordPage, REVIEW_LANGS, reviewPage, reviewText } from './pages.mjs'

const PORT = Number(process.env.PORT ?? 8080)
const DATA = process.env.DATA_DIR ?? './data'
// веб-версия отдаётся с того же адреса, что и API (Caddy, папка web/) — CORS ей не нужен;
// здесь — другие адреса, например http://localhost:5173 для разработки
const ORIGINS = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
// Android-приложение (Capacitor) открывает страницы с https://localhost
ORIGINS.push('https://localhost')
const APP_DIR = join(DATA, 'app')
// адрес сервера в ссылках из писем; без него — из заголовков запроса
const PUBLIC_URL = (process.env.PUBLIC_URL ?? '').replace(/\/+$/, '')
// регистрация новых компаний; REGISTRATION=off — только свои сотрудники
const REGISTRATION = process.env.REGISTRATION !== 'off'
// не больше стольких новых компаний в час с одного адреса
const REGISTER_PER_HOUR = Number(process.env.REGISTER_PER_HOUR ?? 5)
const MAX_JSON = 20 * 1024 * 1024
// запросы без входа и небольшие формы — чтобы гигантским телом нельзя было занять память
const MAX_FORM = 16 * 1024
// сообщений разработчику в час — с одного аккаунта или IP
const SUPPORT_PER_HOUR = Number(process.env.SUPPORT_PER_HOUR) || 10
// отчётов об ошибках в час — с одного аккаунта или IP
const ERRORS_PER_HOUR = 30
// версии у сервера нет — в сводке ошибок показываем, когда выложен server.mjs
const SERVER_VERSION = 'от ' + statSync(import.meta.filename).mtime.toISOString().slice(0, 10)
const MAX_PHOTO = 15 * 1024 * 1024
// круговое видео при приёмке: ~2,5 Мбит/с × 3 мин ≈ 60 МБ, с запасом под видео из галереи
const MAX_VIDEO = 300 * 1024 * 1024
const SESSION_DAYS = 180
// сессия, которой не пользовались столько дней, — недействительна (потерянный телефон)
const SESSION_IDLE_DAYS = Number(process.env.SESSION_IDLE_DAYS ?? 30)
// один заказ: подписи (PNG) и тексты; фото и видео хранятся отдельно — больше не нужно
const MAX_ORDER = 1024 * 1024
// база заказов компании (без фото и видео)
const ORG_DB_MAX = Number(process.env.ORG_DB_MB ?? 500) * 1024 ** 2
// удалённые заказы хранятся в корзине, администратор может их вернуть
const TRASH_DAYS = 30
// сотрудник (не администратор) удаляет не больше стольких заказов в час
const STAFF_DELETES_PER_HOUR = 20
// открытых соединений «живого обновления» на одного пользователя
const MAX_EVENTS_PER_USER = 5
const PASS_MIN = 8
const MAX_RECOGNIZE = 8 * 1024 * 1024
const AI_MODEL = process.env.AI_MODEL || 'claude-opus-5-5'
// распознавание и голос — платные запросы: не больше стольких в сутки на компанию
const AI_PER_DAY = Number(process.env.AI_PER_DAY ?? 500)
// и в месяц — распознавания и голос стоят денег за каждый вызов
const AI_PER_MONTH = Number(process.env.AI_PER_MONTH ?? 500)
// место под фото и видео одной компании
// место под фото и видео компании: Pro и бесплатно
const ORG_QUOTA = Number(process.env.ORG_QUOTA_GB ?? 50) * 1024 ** 3
const FREE_QUOTA = Number(process.env.FREE_QUOTA_GB ?? 1) * 1024 ** 3
// приглашения сотрудникам — письма на чужие адреса: не больше стольких в сутки на компанию
const INVITES_PER_DAY = Number(process.env.INVITES_PER_DAY ?? 20)
// ссылка на отзыв действует 90 дней; ссылок в день на компанию
const REVIEW_DAYS = 90
const REVIEW_LINKS_PER_DAY = Number(process.env.REVIEW_LINKS_PER_DAY ?? 300)
const REVIEW_COMMENT_MAX = 1000
const ai = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null

const log = (...a) => console.log(new Date().toISOString(), ...a)
const now = () => Date.now()
const newId = () => randomBytes(12).toString('base64url')

const ACCOUNTS_SCHEMA = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS orgs (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL,
    blocked INTEGER NOT NULL DEFAULT 0, owner_id TEXT
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL, login TEXT UNIQUE NOT NULL, email TEXT UNIQUE,
    email_verified INTEGER NOT NULL DEFAULT 0, name TEXT NOT NULL DEFAULT '',
    pass TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'staff', disabled INTEGER NOT NULL DEFAULT 0,
    platform INTEGER NOT NULL DEFAULT 0, lang TEXT NOT NULL DEFAULT 'ru', created INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS users_org ON users(org_id);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created INTEGER NOT NULL, last_seen INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tokens (
    hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, first INTEGER NOT NULL);
  -- ссылки «оцените ремонт» для клиентов: в базе только хеш, по нему — компания и заказ
  CREATE TABLE IF NOT EXISTS review_links (
    hash TEXT PRIMARY KEY, org_id TEXT NOT NULL, order_id TEXT NOT NULL, lang TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS review_links_order ON review_links(org_id, order_id);
  -- ошибки приложения и сервера: одинаковые склеиваются по sig, fresh — сколько раз с последней сводки
  CREATE TABLE IF NOT EXISTS client_errors (
    sig TEXT PRIMARY KEY, source TEXT NOT NULL, version TEXT NOT NULL, device TEXT NOT NULL, place TEXT NOT NULL,
    message TEXT NOT NULL, stack TEXT NOT NULL, who TEXT NOT NULL, count INTEGER NOT NULL, fresh INTEGER NOT NULL,
    first INTEGER NOT NULL, last INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS server_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- вызовы ИИ компании по месяцам (2026-11)
  CREATE TABLE IF NOT EXISTS ai_usage (org_id TEXT NOT NULL, month TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (org_id, month));
  CREATE TABLE IF NOT EXISTS stripe_events (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
  -- сессии, закрытые намеренно (сотрудника отключили, пароль сменили, «выйти на других устройствах»):
  -- приложение с таким токеном получает code: revoked и стирает данные компании с устройства
  CREATE TABLE IF NOT EXISTS revoked (token TEXT PRIMARY KEY, at INTEGER NOT NULL);
`

const ORG_SCHEMA = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, data TEXT, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
    rev INTEGER NOT NULL, updated_by TEXT
  );
  CREATE INDEX IF NOT EXISTS orders_rev ON orders(rev);
  CREATE TABLE IF NOT EXISTS shared (
    key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL, rev INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, at INTEGER NOT NULL,
    user_id TEXT, action TEXT NOT NULL, changes TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS history_order ON history(order_id, at);
  -- отзывы клиентов о ремонте: один на заказ, клиент может исправить
  CREATE TABLE IF NOT EXISTS reviews (
    order_id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL, stars INTEGER, comment TEXT NOT NULL DEFAULT '', at INTEGER
  );
`

// --- переход со старой схемы (одна база data/windauto.db на всех) ---
// Всё, что было, становится первой компанией; её администратор — владелец компании и платформы.
function migrateLegacy() {
  const legacy = join(DATA, 'windauto.db')
  if (!existsSync(legacy) || existsSync(join(DATA, 'accounts.db'))) return
  const old = new DatabaseSync(legacy)
  old.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const settings = old.prepare("SELECT data FROM shared WHERE key = 'settings'").get()
  let name = 'Windauto'
  try {
    name = JSON.parse(settings?.data ?? '{}').shopName?.trim() || name
  } catch {
    /* оставляем по умолчанию */
  }
  const orgId = newId()
  const tmp = join(DATA, 'accounts.db.tmp')
  rmSync(tmp, { force: true })
  const acc = new DatabaseSync(tmp)
  acc.exec(ACCOUNTS_SCHEMA)
  const users = old.prepare('SELECT * FROM users ORDER BY created').all()
  const owner = users.find((u) => u.role === 'admin') ?? users[0]
  acc.prepare('INSERT INTO orgs (id, name, created, owner_id) VALUES (?, ?, ?, ?)').run(orgId, name, now(), owner?.id ?? null)
  const addUser = acc.prepare(
    'INSERT INTO users (id, org_id, login, name, pass, role, disabled, email_verified, platform, created) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
  )
  for (const u of users) addUser.run(u.id, orgId, u.login, u.name, u.pass, u.role, u.disabled, u.id === owner?.id ? 1 : 0, u.created)
  // телефоны остаются подключёнными
  const addSession = acc.prepare('INSERT INTO sessions (token, user_id, created, last_seen) VALUES (?, ?, ?, ?)')
  for (const s of old.prepare('SELECT * FROM sessions').all()) addSession.run(s.token, s.user_id, s.created, s.last_seen)
  acc.close()
  old.close()
  const dir = join(DATA, 'orgs', orgId)
  mkdirSync(dir, { recursive: true })
  renameSync(legacy, join(dir, 'org.db'))
  for (const ext of ['-wal', '-shm']) rmSync(legacy + ext, { force: true })
  for (const d of ['photos', 'videos']) if (existsSync(join(DATA, d))) renameSync(join(DATA, d), join(dir, d))
  renameSync(tmp, join(DATA, 'accounts.db'))
  log(`перенос данных: компания «${name}» (${orgId}), пользователей: ${users.length}`)
}

mkdirSync(join(DATA, 'orgs'), { recursive: true })
migrateLegacy()
const db = new DatabaseSync(join(DATA, 'accounts.db'))
db.exec(ACCOUNTS_SCHEMA)
// новый email ждёт подтверждения по ссылке, до этого вход — по старому
if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'new_email')) db.exec('ALTER TABLE users ADD COLUMN new_email TEXT')
// Pro: ИИ и фото/видео на сервере; включает владелец платформы. Своя компания владельца — всегда Pro
// адрес, с которого вошли: с него вход не блокируется, даже если аккаунт кто-то подбирает
if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'ip')) db.exec('ALTER TABLE sessions ADD COLUMN ip TEXT')
// двухфакторный вход (TOTP): секрет, секрет до подтверждения, хеши запасных кодов, последний принятый шаг
if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'totp'))
  db.exec(`ALTER TABLE users ADD COLUMN totp TEXT; ALTER TABLE users ADD COLUMN totp_pending TEXT;
    ALTER TABLE users ADD COLUMN totp_recovery TEXT; ALTER TABLE users ADD COLUMN totp_step INTEGER NOT NULL DEFAULT 0;`)
if (!db.prepare('PRAGMA table_info(orgs)').all().some((c) => c.name === 'pro')) db.exec('ALTER TABLE orgs ADD COLUMN pro INTEGER NOT NULL DEFAULT 0')
// тарифы: pro — включён вручную навсегда; paid_until — оплачено по подписке; trial_until — пробный период
if (!db.prepare('PRAGMA table_info(orgs)').all().some((c) => c.name === 'trial_until')) {
  db.exec(`ALTER TABLE orgs ADD COLUMN trial_until INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE orgs ADD COLUMN paid_until INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE orgs ADD COLUMN stripe_customer TEXT;
    ALTER TABLE orgs ADD COLUMN stripe_sub TEXT;
    ALTER TABLE orgs ADD COLUMN sub_status TEXT;
    ALTER TABLE orgs ADD COLUMN sub_period TEXT;
    ALTER TABLE orgs ADD COLUMN trial_mailed INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE orgs ADD COLUMN idle_warned INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE orgs ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;`)
  db.prepare('UPDATE orgs SET last_seen = ?').run(Date.now())
  // компании, которые уже были до тарифов: условия обещали предупредить об оплате за 30 дней — 30 дней Pro
  db.prepare('UPDATE orgs SET trial_until = ? WHERE pro = 0').run(Date.now() + 30 * 86400_000)
}
// в базе — только хеш токена сессии: утечка базы или копии не даёт войти. Старые токены хешируем на месте
const sha = (s) => createHash('sha256').update(s).digest('hex')
{
  const plain = db.prepare("SELECT token FROM sessions WHERE length(token) != 64").all()
  if (plain.length) {
    const upd = db.prepare('UPDATE sessions SET token = ? WHERE token = ?')
    for (const { token } of plain) upd.run(sha(token), token)
  }
}

// --- пароли ---
const hashPass = (p) => {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${scryptSync(p, salt, 32).toString('hex')}`
}
const checkPass = (p, stored) => {
  if (!stored) return false
  const [salt, hash] = stored.split(':')
  const a = Buffer.from(hash, 'hex')
  const b = scryptSync(p, Buffer.from(salt, 'hex'), 32)
  return a.length === b.length && timingSafeEqual(a, b)
}

const DUMMY_PASS = hashPass(randomBytes(16).toString('hex'))

/** Закрыть сессии намеренно: приложения с ними получат code: revoked и сотрут данные компании с устройства */
function revokeSessions(where, ...args) {
  const rows = db.prepare(`SELECT token FROM sessions WHERE ${where}`).all(...args)
  const add = db.prepare('INSERT OR IGNORE INTO revoked (token, at) VALUES (?, ?)')
  for (const r of rows) add.run(r.token, now())
  db.prepare(`DELETE FROM sessions WHERE ${where}`).run(...args)
  return rows.length
}

// --- двухфакторный вход: TOTP (RFC 6238), как в Google Authenticator, Aegis, 1Password ---
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const base32 = (buf) => {
  let bits = ''
  for (const b of buf) bits += b.toString(2).padStart(8, '0')
  return bits.match(/.{1,5}/g).map((c) => B32[parseInt(c.padEnd(5, '0'), 2)]).join('')
}
const unbase32 = (s) => {
  const bits = [...s].map((c) => B32.indexOf(c).toString(2).padStart(5, '0')).join('')
  return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)))
}
const TOTP_STEP = 30_000
const hotp = (secret, counter) => {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(counter))
  const h = createHmac('sha1', unbase32(secret)).update(msg).digest()
  const o = h[h.length - 1] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
/** Шаг времени, на котором код верен (±1 шаг на неточные часы телефона), или 0 */
const totpStep = (secret, code, at = now()) => {
  const c = String(code ?? '').replace(/\s/g, '')
  if (!/^\d{6}$/.test(c)) return 0
  const cur = Math.floor(at / TOTP_STEP)
  for (const s of [cur, cur - 1, cur + 1]) {
    const a = Buffer.from(hotp(secret, s))
    if (timingSafeEqual(a, Buffer.from(c))) return s
  }
  return 0
}
const RECOVERY_RE = /^[a-z0-9]{4}-?[a-z0-9]{4}$/
const recoveryHash = (code) => sha('recovery:' + String(code).toLowerCase().replace('-', ''))
/**
 * Второй шаг входа: код из приложения-аутентификатора (один раз — повторно тот же не примем)
 * или запасной код (одноразовый). true — подошёл
 */
function checkSecondFactor(u, code) {
  if (!u.totp) return true
  const c = String(code ?? '').trim().toLowerCase()
  const step = totpStep(u.totp, c)
  if (step && step > u.totp_step) {
    db.prepare('UPDATE users SET totp_step = ? WHERE id = ?').run(step, u.id)
    return true
  }
  if (RECOVERY_RE.test(c)) {
    const list = JSON.parse(u.totp_recovery || '[]')
    const i = list.indexOf(recoveryHash(c))
    if (i >= 0) {
      list.splice(i, 1)
      db.prepare('UPDATE users SET totp_recovery = ? WHERE id = ?').run(JSON.stringify(list), u.id)
      log(`вход по запасному коду: ${u.login}, осталось ${list.length}`)
      return true
    }
  }
  return false
}

// --- первый запуск: компания и администратор (он же владелец платформы) ---
if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
  const login = (process.env.ADMIN_LOGIN || 'admin').toLowerCase()
  const pass = process.env.ADMIN_PASSWORD || randomBytes(6).toString('base64url')
  const orgId = newId()
  const userId = newId()
  db.prepare('INSERT INTO orgs (id, name, created, owner_id) VALUES (?, ?, ?, ?)').run(orgId, 'Windauto', now(), userId)
  db.prepare(
    'INSERT INTO users (id, org_id, login, name, pass, role, email_verified, platform, created) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)',
  ).run(userId, orgId, login, 'Администратор', hashPass(pass), 'admin', now())
  log(`Создан администратор: логин "${login}"` + (process.env.ADMIN_PASSWORD ? '' : `, пароль "${pass}" — смените его в приложении`))
}
// своя компания владельца платформы — всегда Pro
db.exec('UPDATE orgs SET pro = 1 WHERE pro = 0 AND id IN (SELECT org_id FROM users WHERE platform = 1)')

const dirBytes = (dir) => {
  let n = 0
  for (const f of readdirSync(dir)) {
    try {
      n += statSync(join(dir, f)).size
    } catch {
      /* удалён между чтением и stat */
    }
  }
  return n
}
const fileBytes = (path) => (existsSync(path) ? statSync(path).size : 0)
// не хватит места компании — 507, приложение покажет понятный текст
const checkQuota = (u, add) => {
  if (u.org.bytes + add > quotaOf(u)) throw new HttpError(507, 'Закончилось место для фото и видео компании', u.pro ? 'quota' : 'quota_free')
}

// --- данные компании: своя база и папки, открываются при первом обращении ---
const ORGS = new Map()
function orgStore(id) {
  let o = ORGS.get(id)
  if (o) return o
  const dir = join(DATA, 'orgs', id)
  mkdirSync(join(dir, 'photos'), { recursive: true })
  mkdirSync(join(dir, 'videos'), { recursive: true })
  const odb = new DatabaseSync(join(dir, 'org.db'))
  odb.exec(ORG_SCHEMA)
  // после переноса со старой схемы аккаунты живут в accounts.db
  odb.exec('DROP TABLE IF EXISTS users; DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS login_attempts;')
  // корзина: данные удалённого заказа и когда его удалили (время сервера)
  if (!odb.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'trash'))
    odb.exec('ALTER TABLE orders ADD COLUMN trash TEXT; ALTER TABLE orders ADD COLUMN deleted_at INTEGER')
  emptyTrash(odb)
  o = { id, dir, db: odb, listeners: new Set(), bytes: dirBytes(join(dir, 'photos')) + dirBytes(join(dir, 'videos')) }
  ORGS.set(id, o)
  return o
}
function emptyTrash(odb) {
  odb.prepare('UPDATE orders SET trash = NULL WHERE trash IS NOT NULL AND deleted_at < ?').run(now() - TRASH_DAYS * 86400_000)
}
const dbBytes = (o) => fileBytes(join(o.dir, 'org.db')) + fileBytes(join(o.dir, 'org.db-wal'))
function closeOrg(id) {
  const o = ORGS.get(id)
  if (!o) return
  for (const r of o.listeners) r.end()
  o.db.close()
  ORGS.delete(id)
}

// --- фото и видео, на которые не ссылается ни один заказ (в том числе в корзине), удаляются ---
// Так удалённый заказ через TRASH_DAYS пропадает с сервера вместе с фото и видео (RODO: удаление по команде фирмы).
// Свежие файлы не трогаем: телефон загружает фото раньше, чем сам заказ
const MEDIA_GRACE_MS = Number(process.env.MEDIA_GRACE_DAYS ?? 14) * 86400_000
const MEDIA_ID = /[A-Za-z0-9_-]{8,64}/g
function sweepMedia(o) {
  // кандидаты — старые файлы; ищем их id в заказах (и в корзине) и общих настройках
  const stale = new Map()
  let removed = 0
  for (const kind of ['photos', 'videos']) {
    const d = join(o.dir, kind)
    for (const f of existsSync(d) ? readdirSync(d) : []) {
      const path = join(d, f)
      let st
      try {
        st = statSync(path)
      } catch {
        continue
      }
      if (now() - st.mtimeMs < MEDIA_GRACE_MS) continue
      // обрезок прерванной загрузки
      if (f.endsWith('.tmp')) {
        rmSync(path, { force: true })
        removed++
      } else stale.set(f.split('.')[0], [...(stale.get(f.split('.')[0]) ?? []), path])
    }
  }
  const scan = (text) => {
    for (const m of String(text ?? '').matchAll(MEDIA_ID)) stale.delete(m[0])
  }
  if (stale.size) {
    for (const r of o.db.prepare('SELECT data, trash FROM orders WHERE data IS NOT NULL OR trash IS NOT NULL').iterate()) {
      scan(r.data)
      scan(r.trash)
      if (!stale.size) break
    }
    for (const r of o.db.prepare('SELECT data FROM shared').iterate()) scan(r.data)
  }
  // предохранитель: больше половины файлов компании «без заказа» — подозрительно (ошибка поиска ссылок?):
  // ничего не удаляем, пишем в журнал. MEDIA_SWEEP_FORCE=1 — удалить всё равно
  const total = ['photos', 'videos'].reduce((n, k) => n + (existsSync(join(o.dir, k)) ? readdirSync(join(o.dir, k)).length : 0), 0)
  const doomed = [...stale.values()].reduce((n, p) => n + p.length, 0)
  if (doomed > 20 && doomed > total / 2 && process.env.MEDIA_SWEEP_FORCE !== '1') {
    log(`уборка: компания ${o.id} — без заказа ${doomed} из ${total} файлов, слишком много; не удаляю (MEDIA_SWEEP_FORCE=1 — удалить)`)
    return removed
  }
  for (const paths of stale.values())
    for (const path of paths) {
      rmSync(path, { force: true })
      removed++
    }
  if (removed) {
    o.bytes = dirBytes(join(o.dir, 'photos')) + dirBytes(join(o.dir, 'videos'))
    log(`уборка: компания ${o.id}, удалено файлов без заказа: ${removed}`)
  }
  return removed
}
let mediaSweptAt = 0
function sweepAllMedia() {
  if (now() - mediaSweptAt < 23 * 3600_000) return
  mediaSweptAt = now()
  for (const { id } of db.prepare('SELECT id FROM orgs').all()) {
    try {
      if (existsSync(join(DATA, 'orgs', id))) sweepMedia(orgStore(id))
    } catch (e) {
      log('уборка файлов не удалась', id, e.message)
    }
  }
}

// счётчик изменений компании — телефоны забирают всё, что новее их rev
const nextRev = (o) => {
  const cur = Number(o.db.prepare("SELECT value FROM meta WHERE key = 'rev'").get()?.value ?? 0) + 1
  o.db.prepare("INSERT INTO meta (key, value) VALUES ('rev', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(cur))
  return cur
}
const currentRev = (o) => Number(o.db.prepare("SELECT value FROM meta WHERE key = 'rev'").get()?.value ?? 0)

// --- SSE: уведомляем открытые приложения компании об изменениях ---
const broadcast = (o, rev) => {
  for (const res of o.listeners) res.write(`event: rev\ndata: ${rev}\n\n`)
}
setInterval(() => {
  for (const o of ORGS.values()) for (const res of o.listeners) res.write(': ping\n\n')
}, 25_000).unref()

// --- ограничения частоты (вход, регистрация, письма); в базе — переживают перезапуск ---
const LOGIN_WINDOW = 15 * 60_000
const MAX_ATTEMPTS = 10
// неудачных входов в один аккаунт за час, со всех адресов вместе
const MAX_USER_ATTEMPTS = 30
const limited = (key, max, windowMs) => {
  const a = db.prepare('SELECT count, first FROM limits WHERE key = ?').get(key)
  return Boolean(a && a.count >= max && now() - a.first < windowMs)
}
const bump = (key, windowMs) => {
  const a = db.prepare('SELECT count, first FROM limits WHERE key = ?').get(key)
  if (!a || now() - a.first > windowMs)
    db.prepare('INSERT INTO limits (key, count, first) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, first = excluded.first').run(key, now())
  else db.prepare('UPDATE limits SET count = count + 1 WHERE key = ?').run(key)
}
const clearLimit = (key) => db.prepare('DELETE FROM limits WHERE key = ?').run(key)
/** Не больше max раз за окно — иначе 429 */
const rateLimit = (key, max, windowMs) => {
  if (limited(key, max, windowMs)) throw new HttpError(429, 'Слишком много попыток, подождите', 'too_many')
  bump(key, windowMs)
}
const clientIp = (req) => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress

// --- одноразовые ссылки из писем: в базе только хеш ---
const TOKEN_TTL = { verify: 7 * 86400_000, reset: 3600_000, invite: 7 * 86400_000, email: 86400_000 }
function makeToken(userId, kind) {
  db.prepare('DELETE FROM tokens WHERE user_id = ? AND kind = ?').run(userId, kind)
  const t = randomBytes(32).toString('base64url')
  db.prepare('INSERT INTO tokens (hash, user_id, kind, expires) VALUES (?, ?, ?, ?)').run(sha(t), userId, kind, now() + TOKEN_TTL[kind])
  return t
}
const findToken = (t, kinds) => {
  const row = db.prepare('SELECT * FROM tokens WHERE hash = ?').get(sha(String(t ?? '')))
  return row && kinds.includes(row.kind) && row.expires > now() ? row : null
}

// просроченное — раз в час
// --- ошибки: из приложения (POST /api/errors) и свои 500-е; раз в сутки — сводка разработчику ---
const ERRORS_DAYS = 30
const ERRORS_MAX = 1000
const recordError = ({ source, version, device, place, message, stack, who }) => {
  const cut = (v, n) => String(v ?? '').trim().slice(0, n)
  const e = { source, version: cut(version, 40), device: cut(device, 200), place: cut(place, 200), message: cut(message, 1000) || '—', stack: cut(stack, 4000), who: cut(who, 200) }
  // номер строки/столбца меняется от сборки к сборке, а вот версия — часть подписи
  const sig = sha([e.source, e.version, e.message, e.stack.split('\n').slice(0, 3).join('\n')].join('|'))
  const t = now()
  const hit = db.prepare('UPDATE client_errors SET count = count + 1, fresh = fresh + 1, last = ?, device = ?, place = ?, who = ? WHERE sig = ?').run(t, e.device, e.place, e.who, sig)
  if (hit.changes) return
  if (db.prepare('SELECT count(*) AS n FROM client_errors').get().n >= ERRORS_MAX) return
  db.prepare('INSERT INTO client_errors (sig, source, version, device, place, message, stack, who, count, fresh, first, last) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)')
    .run(sig, e.source, e.version, e.device, e.place, e.message, e.stack, e.who, t, t)
}

let mailingErrors = false
async function mailErrors() {
  const last = Number(db.prepare("SELECT value FROM server_meta WHERE key = 'errors_mailed'").get()?.value ?? 0)
  if (mailingErrors || now() - last < 23 * 3600_000) return
  const rows = db.prepare('SELECT * FROM client_errors WHERE fresh > 0 ORDER BY fresh DESC LIMIT 30').all()
  if (!rows.length) return
  const to = process.env.SUPPORT_EMAIL || process.env.OPERATOR_EMAIL
  if (!to && !telegramReady()) return
  const total = db.prepare('SELECT sum(fresh) AS n, count(*) AS k FROM client_errors WHERE fresh > 0').get()
  const date = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ')
  const text = [
    `Ошибок за сутки: ${total.n}, разных: ${total.k}.`,
    ...rows.map((r) =>
      [
        `\n#${r.fresh}× (всего ${r.count}, впервые ${date(r.first)}, последний раз ${date(r.last)} UTC)`,
        `${r.source === 'server' ? 'Сервер' : 'Приложение'} ${r.version}${r.device ? ' — ' + r.device : ''}`,
        r.who && `Кто: ${r.who}`,
        r.place && `Где: ${r.place}`,
        r.message,
        // в стеке Chrome первая строка повторяет текст ошибки
        r.stack.split('\n').filter((l, i) => !(i === 0 && l.trim() === r.message)).slice(0, 6).join('\n'),
      ].filter(Boolean).join('\n'),
    ),
  ].join('\n')
  mailingErrors = true
  try {
    if (to) await sendMail({ to, subject: `Windauto: ошибки за сутки (${total.n})`, text }, log)
    else await sendTelegram(`⚠️ Windauto: ошибки за сутки\n\n${text}`.slice(0, 4000), log)
    db.prepare('UPDATE client_errors SET fresh = 0').run()
    db.prepare("INSERT INTO server_meta (key, value) VALUES ('errors_mailed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(now()))
  } catch (e) {
    log('сводка ошибок не отправилась', e.message)
  } finally {
    mailingErrors = false
  }
}

const cleanup = () => {
  db.prepare('DELETE FROM limits WHERE first < ?').run(now() - 86400_000)
  db.prepare('DELETE FROM sessions WHERE created < ?').run(now() - SESSION_DAYS * 86400_000)
  db.prepare('DELETE FROM tokens WHERE expires < ?').run(now())
  db.prepare('DELETE FROM review_links WHERE created < ?').run(now() - REVIEW_DAYS * 86400_000)
  db.prepare('DELETE FROM sessions WHERE last_seen < ?').run(now() - SESSION_IDLE_DAYS * 86400_000)
  for (const o of ORGS.values()) emptyTrash(o.db)
  db.prepare('DELETE FROM client_errors WHERE last < ?').run(now() - ERRORS_DAYS * 86400_000)
  db.prepare('DELETE FROM stripe_events WHERE at < ?').run(now() - 30 * 86400_000)
  db.prepare('DELETE FROM revoked WHERE at < ?').run(now() - SESSION_DAYS * 86400_000)
  sweepAllMedia()
  void mailErrors()
  void planChores().catch((e) => log('тарифы: обслуживание не удалось', e.message))
}

// письмо владельцу компании (без ссылки-токена): kind — trial | idle
const APP_URL = PUBLIC_URL || 'https://app.dmerlinauto.vip'
async function mailOwner(org, kind, v) {
  const owner = db.prepare('SELECT name, email, lang FROM users WHERE id = ?').get(org.owner_id)
  if (!owner?.email) return false
  await sendMail({ to: owner.email, ...mailFor(kind, owner.lang, { link: `${APP_URL}/#/plan`, company: org.name, name: owner.name, ...v }) }, log)
  return true
}

const IDLE_WARN_DAYS = 150
const IDLE_DELETE_DAYS = 180
let choresRunning = false
async function planChores() {
  if (choresRunning) return
  choresRunning = true
  try {
    const t = now()
    // за 3 дня до конца пробного периода — одно письмо (если не оплатили)
    for (const org of db.prepare('SELECT * FROM orgs WHERE pro = 0 AND trial_mailed = 0 AND paid_until < ? AND trial_until > ? AND trial_until < ?').all(t, t, t + 3 * 86400_000)) {
      db.prepare('UPDATE orgs SET trial_mailed = 1 WHERE id = ?').run(org.id)
      await mailOwner(org, 'trial', { days: Math.max(1, Math.ceil((org.trial_until - t) / 86400_000)) }).catch((e) => log('письмо о пробном периоде:', e.message))
    }
    // бесплатные компании без входа полгода: предупреждение, через месяц — фото удаляются (заказы остаются)
    for (const org of db.prepare('SELECT * FROM orgs WHERE pro = 0 AND paid_until < ? AND trial_until < ?').all(t, t)) {
      const seen = Math.max(org.last_seen, org.created)
      const idle = t - seen
      if (org.idle_warned && seen > org.idle_warned) db.prepare('UPDATE orgs SET idle_warned = 0 WHERE id = ?').run(org.id)
      else if (!org.idle_warned && idle > IDLE_WARN_DAYS * 86400_000) {
        const photos = join(DATA, 'orgs', org.id, 'photos')
        if (!existsSync(photos) || !readdirSync(photos).length) continue
        db.prepare('UPDATE orgs SET idle_warned = ? WHERE id = ?').run(t, org.id)
        await mailOwner(org, 'idle', { months: Math.floor(idle / (30 * 86400_000)), days: IDLE_DELETE_DAYS - IDLE_WARN_DAYS }).catch((e) => log('письмо о неактивности:', e.message))
      } else if (org.idle_warned && idle > IDLE_DELETE_DAYS * 86400_000 && t - org.idle_warned > 25 * 86400_000) {
        const photos = join(DATA, 'orgs', org.id, 'photos')
        const o = orgStore(org.id)
        for (const f of existsSync(photos) ? readdirSync(photos) : []) rmSync(join(photos, f), { force: true })
        o.bytes = dirBytes(join(o.dir, 'photos')) + dirBytes(join(o.dir, 'videos'))
        db.prepare('UPDATE orgs SET idle_warned = 0 WHERE id = ?').run(org.id)
        log(`неактивная бесплатная компания «${org.name}»: фото на сервере удалены`)
      }
    }
  } finally {
    choresRunning = false
  }
}
cleanup()
setInterval(cleanup, 3600_000).unref()

// --- письма ---
const baseUrl = (req) => PUBLIC_URL || `${req.headers['x-forwarded-proto'] ?? 'http'}://${req.headers['x-forwarded-host'] ?? req.headers.host}`
async function mailUser(req, user, kind, to = user.email, text = kind) {
  // на один адрес — не больше 5 писем в час, с каких бы IP ни просили
  rateLimit('to:' + to, 5, 3600_000)
  const token = makeToken(user.id, kind)
  const link = `${baseUrl(req)}${kind === 'verify' || kind === 'email' ? '/auth/verify' : '/auth/reset'}?t=${token}`
  const org = db.prepare('SELECT name FROM orgs WHERE id = ?').get(user.org_id)
  try {
    await sendMail({ to, ...mailFor(text, user.lang, { link, company: org?.name ?? '', name: user.name }) }, log)
  } catch {
    throw new HttpError(502, 'Письмо не отправилось — попробуйте позже', 'mail_failed')
  }
}

// --- номера заказов «2026/0142»: своя нумерация у каждой компании ---
const NUMBER_RE = /^(\d{4})\/(\d+)$/
const numberKey = (year) => `num:${year}`
const getCounter = (o, year) => Number(o.db.prepare('SELECT value FROM meta WHERE key = ?').get(numberKey(year))?.value ?? 0)
const setCounter = (o, year, n) =>
  o.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(numberKey(year), String(n))
const nextNumber = (o, year) => {
  const n = getCounter(o, year) + 1
  setCounter(o, year, n)
  return `${year}/${String(n).padStart(4, '0')}`
}
// номер, выданный телефоном без сервера, — счётчик не должен его повторить
// номер сильно впереди счётчика (опечатка или «2026/99999999») счётчик не сдвигает
const NUMBER_JUMP = 1000
const noteNumber = (o, number) => {
  const m = String(number).match(NUMBER_RE)
  const cur = m && getCounter(o, m[1])
  if (m && Number(m[2]) > cur && Number(m[2]) <= cur + NUMBER_JUMP) setCounter(o, m[1], Number(m[2]))
}

// --- проверка заказа: поля того типа, что ждёт приложение, — иначе один кривой заказ
// (баг старой версии, чужой клиент) ломал бы экран у всей компании ---
const TEXT_FIELDS = ['number', 'status', 'plate', 'plateCountry', 'vin', 'make', 'model', 'year', 'mileage', 'color', 'paintCode',
  'paintFormula', 'paintFormula2', 'paintUndercoat', 'paintNotes', 'bodyType', 'client', 'phone', 'email', 'notes', 'assignee', 'dueDate']
const OBJECT_FIELDS = ['elements', 'signatures', 'intake', 'consent', 'booking', 'walkaround', 'walkaroundAfter', 'clientRating', '_ft']
const ARRAY_FIELDS = ['reminders', 'extras', 'paintFormulaPhotos', 'paintUndercoatPhotos']
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
/** Текст ошибки или '' */
function badOrder(d) {
  for (const k of TEXT_FIELDS) if (d[k] != null && typeof d[k] !== 'string') return k
  for (const k of OBJECT_FIELDS) if (d[k] != null && !isObj(d[k])) return k
  for (const k of ARRAY_FIELDS) if (d[k] != null && !Array.isArray(d[k])) return k
  for (const k of ['createdAt', 'discount']) if (d[k] != null && typeof d[k] !== 'number') return k
  if (d.number && !NUMBER_RE.test(d.number)) return 'number'
  for (const k of ['elements', 'signatures']) if (isObj(d[k]) && Object.values(d[k]).some((v) => v != null && !isObj(v))) return k
  return ''
}

// --- история изменений ---
const HISTORY_MERGE_MS = 10 * 60_000
const shortValue = (v) => (v == null ? '' : typeof v === 'object' ? undefined : String(v).slice(0, 120))
function describeChanges(prev, next) {
  return changedKeys(prev, next).map((key) => {
    const from = shortValue(getField(prev, key))
    const to = shortValue(getField(next, key))
    return from === undefined || to === undefined ? { key } : { key, from, to }
  })
}
function addHistory(o, orderId, userId, action, changes) {
  // автосохранение идёт на каждое нажатие — правки одного человека подряд склеиваем
  const last = o.db.prepare('SELECT id, at, user_id, action, changes FROM history WHERE order_id = ? ORDER BY id DESC LIMIT 1').get(orderId)
  if (action === 'update' && last && last.action === 'update' && last.user_id === userId && now() - last.at < HISTORY_MERGE_MS) {
    const merged = JSON.parse(last.changes)
    for (const c of changes) {
      const i = merged.findIndex((m) => m.key === c.key)
      if (i < 0) merged.push(c)
      else merged[i] = { ...c, from: merged[i].from }
    }
    // поле вернули как было — убираем из записи
    const kept = merged.filter((c) => !('from' in c) || c.from !== c.to)
    o.db.prepare('UPDATE history SET at = ?, changes = ? WHERE id = ?').run(now(), JSON.stringify(kept), last.id)
    return
  }
  o.db.prepare('INSERT INTO history (order_id, at, user_id, action, changes) VALUES (?, ?, ?, ?, ?)').run(
    orderId, now(), userId, action, JSON.stringify(changes),
  )
}

// --- HTTP ---
class HttpError extends Error {
  // code — для приложения: по нему оно показывает понятный текст на языке пользователя
  constructor(status, message, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
  res.end(body === undefined ? '' : JSON.stringify(body))
}
const sendHtml = (res, status, html) => {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    // страницы сервера: свои стили и одна строчка «показать пароль», внешнего — ничего
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  })
  res.end(html)
}

const readBody = (req, limit) =>
  new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > limit) return reject(new HttpError(413, 'Слишком большой запрос'))
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      // сверх лимита — не копим, а сразу отвечаем 413 (остаток тела Node дочитает и выбросит)
      if (size > limit) {
        chunks.length = 0
        reject(new HttpError(413, 'Слишком большой запрос'))
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })

const readJson = async (req, limit = MAX_JSON) => {
  try {
    return JSON.parse((await readBody(req, limit)).toString('utf8') || '{}')
  } catch (e) {
    if (e instanceof HttpError) throw e
    throw new HttpError(400, 'Неверный JSON')
  }
}

// билеты для /api/events: EventSource не умеет заголовки, а токен в адресе попадает в журналы и историю.
// Билет одноразовый, живёт минуту, хранится только в памяти
const TICKET_MS = 60_000
const eventTickets = new Map()
const bearer = (req) => {
  const h = req.headers.authorization ?? ''
  return h.startsWith('Bearer ') ? h.slice(7) : ''
}

const auth = (req, url) => {
  let token = bearer(req)
  if (!token && url.pathname === '/api/events') {
    const key = sha(url.searchParams.get('ticket') ?? '')
    const t = eventTickets.get(key)
    eventTickets.delete(key)
    token = t && t.until > now() ? t.token : ''
  }
  if (!token) throw new HttpError(401, 'Нужен вход')
  const row = db
    .prepare(
      `SELECT u.*, s.created AS session_created, s.last_seen AS session_seen, ${ORG_COLS}
       FROM sessions s JOIN users u ON u.id = s.user_id JOIN orgs o ON o.id = u.org_id WHERE s.token = ?`,
    )
    .get(sha(token))
  if (!row && db.prepare('SELECT 1 FROM revoked WHERE token = ?').get(sha(token)))
    throw new HttpError(401, 'Сессия закрыта', 'revoked')
  if (!row || row.disabled || now() - row.session_created > SESSION_DAYS * 86400_000 || now() - row.session_seen > SESSION_IDLE_DAYS * 86400_000)
    throw new HttpError(401, 'Сессия недействительна')
  if (row.blocked && !row.platform) throw new HttpError(403, 'Компания заблокирована', 'blocked')
  db.prepare('UPDATE sessions SET last_seen = ? WHERE token = ?').run(now(), sha(token))
  // последний вход в компанию — сессии через месяц простоя удаляются, а это нужно дольше
  db.prepare('UPDATE orgs SET last_seen = ? WHERE id = ? AND last_seen < ?').run(now(), row.org_id, now() - 3600_000)
  return { ...userInfo(row), token: sha(token), org: orgStore(row.org_id) }
}

// проверка текущего пароля с украденной сессией — не подбор: 5 попыток за 15 минут
const checkMyPass = (u, password) => {
  rateLimit('pass:' + u.id, 5, 15 * 60_000)
  const ok = checkPass(String(password ?? ''), db.prepare('SELECT pass FROM users WHERE id = ?').get(u.id).pass)
  if (!ok) throw new HttpError(400, 'Неверный пароль', 'old_password')
  clearLimit('pass:' + u.id)
}

const adminOnly = (u) => {
  if (u.role !== 'admin') throw new HttpError(403, 'Только для администратора')
}
// ИИ и хранение фото/видео на сервере — только в Pro
const proOnly = (u) => {
  if (!u.pro) throw new HttpError(402, 'Доступно в версии Pro', 'pro_required')
}
const platformOnly = (u) => {
  if (!u.platform) throw new HttpError(403, 'Только для владельца платформы')
}

const PHOTO_ID = /^[A-Za-z0-9_-]{8,64}$/
const photoPath = (o, id) => {
  if (!PHOTO_ID.test(id)) throw new HttpError(400, 'Неверный id фото')
  return join(o.dir, 'photos', `${id}.jpg`)
}

const VIDEO_TYPES = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' }
const videoPath = (o, id) => {
  const m = id.match(/^([A-Za-z0-9_-]{8,64})\.(mp4|webm|mov)$/)
  if (!m) throw new HttpError(400, 'Неверный id видео')
  return { path: join(o.dir, 'videos', id), type: VIDEO_TYPES[m[2]] }
}

// тело запроса сразу в файл (видео не держим в памяти), через временный — без обрезков
const saveStream = (req, path, limit) =>
  new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > limit) return reject(new HttpError(413, 'Слишком большое видео'))
    const tmp = path + '.tmp'
    const out = createWriteStream(tmp)
    let size = 0
    const fail = (e) => {
      out.destroy()
      try {
        unlinkSync(tmp)
      } catch {
        /* уже нет */
      }
      reject(e)
    }
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        req.destroy()
        fail(new HttpError(413, 'Слишком большое видео'))
      }
    })
    req.on('error', fail)
    out.on('error', fail)
    out.on('finish', () => {
      renameSync(tmp, path)
      resolve(size)
    })
    req.pipe(out)
  })


// --- распознавание VIN / номера по фото ---
const RECOGNIZE = {
  vin: {
    prompt:
      'На фото — VIN автомобиля (табличка, наклейка на стойке, под лобовым стеклом, техпаспорт). ' +
      'Прочитай VIN: 17 символов, буквы I, O, Q в VIN не встречаются (это 1 и 0). ' +
      'Верни его без пробелов. Если VIN не виден или читается ненадёжно — value пустая строка.',
    schema: {
      type: 'object',
      properties: { value: { type: 'string' }, confident: { type: 'boolean' } },
      required: ['value', 'confident'],
      additionalProperties: false,
    },
  },
  plate: {
    prompt:
      'На фото — автомобиль или его номерной знак. Прочитай регистрационный номер так, как он написан на знаке ' +
      '(польский пример: «WA 12345», «KR 1AB23» — сохрани пробел между частями). ' +
      'country — код страны с полосы слева на знаке (PL, D, UA, LT, CZ…), пусто, если не видно. ' +
      'Если номер не виден — value пустая строка.',
    schema: {
      type: 'object',
      properties: { value: { type: 'string' }, country: { type: 'string' }, confident: { type: 'boolean' } },
      required: ['value', 'country', 'confident'],
      additionalProperties: false,
    },
  },
  doc: {
    prompt:
      'На фото — свидетельство о регистрации автомобиля (польский dowód rejestracyjny или другой документ ЕС ' +
      'с полями по общему образцу). Прочитай: plate — поле A (регистрационный номер, сохрани пробел, напр. «WA 12345»); ' +
      'vin — поле E (17 символов, без I, O, Q); make — D.1 (марка, напр. «VOLKSWAGEN» → «Volkswagen», «SKODA» → «Škoda»); ' +
      'model — D.3 (модель; если D.3 нет — коммерческое название из D.2), с обычным написанием, напр. «Octavia»; ' +
      'year — год выпуска («rok produkcji»), а если его нет — год из поля B (первая регистрация); ' +
      'owner — владелец/держатель из C.1.1 и C.1.2 (или C.2.1, C.2.2): «Имя Фамилия» или название фирмы. ' +
      'Поле, которое не видно или читается ненадёжно, — пустая строка. confident — false, если что-то читалось с трудом.',
    schema: {
      type: 'object',
      properties: {
        plate: { type: 'string' },
        vin: { type: 'string' },
        make: { type: 'string' },
        model: { type: 'string' },
        year: { type: 'string' },
        owner: { type: 'string' },
        confident: { type: 'boolean' },
      },
      required: ['plate', 'vin', 'make', 'model', 'year', 'owner', 'confident'],
      additionalProperties: false,
    },
  },
  formula: {
    prompt:
      'На фото — формула автоэмали: распечатка или экран весов/программы подбора цвета, этикетка банки. ' +
      'Фото может быть несколько — это одна краска. Краска бывает двух- или трёхслойной (база + перламутровый/эффектный ' +
      'слой и т.п.): тогда у каждого слоя своя формула — верни их отдельными слоями по порядку нанесения. ' +
      'Слой на разных фото или на одной распечатке — неважно; одинаковую формулу на двух фото не дублируй. ' +
      'name — подпись слоя так, как напечатана («Base», «Mid coat», «Warstwa 2», «2. Schicht»…), пусто, если подписи нет; ' +
      'layer — какой это слой: 1 — первый, базовый (Base coat, Basislack, Grundfarbe, Warstwa 1, 1st layer, «база», ' +
      'цветная основа под перламутр), 2 — второй (Mid coat, Pearl, Perła, Perleffekt, Effektlack, Warstwa 2, 2nd layer, ' +
      'перламутровый/эффектный слой, обычно прозрачная основа с перламутровыми пигментами), 0 — по фото не понять ' +
      '(подписи нет и по составу не ясно; обычная однослойная формула без подписей — 0). Прозрачный лак слоем не считается. ' +
      'у однослойной краски — один слой. lines — компоненты слоя сверху вниз: code — код так, как напечатан ' +
      '(обычно буква Q и цифры, напр. «Q012», без пробелов внутри кода); grams — количество компонента в граммах ' +
      'числом, с точкой вместо запятой (напр. «412.5»). Если у строки есть и количество компонента, и накопительный ' +
      '(суммарный) вес — бери количество самого компонента. Итоговую сумму, разбавитель для распыления, код цвета ' +
      'и прочий текст не включай. Строку, которую не прочитать надёжно, пропусти и поставь confident = false. ' +
      'Если формулы на фото нет — пустой список слоёв. ' +
      'undercoat — рекомендуемая подложка (цвет грунта: «undercoat», «primer», «podkład», «Füller», «грунт», обычно ' +
      'код оттенка серого вроде «SG03», «G5», «WB5» или слово «light grey»), так, как напечатано; пусто, если не указана. ' +
      'white, black — если на фото формула смешивания грунта/подложки из белого и чёрного (компоненты White/Black, ' +
      '«biały/czarny», «Weiß/Schwarz», «белый/чёрный», в т.ч. с кодом перед названием): количество каждого числом с точкой ' +
      '(граммы, части или % — как напечатано, в одинаковых единицах; нет компонента — «0»); если такой формулы нет — оба пустые; компоненты грунта в layers не включай.',
    schema: {
      type: 'object',
      properties: {
        layers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              layer: { type: 'integer', enum: [0, 1, 2] },
              lines: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { code: { type: 'string' }, grams: { type: 'string' } },
                  required: ['code', 'grams'],
                  additionalProperties: false,
                },
              },
            },
            required: ['name', 'layer', 'lines'],
            additionalProperties: false,
          },
        },
        undercoat: { type: 'string' },
        white: { type: 'string' },
        black: { type: 'string' },
        confident: { type: 'boolean' },
      },
      required: ['layers', 'undercoat', 'white', 'black', 'confident'],
      additionalProperties: false,
    },
    // несколько фото одной краски (слои на разных распечатках)
    maxImages: 4,
  },
  undercoat: {
    prompt:
      'На фото — сведения о подложке (цвете грунта) под автоэмаль: распечатка или экран программы подбора цвета, ' +
      'этикетка банки, цветовая карта/веер, страница каталога, листок с записью. Найди рекомендуемую подложку ' +
      '(«undercoat», «primer», «podkład», «Füller», «грунт», «SG», «value shade») и верни undercoat так, как напечатано или ' +
      'написано: обычно код оттенка серого вроде «SG03», «G5», «WB5», «VS4» или слово («light grey», «jasnoszary», ' +
      '«белый»); если указано несколько вариантов для одного цвета — через « / » в том порядке, как на фото. ' +
      'Пусто, если на фото подложки нет. confident = false, если код читается неуверенно. ' +
      'white, black — если на фото формула смешивания грунта/подложки из белого и чёрного (компоненты White/Black, ' +
      '«biały/czarny», «Weiß/Schwarz», «белый/чёрный», в т.ч. с кодом перед названием): количество каждого числом с точкой ' +
      '(граммы, части или % — как напечатано, в одинаковых единицах; нет компонента — «0»); если такой формулы нет — оба пустые. ',
    schema: {
      type: 'object',
      properties: { undercoat: { type: 'string' }, white: { type: 'string' }, black: { type: 'string' }, confident: { type: 'boolean' } },
      required: ['undercoat', 'white', 'black', 'confident'],
      additionalProperties: false,
    },
    maxImages: 2,
  },
}

// --- голосовой ввод: текст (распознан телефоном) → поля заказа ---
const VOICE_FIELDS = ['plate', 'plateCountry', 'vin', 'make', 'model', 'year', 'mileage', 'color', 'paintCode', 'paintUndercoat', 'paintNotes', 'client', 'phone', 'email', 'notes']

const voiceSchema = (elements, works, damages) => ({
  type: 'object',
  properties: {
    fields: {
      type: 'object',
      properties: Object.fromEntries(VOICE_FIELDS.map((k) => [k, { type: 'string' }])),
      required: VOICE_FIELDS,
      additionalProperties: false,
    },
    elements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', enum: elements },
          works: { type: 'array', items: { type: 'string', enum: works } },
          damage: { type: 'array', items: { type: 'string', enum: damages } },
          price: { type: 'number' },
          note: { type: 'string' },
        },
        required: ['id', 'works', 'damage', 'price', 'note'],
        additionalProperties: false,
      },
    },
    confident: { type: 'boolean' },
  },
  required: ['fields', 'elements', 'confident'],
  additionalProperties: false,
})

const voicePrompt = (text, elements, works, damages) =>
  'Ты помогаешь мастеру кузовного сервиса в Польше заполнять лист приёмки автомобиля голосом. ' +
  'Ниже — распознанная речь мастера (русский или польский, возможны ошибки распознавания). ' +
  'Разложи сказанное по полям. Поле, о котором ничего не сказано, — пустая строка; не выдумывай.\n' +
  'Поля: plate — номер как на знаке, заглавными, с пробелом между частями («WA 12345»); ' +
  'plateCountry — код страны с номера (PL, D, UA, LT, CZ…), только если назван; vin — 17 символов без пробелов; ' +
  'make и model — с обычным написанием («Škoda», «Octavia»); year — 4 цифры; mileage — только цифры, км; ' +
  'color — цвет словами; paintCode — код краски; paintUndercoat — подложка (цвет грунта: «SG03», «G5», «светло-серый»); paintNotes — замечания к цвету и лакокрасочному покрытию; ' +
  'client — имя и фамилия или фирма; phone — как продиктован, цифрами; email; ' +
  'notes — то, что не подходит ни к одному полю (пожелания клиента, договорённости).\n' +
  'elements — элементы кузова, о которых сказано: id из списка, works — какие работы, damage — какие повреждения уже есть, ' +
  'price — названная цена в злотых за работы по элементу (0, если не названа), note — уточнение по элементу. ' +
  'Слова «левый/правый» — по ходу движения автомобиля.\n' +
  `Элементы (id: название): ${elements.map((e) => `${e.id}: ${e.name}`).join('; ')}\n` +
  `Работы: ${works.map((w) => `${w.id}: ${w.name}`).join('; ')}\n` +
  `Повреждения: ${damages.map((d) => `${d.id}: ${d.name}`).join('; ')}\n` +
  'confident — false, если речь неразборчива или что-то пришлось угадывать.\n\n' +
  `Речь мастера:\n${text}`

async function parseVoice({ text, elements, works, damages }) {
  const ids = (list) => list.map((x) => x.id)
  const response = await ai.beta.messages.create({
    model: AI_MODEL,
    max_tokens: 4000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: voiceSchema(ids(elements), ids(works), ids(damages)) } },
    messages: [{ role: 'user', content: voicePrompt(text, elements, works, damages) }],
  })
  if (response.stop_reason === 'refusal') throw new HttpError(422, 'Не удалось разобрать')
  const out = response.content.find((b) => b.type === 'text')?.text
  if (!out) throw new HttpError(502, 'Пустой ответ разбора')
  return JSON.parse(out)
}

// список { id, name } от приложения: только короткие строки
const idList = (v, max) => {
  if (!Array.isArray(v) || !v.length || v.length > max) throw new HttpError(400, 'Неверный список')
  return v.map((x) => {
    const id = String(x?.id ?? '')
    const name = String(x?.name ?? '')
    if (!/^[\w-]{1,40}$/.test(id) || name.length > 80) throw new HttpError(400, 'Неверный список')
    return { id, name }
  })
}

async function recognize(kind, images) {
  const task = RECOGNIZE[kind]
  const response = await ai.beta.messages.create({
    model: AI_MODEL,
    max_tokens: 2000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: task.schema } },
    messages: [
      {
        role: 'user',
        content: [
          ...images.map((data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } })),
          { type: 'text', text: task.prompt },
        ],
      },
    ],
  })
  if (response.stop_reason === 'refusal') throw new HttpError(422, 'Не удалось распознать')
  const text = response.content.find((b) => b.type === 'text')?.text
  if (!text) throw new HttpError(502, 'Пустой ответ распознавания')
  return JSON.parse(text)
}

// --- пользователи ---
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
// в журнале — только начало адреса: a***@serwis.pl
const maskEmail = (e) => String(e).replace(/^(.)[^@]*/, '$1***')
const normEmail = (v) => String(v ?? '').trim().toLowerCase().slice(0, 254)
// --- тарифы ---
const TRIAL_DAYS = 14
const FREE_USERS = 2
const FREE_HISTORY_DAYS = 90
const ORG_COLS = 'o.blocked, o.pro, o.trial_until, o.paid_until, o.sub_status, o.sub_period, o.name AS org_name, o.owner_id'
/** pro (вручную) | paid (подписка) | trial | free — по строке orgs (или JOIN с ORG_COLS) */
const planOf = (o) => (o.pro ? 'pro' : o.paid_until > now() ? 'paid' : o.trial_until > now() ? 'trial' : 'free')
const quotaOf = (u) => (u.pro ? ORG_QUOTA : FREE_QUOTA)
const aiMonth = () => new Date().toISOString().slice(0, 7)
const aiUsed = (orgId) => db.prepare('SELECT n FROM ai_usage WHERE org_id = ? AND month = ?').get(orgId, aiMonth())?.n ?? 0
const activeUsers = (orgId) => db.prepare('SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND disabled = 0').get(orgId).n
// бесплатно — не больше FREE_USERS активных сотрудников (уже добавленные остаются, новых не добавить)
const userLimit = (u) => {
  if (!u.pro && activeUsers(u.orgId) >= FREE_USERS) throw new HttpError(402, `Бесплатно — до ${FREE_USERS} сотрудников`, 'plan_users')
}

const LOGIN_RE = /^[a-z0-9._-]{3,32}$/

const publicUser = (u) => ({
  id: u.id, login: u.login, name: u.name, role: u.role, disabled: !!u.disabled,
  email: u.email ?? '', invited: !u.pass,
})
const userRow = (where, ...args) =>
  db.prepare(`SELECT u.*, ${ORG_COLS} FROM users u JOIN orgs o ON o.id = u.org_id WHERE ${where}`).get(...args)
// пользователь вместе с его компанией — для входа и /api/me
const userInfo = (row) => ({
  ...publicUser(row), newEmail: row.new_email ?? '', orgId: row.org_id, orgName: row.org_name, owner: row.owner_id === row.id, platform: !!row.platform,
  plan: planOf(row), pro: planOf(row) !== 'free', trialUntil: row.trial_until, paidUntil: row.paid_until, lang: row.lang,
  totp: Boolean(row.totp),
})

// язык страниц из писем: ?lang=, язык пользователя, язык браузера
const langOf = (req, url, userId) => {
  const q = url.searchParams.get('lang')
  if (q === 'ru' || q === 'pl') return q
  const u = userId && db.prepare('SELECT lang FROM users WHERE id = ?').get(userId)
  if (u) return u.lang
  return /^pl/i.test(req.headers['accept-language'] ?? '') ? 'pl' : 'ru'
}

/** Удаляет компанию целиком: базу, фото, видео и все аккаунты */
function deleteOrg(id) {
  closeOrg(id)
  rmSync(join(DATA, 'orgs', id), { recursive: true, force: true })
  db.exec('BEGIN')
  try {
    revokeSessions('user_id IN (SELECT id FROM users WHERE org_id = ?)', id)
    db.prepare('DELETE FROM tokens WHERE user_id IN (SELECT id FROM users WHERE org_id = ?)').run(id)
    db.prepare('DELETE FROM users WHERE org_id = ?').run(id)
    db.prepare('DELETE FROM orgs WHERE id = ?').run(id)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

const orgSummary = (org) => {
  const owner = db.prepare('SELECT name, login, email FROM users WHERE id = ?').get(org.owner_id)
  const users = db.prepare('SELECT COUNT(*) AS n, MAX(s.last_seen) AS seen FROM users u LEFT JOIN sessions s ON s.user_id = u.id WHERE u.org_id = ?').get(org.id)
  let orders = 0
  try {
    orders = orgStore(org.id).db.prepare('SELECT COUNT(*) AS n FROM orders WHERE deleted = 0').get().n
  } catch {
    /* папки компании нет */
  }
  return {
    id: org.id, name: org.name, created: org.created, blocked: !!org.blocked, pro: !!org.pro, plan: planOf(org), trialUntil: org.trial_until, paidUntil: org.paid_until,
    owner: owner ? { name: owner.name, login: owner.login, email: owner.email ?? '' } : null,
    users: db.prepare('SELECT COUNT(*) AS n FROM users WHERE org_id = ?').get(org.id).n,
    orders, lastSeen: users.seen ?? 0,
  }
}

// название компании и имя попадают в письма — без ссылок, адресов и управляющих символов
const LINKISH = /https?:|www\.|@|[a-z0-9-]\.(?:[a-z]{2,}|xn--)(?:[/\s]|$)|[\u0000-\u001f\u007f<>]/i
const goodCompany = (s) => s.length >= 2 && !LINKISH.test(s)
const goodName = (s) => !LINKISH.test(s)

const aiLimit = (u) => {
  if (limited('ai:' + u.orgId, AI_PER_DAY, 86400_000)) throw new HttpError(429, 'Распознавание: дневной лимит компании исчерпан', 'ai_limit')
  if (aiUsed(u.orgId) >= AI_PER_MONTH) throw new HttpError(429, `ИИ: ${AI_PER_MONTH} вызовов в месяц исчерпаны`, 'ai_month')
  bump('ai:' + u.orgId, 86400_000)
  db.prepare('INSERT INTO ai_usage (org_id, month, n) VALUES (?, ?, 1) ON CONFLICT(org_id, month) DO UPDATE SET n = n + 1').run(u.orgId, aiMonth())
}
const inviteLimit = (u) => rateLimit('invite:' + u.orgId, INVITES_PER_DAY, 86400_000)
// письма по запросу без входа: ответ одинаковый, даже если лимит на адрес исчерпан
// и не ждём отправки: по времени ответа тоже не узнать, есть ли такой адрес
function mailBackground(req, user, kind, text = kind) {
  mailUser(req, user, kind, user.email, text).catch((e) => log(`письмо не отправлено (${e.code ?? e.message}): ${text} → ${maskEmail(user.email)}`))
}

// --- подписки Stripe → тариф компании ---
// после конца оплаченного периода — ещё 3 дня: Stripe повторяет неудачные списания
const PAY_GRACE_MS = 3 * 86400_000
function applySubscription(orgId, sub) {
  const org = orgId && db.prepare('SELECT * FROM orgs WHERE id = ?').get(orgId)
  if (!org) return log('Stripe: подписка без компании', sub.id)
  const live = ['active', 'trialing', 'past_due'].includes(sub.status)
  // past_due — срок не продлеваем, пусть Stripe попробует списать снова
  const until = sub.status === 'past_due' ? org.paid_until : live ? periodEnd(sub) + PAY_GRACE_MS : Math.min(org.paid_until, now())
  const status = live && sub.cancel_at_period_end ? 'canceling' : sub.status
  db.prepare('UPDATE orgs SET stripe_customer = ?, stripe_sub = ?, sub_status = ?, sub_period = ?, paid_until = ? WHERE id = ?')
    .run(typeof sub.customer === 'string' ? sub.customer : (sub.customer?.id ?? org.stripe_customer), sub.id, status, periodOf(sub), until, org.id)
  log(`Stripe: «${org.name}» — ${status}, оплачено до ${new Date(until).toISOString().slice(0, 10)}`)
}

const orgOfStripe = (obj) =>
  obj.metadata?.org_id ?? db.prepare('SELECT id FROM orgs WHERE stripe_customer = ?').get(typeof obj.customer === 'string' ? obj.customer : '')?.id

async function handleStripeEvent(ev) {
  const o = ev.data?.object ?? {}
  switch (ev.type) {
    case 'checkout.session.completed':
      if (o.mode !== 'subscription' || !o.subscription) return
      if (o.client_reference_id) db.prepare('UPDATE orgs SET stripe_customer = ? WHERE id = ?').run(o.customer, o.client_reference_id)
      return applySubscription(o.client_reference_id ?? orgOfStripe(o), await stripe('GET', `/subscriptions/${o.subscription}`))
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return applySubscription(orgOfStripe(o), o)
    case 'invoice.paid': {
      const subId = o.subscription ?? o.parent?.subscription_details?.subscription
      if (!subId) return
      const sub = await stripe('GET', `/subscriptions/${subId}`)
      return applySubscription(orgOfStripe(sub), sub)
    }
  }
}

const routes = {
  'GET /api/health': () => ({ ok: true }),

  // что умеет сервер — без входа
  'GET /api/info': () => ({ registration: REGISTRATION }),

  'POST /api/login': async (req) => {
    const key = 'login:' + clientIp(req)
    if (limited(key, MAX_ATTEMPTS, LOGIN_WINDOW)) throw new HttpError(429, 'Слишком много попыток, подождите 15 минут', 'too_many')
    const { login, password, code } = await readJson(req, MAX_FORM)
    const l = String(login ?? '').trim().toLowerCase().slice(0, 254)
    // и на аккаунт — подбор пароля с множества адресов
    const userKey = 'login-user:' + l
    const u = l ? userRow('u.login = ? OR u.email = ?', l, l) : null
    // аккаунт подбирают с разных адресов — блокируем новые адреса, а с тех, откуда уже входили, пускаем:
    // иначе чужой человек мог бы закрыть вход владельцу
    const knownIp = u && db.prepare('SELECT 1 FROM sessions WHERE user_id = ? AND ip = ?').get(u.id, clientIp(req))
    if (l && !knownIp && limited(userKey, MAX_USER_ATTEMPTS, 3600_000)) throw new HttpError(429, 'Слишком много попыток, подождите 15 минут', 'too_many')
    // проверка пароля и для несуществующего логина — по времени ответа не узнать, есть ли такой
    const ok = checkPass(String(password ?? ''), u?.pass || DUMMY_PASS)
    if (!u || u.disabled || !u.pass || !ok) {
      bump(key, LOGIN_WINDOW)
      if (l) bump(userKey, 3600_000)
      throw new HttpError(401, 'Неверный логин или пароль', 'login_failed')
    }
    // пароль верный, но включён двухфакторный вход: без кода — просим его, неверный код — как неверный пароль
    if (u.totp) {
      if (!code) throw new HttpError(401, 'Введите код из приложения-аутентификатора', 'totp_required')
      if (!checkSecondFactor(u, code)) {
        bump(key, LOGIN_WINDOW)
        bump(userKey, 3600_000)
        throw new HttpError(401, 'Неверный код', 'totp_failed')
      }
    }
    clearLimit(key)
    if (!knownIp) clearLimit(userKey)
    if (u.email && !u.email_verified) throw new HttpError(403, 'Подтвердите email — ссылка в письме', 'unverified')
    if (u.blocked && !u.platform) throw new HttpError(403, 'Компания заблокирована', 'blocked')
    const token = randomBytes(32).toString('base64url')
    db.prepare('INSERT INTO sessions (token, user_id, created, last_seen, ip) VALUES (?, ?, ?, ?, ?)').run(sha(token), u.id, now(), now(), clientIp(req))
    log(`вход: ${u.login} (${u.org_name})`)
    return { token, user: userInfo(u) }
  },

  // новая компания и её владелец; войти можно после подтверждения email
  'POST /api/register': async (req) => {
    if (!REGISTRATION) throw new HttpError(403, 'Регистрация закрыта', 'registration_closed')
    const b = await readJson(req, MAX_FORM)
    const company = String(b.company ?? '').trim().slice(0, 100)
    const name = String(b.name ?? '').trim().slice(0, 100)
    const email = normEmail(b.email)
    const password = String(b.password ?? '')
    const lang = b.lang === 'pl' ? 'pl' : 'ru'
    if (!goodCompany(company)) throw new HttpError(400, 'Укажите название компании', 'company')
    if (name.length > 0 && !goodName(name)) throw new HttpError(400, 'Имя без ссылок и адресов', 'bad_name')
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Неверный email', 'bad_email')
    if (password.length < PASS_MIN) throw new HttpError(400, `Пароль — минимум ${PASS_MIN} символов`, 'weak_password')
    if (!b.accept) throw new HttpError(400, 'Нужно принять условия', 'terms')
    rateLimit('register:' + clientIp(req), REGISTER_PER_HOUR, 3600_000)
    // email уже занят — отвечаем так же, как при успехе (по ответу не узнать, чей это адрес),
    // а владельцу адреса пишем, что аккаунт уже есть, со ссылкой «задать новый пароль»
    let taken = userRow('u.email = ? OR u.login = ?', email, email)
    // неподтверждённое приглашение другой фирмы не «занимает» чужой адрес: владелец адреса регистрируется сам
    if (taken && !taken.pass && !taken.email_verified && taken.owner_id !== taken.id) {
      log(`регистрация поверх неподтверждённого приглашения: ${maskEmail(email)} (было в «${taken.org_name}»)`)
      db.prepare('DELETE FROM tokens WHERE user_id = ?').run(taken.id)
      db.prepare('DELETE FROM users WHERE id = ?').run(taken.id)
      taken = null
    }
    if (taken) {
      // ещё не подтверждён — повторяем письмо с подтверждением
      if (taken.email && !taken.disabled)
        if (taken.pass && !taken.email_verified) mailBackground(req, taken, 'verify')
        else mailBackground(req, taken, taken.pass ? 'reset' : 'invite', 'exists')
      return { ok: true }
    }
    const orgId = newId()
    const userId = newId()
    db.exec('BEGIN')
    try {
      db.prepare('INSERT INTO orgs (id, name, created, owner_id, trial_until) VALUES (?, ?, ?, ?, ?)').run(orgId, company, now(), userId, now() + TRIAL_DAYS * 86400_000)
      db.prepare(
        'INSERT INTO users (id, org_id, login, email, name, pass, role, lang, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(userId, orgId, email, email, name, hashPass(password), 'admin', lang, now())
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    log(`регистрация: «${company}», ${maskEmail(email)}`)
    try {
      await mailUser(req, userRow('u.id = ?', userId), 'verify')
    } catch {
      throw new HttpError(502, 'Компания создана, но письмо не отправилось — нажмите «Отправить письмо ещё раз»', 'mail_failed')
    }
    return { ok: true }
  },

  // ошибка в приложении: без данных клиентов, только текст ошибки, версия и устройство. Можно и без входа
  'POST /api/errors': async (req, url) => {
    const b = await readJson(req, MAX_FORM)
    let u = null
    try {
      if (req.headers.authorization) u = auth(req, url)
    } catch {
      /* сессия кончилась — запишем как без входа */
    }
    rateLimit('errors:' + (u?.id ?? clientIp(req)), ERRORS_PER_HOUR, 3600_000)
    recordError({ source: 'app', version: b.version, device: b.device, place: b.place, message: b.message, stack: b.stack, who: u ? `${u.login}, «${u.orgName}»` : 'без входа' })
    return { ok: true }
  },

  // «Помощь» → «Написать разработчику»: письмо на SUPPORT_EMAIL (или OPERATOR_EMAIL) или в Telegram ботом.
  // Можно и без входа.
  'POST /api/support': async (req, url) => {
    const b = await readJson(req, MAX_FORM)
    const telegram = b.via === 'telegram'
    const to = process.env.SUPPORT_EMAIL || process.env.OPERATOR_EMAIL
    if (telegram ? !telegramReady() : !to) throw new HttpError(503, 'Канал поддержки не настроен', telegram ? 'no_telegram' : 'no_support')
    const message = String(b.message ?? '').trim().slice(0, 5000)
    const contact = String(b.contact ?? '').trim().slice(0, 200)
    if (message.length < 3) throw new HttpError(400, 'Пустое сообщение', 'empty')
    let u = null
    try {
      if (req.headers.authorization) u = auth(req, url)
    } catch {
      /* сессия кончилась — отправим как без входа */
    }
    rateLimit('support:' + (u?.id ?? clientIp(req)), SUPPORT_PER_HOUR, 3600_000)
    const short = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n) || '—'
    const info = [
      ['От', u ? `${u.name || u.login} (${u.login}${u.email ? ', ' + u.email : ''}), компания «${u.orgName}»` : 'без входа в общую базу'],
      ['Связаться', contact || '—'],
      ['Версия', short(b.version, 40)],
      ['Устройство', short(b.device, 200)],
      ['Язык', short(b.lang, 10)],
      ['IP', clientIp(req)],
    ]
    const replyTo = EMAIL_RE.test(contact) ? contact : u?.email || undefined
    const from = u ? u.orgName : 'пользователя без входа'
    const text = `${message}\n\n---\n${info.map(([k, v]) => `${k}: ${v}`).join('\n')}`
    try {
      if (telegram) await sendTelegram(`📩 Windauto: сообщение от ${from}\n\n${text}`, log)
      else await sendMail({ to, subject: `Windauto: сообщение от ${from}`, text, replyTo }, log)
    } catch {
      throw new HttpError(502, 'Сообщение не отправилось — попробуйте позже', 'mail_failed')
    }
    log(`сообщение в поддержку (${telegram ? 'Telegram' : 'e-mail'}) от ${u ? u.login + ' / ' + u.orgName : clientIp(req)}`)
    return { ok: true }
  },

  'POST /api/verify/resend': async (req) => {
    rateLimit('mail:' + clientIp(req), 5, 15 * 60_000)
    const email = normEmail((await readJson(req, MAX_FORM)).email)
    const u = email ? userRow('u.email = ?', email) : null
    if (u && u.pass && !u.email_verified) mailBackground(req, u, 'verify')
    // одинаковый ответ — по нему не узнать, есть ли такой email
    return { ok: true }
  },

  'POST /api/password/forgot': async (req) => {
    rateLimit('mail:' + clientIp(req), 5, 15 * 60_000)
    const l = normEmail((await readJson(req, MAX_FORM)).login)
    const u = l ? userRow('u.email = ? OR u.login = ?', l, l) : null
    // приглашённый, но ещё не задавший пароль, получает приглашение заново
    if (u?.email && !u.disabled) mailBackground(req, u, u.pass ? 'reset' : 'invite')
    return { ok: true }
  },

  // ссылка из письма «подтвердите email» (при регистрации или смене email)
  'GET /auth/verify': (req, url, res) => {
    const tok = findToken(url.searchParams.get('t'), ['verify', 'email'])
    const lang = langOf(req, url, tok?.user_id)
    if (!tok) return sendHtml(res, 400, messagePage(lang, pageText(lang).badLink, false))
    if (tok.kind === 'email') {
      const e = db.prepare('SELECT new_email FROM users WHERE id = ?').get(tok.user_id)?.new_email
      // пока шло письмо, адрес мог занять кто-то другой
      const taken = e && db.prepare('SELECT 1 FROM users WHERE (email = ? OR login = ?) AND id != ?').get(e, e, tok.user_id)
      if (!e || taken) return sendHtml(res, 400, messagePage(lang, pageText(lang).badLink, false))
      db.prepare('UPDATE users SET email = new_email, new_email = NULL WHERE id = ?').run(tok.user_id)
    }
    db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(tok.user_id)
    db.prepare('DELETE FROM tokens WHERE hash = ?').run(tok.hash)
    log(`email подтверждён: ${tok.user_id}`)
    return sendHtml(res, 200, messagePage(lang, pageText(lang).verified))
  },

  // сюда Stripe возвращает после оплаты, отмены или портала
  'GET /auth/paid': (req, url, res) => {
    const lang = langOf(req, url)
    const t = pageText(lang)
    const cancel = url.searchParams.has('cancel')
    return sendHtml(res, 200, messagePage(lang, cancel ? t.payCancel : url.searchParams.has('portal') ? t.portal : t.paid, !cancel))
  },

  // ссылка из письма «новый пароль» или приглашения сотрудника
  'GET /auth/reset': (req, url, res) => {
    const t = url.searchParams.get('t')
    const tok = findToken(t, ['reset', 'invite'])
    const lang = langOf(req, url, tok?.user_id)
    if (!tok) return sendHtml(res, 400, messagePage(lang, pageText(lang).badLink, false))
    const u = db.prepare('SELECT email FROM users WHERE id = ?').get(tok.user_id)
    return sendHtml(res, 200, passwordPage(lang, { token: t, kind: tok.kind, email: u?.email }))
  },

  'POST /auth/reset': async (req, url, res) => {
    const form = new URLSearchParams((await readBody(req, 10_000)).toString('utf8'))
    const t = form.get('t')
    const tok = findToken(t, ['reset', 'invite'])
    const lang = langOf(req, url, tok?.user_id)
    const txt = pageText(lang)
    if (!tok) return sendHtml(res, 400, messagePage(lang, txt.badLink, false))
    const password = form.get('password') ?? ''
    const again = (error) => {
      const u = db.prepare('SELECT email FROM users WHERE id = ?').get(tok.user_id)
      return sendHtml(res, 400, passwordPage(lang, { token: t, kind: tok.kind, email: u?.email, error }))
    }
    if (password.length < PASS_MIN) return again(txt.short)
    if (password !== form.get('password2')) return again(txt.mismatch)
    // ссылка пришла на почту — значит, email настоящий
    db.prepare('UPDATE users SET pass = ?, email_verified = 1 WHERE id = ?').run(hashPass(password), tok.user_id)
    db.prepare("DELETE FROM tokens WHERE user_id = ? AND kind IN ('reset', 'invite')").run(tok.user_id)
    revokeSessions('user_id = ?', tok.user_id)
    log(`пароль задан по ссылке (${tok.kind}): ${tok.user_id}`)
    return sendHtml(res, 200, messagePage(lang, txt.saved))
  },

  'GET /legal/privacy': (req, url, res) => sendHtml(res, 200, legalPage('privacy', url.searchParams.get('lang') === 'ru' ? 'ru' : 'pl')),
  'GET /legal/terms': (req, url, res) => sendHtml(res, 200, legalPage('terms', url.searchParams.get('lang') === 'ru' ? 'ru' : 'pl')),

  'POST /api/logout': (req, url) => {
    const u = auth(req, url)
    db.prepare('DELETE FROM sessions WHERE token = ?').run(u.token)
    return { ok: true }
  },

  // выйти на всех остальных устройствах (телефон потерян, уволенный сотрудник знал пароль)
  'POST /api/logout/others': (req, url) => {
    const u = auth(req, url)
    const n = revokeSessions('user_id = ? AND token != ?', u.id, u.token)
    for (const r of u.org.listeners) if (r.userId === u.id && r.token !== u.token) r.end()
    log(`выход на других устройствах: ${u.login}, сессий: ${n}`)
    return { ok: true, closed: n }
  },

  // тариф компании: что входит, сколько использовано, можно ли оплатить
  'GET /api/plan': (req, url) => {
    const u = auth(req, url)
    const org = db.prepare('SELECT * FROM orgs WHERE id = ?').get(u.orgId)
    return {
      plan: u.plan, trialUntil: org.trial_until, paidUntil: org.paid_until, status: org.sub_status ?? '', period: org.sub_period ?? '',
      customer: Boolean(org.stripe_customer), canPay: stripeReady() && Boolean(process.env.STRIPE_PRICE_MONTH),
      prices: { month: Number(process.env.PRICE_MONTH_PLN ?? 79), year: Number(process.env.PRICE_YEAR_PLN ?? 790) },
      usage: { bytes: u.org.bytes, quota: quotaOf(u), users: activeUsers(u.orgId), maxUsers: u.pro ? 0 : FREE_USERS, ai: aiUsed(u.orgId), maxAi: u.pro ? AI_PER_MONTH : 0 },
      trialDays: TRIAL_DAYS, historyDays: u.pro ? 0 : FREE_HISTORY_DAYS,
    }
  },

  // оплата: страница Stripe Checkout (карта, BLIK); остаток пробного периода сохраняется
  'POST /api/billing/checkout': async (req, url) => {
    const u = auth(req, url)
    adminOnly(u)
    if (!stripeReady()) throw new HttpError(503, 'Оплата ещё не настроена', 'no_billing')
    // from: web — вернуть прямо в приложение на сайте; иначе (APK) — страница «вернитесь в приложение»
    const { period, from } = await readJson(req, MAX_FORM)
    const price = period === 'year' ? process.env.STRIPE_PRICE_YEAR : process.env.STRIPE_PRICE_MONTH
    if (!price) throw new HttpError(400, 'Нет такого тарифа', 'bad_period')
    rateLimit('checkout:' + u.orgId, 20, 3600_000)
    const org = db.prepare('SELECT * FROM orgs WHERE id = ?').get(u.orgId)
    if (org.paid_until > now() && ['active', 'trialing', 'past_due'].includes(org.sub_status)) throw new HttpError(409, 'Подписка уже оформлена', 'already_paid')
    const base = baseUrl(req)
    const trialLeft = org.trial_until - now()
    const session = await stripe('POST', '/checkout/sessions', {
      mode: 'subscription',
      line_items: [{ price, quantity: 1 }],
      client_reference_id: org.id,
      metadata: { org_id: org.id },
      subscription_data: {
        metadata: { org_id: org.id },
        // пробный период ещё идёт — первое списание в его конце, а не сейчас
        trial_end: trialLeft > 2 * 86400_000 ? Math.floor(org.trial_until / 1000) : undefined,
        default_tax_rates: process.env.STRIPE_TAX_RATE ? [process.env.STRIPE_TAX_RATE] : undefined,
      },
      ...(org.stripe_customer ? { customer: org.stripe_customer, customer_update: { name: 'auto', address: 'auto' } } : { customer_email: u.email || undefined }),
      billing_address_collection: 'required',
      tax_id_collection: { enabled: true },
      automatic_tax: process.env.STRIPE_AUTOMATIC_TAX === '1' ? { enabled: true } : undefined,
      allow_promotion_codes: true,
      locale: u.lang === 'pl' ? 'pl' : u.lang === 'ru' ? 'ru' : 'auto',
      success_url: from === 'web' ? `${base}/#/plan` : `${base}/auth/paid?lang=${u.lang}`,
      cancel_url: from === 'web' ? `${base}/#/plan` : `${base}/auth/paid?lang=${u.lang}&cancel=1`,
    })
    return { url: session.url }
  },

  // управление подпиской (смена карты, отмена, фактуры) — портал Stripe
  'POST /api/billing/portal': async (req, url) => {
    const u = auth(req, url)
    adminOnly(u)
    if (!stripeReady()) throw new HttpError(503, 'Оплата ещё не настроена', 'no_billing')
    const org = db.prepare('SELECT stripe_customer FROM orgs WHERE id = ?').get(u.orgId)
    if (!org.stripe_customer) throw new HttpError(404, 'Подписки ещё нет', 'no_customer')
    const { from } = await readJson(req, MAX_FORM)
    const back = from === 'web' ? `${baseUrl(req)}/#/plan` : `${baseUrl(req)}/auth/paid?lang=${u.lang}&portal=1`
    const session = await stripe('POST', '/billing_portal/sessions', { customer: org.stripe_customer, return_url: back })
    return { url: session.url }
  },

  // уведомления Stripe об оплатах — без входа, по подписи
  'POST /api/billing/webhook': async (req) => {
    const raw = (await readBody(req, 1024 * 1024)).toString('utf8')
    const ev = verifyWebhook(raw, req.headers['stripe-signature'])
    if (!ev) throw new HttpError(400, 'Неверная подпись')
    // Stripe может прислать одно событие несколько раз
    if (db.prepare('SELECT 1 FROM stripe_events WHERE id = ?').get(ev.id)) return { ok: true, duplicate: true }
    await handleStripeEvent(ev)
    db.prepare('INSERT INTO stripe_events (id, at) VALUES (?, ?)').run(ev.id, now())
    return { ok: true }
  },

  'GET /api/me': (req, url) => {
    const { token: _, org: __, ...u } = auth(req, url)
    return { user: u }
  },

  'POST /api/password': async (req, url) => {
    const u = auth(req, url)
    const { oldPassword, newPassword } = await readJson(req, MAX_FORM)
    checkMyPass(u, oldPassword)
    if (String(newPassword ?? '').length < PASS_MIN) throw new HttpError(400, `Пароль — минимум ${PASS_MIN} символов`, 'weak_password')
    db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(hashPass(newPassword), u.id)
    revokeSessions('user_id = ? AND token != ?', u.id, u.token)
    return { ok: true }
  },

  // свой email: письмо со ссылкой на новый адрес, сменится после перехода по ней
  'POST /api/me/email': async (req, url) => {
    const u = auth(req, url)
    rateLimit('email:' + u.id, 5, 15 * 60_000)
    const { email, password } = await readJson(req, MAX_FORM)
    const e = normEmail(email)
    if (!EMAIL_RE.test(e)) throw new HttpError(400, 'Неверный email', 'bad_email')
    checkMyPass(u, password)
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id)
    if (e === row.email && row.email_verified) return { ok: true, newEmail: '' }
    if (db.prepare('SELECT 1 FROM users WHERE (email = ? OR login = ?) AND id != ?').get(e, e, u.id))
      throw new HttpError(409, 'Этот email уже зарегистрирован', 'email_taken')
    db.prepare('UPDATE users SET new_email = ? WHERE id = ?').run(e, u.id)
    await mailUser(req, row, 'email', e)
    log(`смена email: ${row.login} → ${maskEmail(e)}`)
    return { ok: true, newEmail: e }
  },

  // двухфакторный вход: 1) секрет (с паролем), 2) включить первым кодом из приложения → запасные коды
  'POST /api/me/totp/setup': async (req, url) => {
    const u = auth(req, url)
    const { password } = await readJson(req, MAX_FORM)
    checkMyPass(u, password)
    const secret = base32(randomBytes(20))
    db.prepare('UPDATE users SET totp_pending = ? WHERE id = ?').run(secret, u.id)
    const label = encodeURIComponent(`Windauto:${u.email || u.login}`)
    return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=Windauto&algorithm=SHA1&digits=6&period=30` }
  },

  'POST /api/me/totp/enable': async (req, url) => {
    const u = auth(req, url)
    rateLimit('totp:' + u.id, 10, 15 * 60_000)
    const { code } = await readJson(req, MAX_FORM)
    const row = db.prepare('SELECT totp_pending FROM users WHERE id = ?').get(u.id)
    const step = row.totp_pending ? totpStep(row.totp_pending, code) : 0
    if (!step) throw new HttpError(400, 'Неверный код', 'totp_failed')
    const recovery = Array.from({ length: 8 }, () => {
      const c = randomBytes(5).toString('hex').slice(0, 8)
      return `${c.slice(0, 4)}-${c.slice(4)}`
    })
    db.prepare('UPDATE users SET totp = totp_pending, totp_pending = NULL, totp_step = ?, totp_recovery = ? WHERE id = ?').run(
      step, JSON.stringify(recovery.map(recoveryHash)), u.id,
    )
    log(`двухфакторный вход включён: ${u.login}`)
    return { ok: true, recovery }
  },

  'POST /api/me/totp/disable': async (req, url) => {
    const u = auth(req, url)
    const { password, code } = await readJson(req, MAX_FORM)
    checkMyPass(u, password)
    rateLimit('totp:' + u.id, 10, 15 * 60_000)
    if (!checkSecondFactor(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id), code)) throw new HttpError(400, 'Неверный код', 'totp_failed')
    db.prepare('UPDATE users SET totp = NULL, totp_pending = NULL, totp_recovery = NULL, totp_step = 0 WHERE id = ?').run(u.id)
    log(`двухфакторный вход выключен: ${u.login}`)
    return { ok: true }
  },

  // фото (JPEG base64) → VIN, номер, техпаспорт или формула краски
  'POST /api/recognize': async (req, url) => {
    const u = auth(req, url)
    proOnly(u)
    if (!ai) throw new HttpError(503, 'Распознавание не настроено на сервере (нет ANTHROPIC_API_KEY)')
    aiLimit(u)
    const { kind, image, images } = JSON.parse((await readBody(req, MAX_RECOGNIZE)).toString('utf8') || '{}')
    if (!Object.hasOwn(RECOGNIZE, kind)) throw new HttpError(400, 'kind: vin, plate, doc, formula или undercoat')
    const list = Array.isArray(images) ? images : [image]
    if (!list.length || list.some((x) => typeof x !== 'string' || !x)) throw new HttpError(400, 'Нет фото')
    if (list.length > (RECOGNIZE[kind].maxImages ?? 1)) throw new HttpError(400, 'Слишком много фото')
    try {
      const out = await recognize(kind, list)
      if (kind === 'formula') {
        // модель (или запасная модель) изредка отходит от схемы — приводим к {layers:[{name, lines:[]}]}
        const ok = Array.isArray(out.layers) && out.layers.every((l) => l && Array.isArray(l.lines))
        if (!ok) log('распознавание formula: ответ не по схеме', JSON.stringify(out).slice(0, 300))
        out.layers = (Array.isArray(out.layers) ? out.layers : out.lines ? [{ name: '', lines: out.lines }] : [])
          .filter((l) => l && typeof l === 'object')
          .map((l) => ({
            name: typeof l.name === 'string' ? l.name : '',
            layer: [1, 2].includes(l.layer) ? l.layer : 0,
            lines: Array.isArray(l.lines) ? l.lines : [],
          }))
      }
      const read = kind === 'doc' ? out.vin || out.plate : kind === 'formula' ? out.layers?.length : kind === 'undercoat' ? out.undercoat || out.white || out.black : out.value
      log(`распознавание ${kind}: ${u.login} → ${read ? 'прочитано' : '—'}`)
      return out
    } catch (e) {
      if (e instanceof HttpError) throw e
      if (e instanceof Anthropic.RateLimitError) throw new HttpError(429, 'Распознавание перегружено, попробуйте через минуту')
      if (e instanceof Anthropic.APIError) {
        log('ошибка распознавания', e.status, e.message)
        throw new HttpError(502, 'Сервис распознавания недоступен')
      }
      throw e
    }
  },

  // голосовой ввод: текст → поля заказа, элементы и работы
  'POST /api/voice': async (req, url) => {
    const u = auth(req, url)
    proOnly(u)
    if (!ai) throw new HttpError(503, 'Разбор голоса не настроен на сервере (нет ANTHROPIC_API_KEY)')
    aiLimit(u)
    const body = await readJson(req)
    const text = String(body.text ?? '').trim()
    if (!text) throw new HttpError(400, 'Пустой текст')
    if (text.length > 4000) throw new HttpError(400, 'Слишком длинный текст')
    const input = { text, elements: idList(body.elements, 100), works: idList(body.works, 30), damages: idList(body.damages, 30) }
    try {
      const out = await parseVoice(input)
      log(`голос: ${u.login}, ${text.length} симв. → ${out.elements.length} эл.`)
      return out
    } catch (e) {
      if (e instanceof HttpError) throw e
      if (e instanceof Anthropic.RateLimitError) throw new HttpError(429, 'Разбор голоса перегружен, попробуйте через минуту')
      if (e instanceof Anthropic.APIError) {
        log('ошибка разбора голоса', e.status, e.message)
        throw new HttpError(502, 'Сервис разбора голоса недоступен')
      }
      throw e
    }
  },

  // ссылка «оцените ремонт» для клиента; прежняя ссылка по этому заказу перестаёт работать
  'POST /api/reviews/link': async (req, url) => {
    const u = auth(req, url)
    proOnly(u)
    const { orderId, lang } = await readJson(req, MAX_FORM)
    const row = typeof orderId === 'string' && u.org.db.prepare('SELECT deleted FROM orders WHERE id = ?').get(orderId)
    // заказ должен уже быть на сервере — иначе клиенту нечего показать
    if (!row || row.deleted) throw new HttpError(404, 'Заказ ещё не на сервере — дождитесь синхронизации', 'no_order')
    rateLimit('review:' + u.orgId, REVIEW_LINKS_PER_DAY, 86400_000)
    const token = randomBytes(18).toString('base64url')
    db.prepare('DELETE FROM review_links WHERE org_id = ? AND order_id = ?').run(u.orgId, orderId)
    db.prepare('INSERT INTO review_links (hash, org_id, order_id, lang, created) VALUES (?, ?, ?, ?, ?)').run(
      sha(token), u.orgId, orderId, REVIEW_LANGS.includes(lang) ? lang : 'pl', now(),
    )
    u.org.db
      .prepare('INSERT INTO reviews (order_id, sent_at) VALUES (?, ?) ON CONFLICT(order_id) DO UPDATE SET sent_at = excluded.sent_at')
      .run(orderId, now())
    return { url: `${baseUrl(req)}/r/${token}` }
  },

  // отзывы клиентов компании
  'GET /api/reviews': (req, url) => {
    const u = auth(req, url)
    const reviews = u.org.db
      .prepare('SELECT order_id, sent_at, stars, comment, at FROM reviews')
      .all()
      .map((r) => ({ orderId: r.order_id, sentAt: r.sent_at, stars: r.stars ?? 0, comment: r.comment, at: r.at ?? 0 }))
    return { reviews }
  },

  // забрать изменения своей компании, новее since
  'GET /api/sync': (req, url) => {
    const { org: o } = auth(req, url)
    const since = Number(url.searchParams.get('since') ?? 0)
    const orders = o.db
      .prepare('SELECT id, data, updated_at, deleted FROM orders WHERE rev > ? ORDER BY rev')
      .all(since)
      .map((r) => ({ id: r.id, updatedAt: r.updated_at, deleted: !!r.deleted, data: r.deleted ? null : JSON.parse(r.data) }))
    const s = o.db.prepare("SELECT data, updated_at FROM shared WHERE key = 'settings' AND rev > ?").get(since)
    return { rev: currentRev(o), orders, settings: s ? { data: JSON.parse(s.data), updatedAt: s.updated_at } : null }
  },

  // отправить свои изменения. Если на сервере версия, которую телефон ещё не видел, —
  // сливаем по полям (у каждого поля своё время изменения) и возвращаем результат в merged.
  // Там же — заказы, которым сервер выдал номер.
  'POST /api/sync': async (req, url) => {
    const u = auth(req, url)
    const o = u.org
    // приложение синхронизирует раз в несколько секунд; больше — это уже не телефон
    rateLimit('sync:' + u.id, 120, 60_000)
    const { orders = [], settings } = await readJson(req)
    if (!Array.isArray(orders)) throw new HttpError(400, 'orders — список')
    const accepted = []
    const rejected = []
    const merged = []
    // удаление чужого заказа сотрудником — не принято, заказ вернётся на телефон
    const denied = []
    let changed = false
    const full = dbBytes(o) > ORG_DB_MAX
    const isAdmin = u.role === 'admin'
    // кто создал заказ: сотрудник удаляет только свои
    const author = o.db.prepare("SELECT user_id FROM history WHERE order_id = ? AND action = 'create' ORDER BY id LIMIT 1")
    const asRemote = (row) => ({ id: row.id, updatedAt: row.updated_at, deleted: !!row.deleted, data: row.deleted ? null : JSON.parse(row.data) })
    o.db.exec('BEGIN')
    try {
      const get = o.db.prepare('SELECT id, data, updated_at, deleted FROM orders WHERE id = ?')
      const put = o.db.prepare(
        `INSERT INTO orders (id, data, updated_at, deleted, rev, updated_by) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at,
           deleted = excluded.deleted, rev = excluded.rev, updated_by = excluded.updated_by, trash = NULL, deleted_at = NULL`,
      )
      // удалённый заказ уходит в корзину: данные остаются ещё TRASH_DAYS дней
      const toTrash = o.db.prepare(
        `UPDATE orders SET data = NULL, updated_at = ?, deleted = 1, rev = ?, updated_by = ?, trash = ?, deleted_at = ? WHERE id = ?`,
      )
      for (const x of orders) {
        if (typeof x?.id !== 'string' || !x.id || x.id.length > 100 || typeof x.updatedAt !== 'number') continue
        const cur = get.get(x.id)
        const curData = cur && !cur.deleted ? { ...JSON.parse(cur.data), updatedAt: cur.updated_at } : null

        if (x.deleted) {
          // заказ правили после того, как телефон его удалил, — удаление отклоняем
          if (cur && cur.updated_at > x.updatedAt) {
            rejected.push(asRemote(cur))
            continue
          }
          if (cur && !cur.deleted && !isAdmin) {
            const by = author.get(x.id)?.user_id
            const tooMany = limited('del:' + u.id, STAFF_DELETES_PER_HOUR, 3600_000)
            // автор неизвестен (заказ из старой базы, до истории) — удаляет только администратор
            if (by !== u.id || tooMany) {
              log(`удаление отклонено (${tooMany ? 'лимит' : 'чужой заказ'}): ${u.login}, заказ ${x.id}`)
              rejected.push(asRemote(cur))
              denied.push(x.id)
              continue
            }
            bump('del:' + u.id, 3600_000)
          }
          if (cur && !cur.deleted) {
            toTrash.run(x.updatedAt, nextRev(o), u.id, cur.data, now(), x.id)
            addHistory(o, x.id, u.id, 'delete', [])
            changed = true
          } else if (!cur) put.run(x.id, null, x.updatedAt, 1, nextRev(o), u.id)
          accepted.push(x.id)
          continue
        }

        if (!isObj(x.data)) continue
        const bad = badOrder(x.data)
        if (bad) {
          log(`заказ не принят (поле ${bad} неверного вида): ${u.login}, ${x.id}`)
          continue
        }
        // огромный заказ (фото внутри текста) или база компании переполнена — не принимаем;
        // на телефоне заказ остаётся неотправленным
        if (full || JSON.stringify(x.data).length > MAX_ORDER) {
          log(`заказ не принят (${full ? 'база компании заполнена' : 'слишком большой'}): ${u.login}, ${x.id}`)
          continue
        }
        // удалён на сервере позже этой правки
        if (cur?.deleted && cur.updated_at > x.updatedAt) {
          rejected.push(asRemote(cur))
          continue
        }
        const incoming = { ...x.data, id: x.id, updatedAt: x.updatedAt }
        let data = curData ? mergeOrders(curData, incoming) : incoming
        let byServer = !sameOrder(data, incoming)
        // запись на приёмку без приехавшей машины — номер выдадим, когда приедет
        const planned = data.booking && typeof data.booking === 'object' && !data.booking.arrived
        if (!data.number && !planned) {
          data.number = nextNumber(o, new Date(data.booking?.arrived || data.createdAt || now()).getFullYear())
          data._ft = { ...data._ft, number: now() }
          byServer = true
        } else noteNumber(o, data.number)

        // ничего нового — не пишем и не будим другие телефоны
        if (curData && sameOrder(curData, data)) {
          if (byServer) merged.push({ id: x.id, updatedAt: cur.updated_at, deleted: false, data: curData })
          else accepted.push(x.id)
          continue
        }
        // результат отличается от присланного — новая отметка, чтобы его забрали все
        if (byServer) data.updatedAt = Math.max(data.updatedAt, cur?.updated_at ?? 0) + 1
        put.run(x.id, JSON.stringify(data), data.updatedAt, 0, nextRev(o), u.id)
        if (curData) addHistory(o, x.id, u.id, byServer && cur.updated_at > x.updatedAt ? 'merge' : 'update', describeChanges(curData, data))
        else addHistory(o, x.id, u.id, 'create', [])
        changed = true
        if (byServer) merged.push({ id: x.id, updatedAt: data.updatedAt, deleted: false, data })
        else accepted.push(x.id)
      }
      if (settings && typeof settings.updatedAt === 'number' && u.role === 'admin' && JSON.stringify(settings.data ?? null).length <= MAX_ORDER) {
        const cur = o.db.prepare("SELECT updated_at FROM shared WHERE key = 'settings'").get()
        if (!cur || cur.updated_at <= settings.updatedAt) {
          o.db.prepare(
            `INSERT INTO shared (key, data, updated_at, rev) VALUES ('settings', ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, rev = excluded.rev`,
          ).run(JSON.stringify(settings.data), settings.updatedAt, nextRev(o))
          changed = true
        }
      }
      o.db.exec('COMMIT')
    } catch (e) {
      o.db.exec('ROLLBACK')
      throw e
    }
    const rev = currentRev(o)
    if (changed) broadcast(o, rev)
    return { accepted, rejected, merged, denied, rev }
  },

  // корзина: удалённые заказы за последние TRASH_DAYS дней — только администратор
  'GET /api/trash': (req, url) => {
    const u = auth(req, url)
    adminOnly(u)
    const names = new Map(db.prepare('SELECT id, name, login FROM users WHERE org_id = ?').all(u.orgId).map((r) => [r.id, r.name || r.login]))
    const orders = u.org.db
      .prepare('SELECT id, trash, deleted_at, updated_by FROM orders WHERE trash IS NOT NULL ORDER BY deleted_at DESC LIMIT 500')
      .all()
      .map((r) => {
        const d = JSON.parse(r.trash)
        return {
          id: r.id, deletedAt: r.deleted_at, by: names.get(r.updated_by) ?? '—',
          number: d.number ?? '', plate: d.plate ?? '', make: d.make ?? '', model: d.model ?? '', client: d.client ?? '',
        }
      })
    return { orders, days: TRASH_DAYS }
  },

  // сотрудники компании для выбора ответственного — доступно всем в компании
  'GET /api/staff': (req, url) => {
    const u = auth(req, url)
    return {
      users: db
        .prepare('SELECT * FROM users WHERE org_id = ? AND disabled = 0 ORDER BY name, login')
        .all(u.orgId)
        .map(publicUser),
    }
  },

  'POST /api/events/ticket': (req, url) => {
    const u = auth(req, url)
    rateLimit('ticket:' + u.id, 30, 60_000)
    for (const [k, t] of eventTickets) if (t.until < now()) eventTickets.delete(k)
    const ticket = randomBytes(24).toString('base64url')
    eventTickets.set(sha(ticket), { token: bearer(req), until: now() + TICKET_MS })
    return { ticket }
  },

  'GET /api/events': (req, url, res) => {
    const u = auth(req, url)
    const o = u.org
    // старые соединения того же пользователя закрываем: открыть их без счёта нельзя
    const mine = [...o.listeners].filter((r) => r.userId === u.id)
    for (const r of mine.slice(0, Math.max(0, mine.length - MAX_EVENTS_PER_USER + 1))) {
      o.listeners.delete(r)
      r.end()
    }
    res.userId = u.id
    res.token = u.token
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    res.write(`event: rev\ndata: ${currentRev(o)}\n\n`)
    o.listeners.add(res)
    req.on('close', () => o.listeners.delete(res))
    return undefined
  },

  // Android-приложение: какая версия APK лежит на сервере (data/app/latest.json) — без входа,
  // чтобы обновиться мог и телефон, ещё не подключённый к базе
  'GET /api/app': () => {
    const info = join(APP_DIR, 'latest.json')
    if (!existsSync(info) || !existsSync(join(APP_DIR, 'windauto.apk'))) return {}
    const { versionCode, versionName } = JSON.parse(readFileSync(info, 'utf8'))
    return { versionCode, versionName, size: statSync(join(APP_DIR, 'windauto.apk')).size }
  },

  'GET /api/app/apk': (req, url, res) => {
    const path = join(APP_DIR, 'windauto.apk')
    if (!existsSync(path)) throw new HttpError(404, 'APK не выложен')
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': statSync(path).size,
      'Content-Disposition': 'attachment; filename="windauto.apk"',
      'Cache-Control': 'no-cache',
    })
    createReadStream(path).pipe(res)
    return undefined
  },

  'GET /api/users': (req, url) => {
    const me = auth(req, url)
    adminOnly(me)
    return { users: db.prepare('SELECT * FROM users WHERE org_id = ? ORDER BY created').all(me.orgId).map(publicUser) }
  },

  // сотрудник: с логином и паролем от администратора или приглашение по email (пароль задаст сам)
  'POST /api/users': async (req, url) => {
    const me = auth(req, url)
    adminOnly(me)
    const { login, name, password, role, email } = await readJson(req, MAX_FORM)
    const e = email ? normEmail(email) : ''
    if (e && !EMAIL_RE.test(e)) throw new HttpError(400, 'Неверный email', 'bad_email')
    const invite = Boolean(e) && !password
    const n = String(name ?? '').trim().slice(0, 100)
    if (!goodName(n)) throw new HttpError(400, 'Имя без ссылок и адресов', 'bad_name')
    // с паролем от администратора — свой логин; email из формы ещё не проверен, он подтверждается письмом
    // и до этого не служит для входа: иначе можно было бы занять чужой адрес
    const l = invite ? e : String(login ?? '').trim().toLowerCase()
    if (!invite && !LOGIN_RE.test(l)) throw new HttpError(400, 'Логин: 3–32 символа, латиница, цифры, . _ -', 'bad_login')
    if (!invite && String(password ?? '').length < PASS_MIN) throw new HttpError(400, `Пароль — минимум ${PASS_MIN} символов`, 'weak_password')
    // ответ «занят» показывает, что адрес есть в Windauto (у другой фирмы) — перебирать нельзя
    // (считаем только ответы «занят»: 30 в сутки на компанию)
    const checkKey = 'usercheck:' + me.orgId
    if (limited(checkKey, 30, 86400_000)) throw new HttpError(429, 'Слишком много попыток, подождите', 'too_many')
    const takenBy = (v) => {
      if (!db.prepare('SELECT 1 FROM users WHERE login = ? OR email = ?').get(v, v)) return false
      bump(checkKey, 86400_000)
      return true
    }
    if (takenBy(l)) throw new HttpError(409, 'Такой логин уже есть', 'login_taken')
    if (e && takenBy(e)) throw new HttpError(409, 'Этот email уже зарегистрирован', 'email_taken')
    userLimit(me)
    if (e) inviteLimit(me)
    const id = newId()
    db.prepare(
      'INSERT INTO users (id, org_id, login, email, new_email, email_verified, name, pass, role, lang, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, me.orgId, l, invite ? e : null, invite || !e ? null : e, invite ? 0 : 1, n, invite ? '' : hashPass(password), role === 'admin' ? 'admin' : 'staff', me.lang, now())
    try {
      if (invite) await mailUser(req, userRow('u.id = ?', id), 'invite')
      else if (e) await mailUser(req, userRow('u.id = ?', id), 'email', e)
    } catch {
      throw new HttpError(502, 'Сотрудник добавлен, но письмо не отправилось — нажмите «Отправить приглашение»', 'mail_failed')
    }
    return { user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id)) }
  },

  // своя компания
  'GET /api/org': (req, url) => {
    const u = auth(req, url)
    const org = db.prepare('SELECT * FROM orgs WHERE id = ?').get(u.orgId)
    return { org: { id: org.id, name: org.name, created: org.created, ownerId: org.owner_id } }
  },

  'PATCH /api/org': async (req, url) => {
    const u = auth(req, url)
    adminOnly(u)
    const name = String((await readJson(req, MAX_FORM)).name ?? '').trim().slice(0, 100)
    if (!goodCompany(name)) throw new HttpError(400, 'Укажите название компании', 'company')
    db.prepare('UPDATE orgs SET name = ? WHERE id = ?').run(name, u.orgId)
    return { ok: true }
  },

  // удалить компанию со всеми данными — только владелец, с паролем
  'DELETE /api/org': async (req, url) => {
    const u = auth(req, url)
    if (!u.owner) throw new HttpError(403, 'Удалить компанию может только её владелец', 'not_owner')
    const { password } = await readJson(req, MAX_FORM)
    checkMyPass(u, password)
    if (db.prepare('SELECT 1 FROM users WHERE org_id = ? AND platform = 1').get(u.orgId))
      throw new HttpError(400, 'Компанию владельца платформы удалить нельзя', 'platform_org')
    log(`компания удалена владельцем: «${u.orgName}» (${u.orgId}), ${u.login}`)
    deleteOrg(u.orgId)
    return { ok: true }
  },

  // владелец платформы: все компании
  'GET /api/platform/orgs': (req, url) => {
    platformOnly(auth(req, url))
    return { orgs: db.prepare('SELECT * FROM orgs ORDER BY created DESC').all().map(orgSummary) }
  },
}

// страница отзыва для клиента: /r/<токен>
async function reviewRoute(req, res, token) {
  const link = db.prepare('SELECT * FROM review_links WHERE hash = ?').get(sha(token))
  const org = link && db.prepare('SELECT name, blocked FROM orgs WHERE id = ?').get(link.org_id)
  const lang = link?.lang ?? 'pl'
  const txt = reviewText(lang)
  if (!link || !org || org.blocked || now() - link.created > REVIEW_DAYS * 86400_000)
    return sendHtml(res, 404, messagePage(lang, txt.badLink, false))
  const o = orgStore(link.org_id)
  const row = o.db.prepare('SELECT data, deleted FROM orders WHERE id = ?').get(link.order_id)
  if (!row || row.deleted) return sendHtml(res, 404, messagePage(lang, txt.badLink, false))
  const data = JSON.parse(row.data)
  // клиенту — только марка и модель, без номера и прочих данных заказа
  const car = [data.make, data.model].filter(Boolean).join(' ')
  const cur = o.db.prepare('SELECT stars, comment FROM reviews WHERE order_id = ?').get(link.order_id)
  const page = { token, shop: org.name, car, stars: cur?.stars ?? 0, comment: cur?.comment ?? '' }

  if (req.method === 'GET') return sendHtml(res, 200, reviewPage(lang, page))
  if (req.method !== 'POST') throw new HttpError(405, 'Метод не поддерживается')
  rateLimit('rv:' + clientIp(req), 30, 3600_000)
  const form = new URLSearchParams((await readBody(req, 10_000)).toString('utf8'))
  const stars = Number(form.get('stars'))
  const comment = String(form.get('comment') ?? '').trim().slice(0, REVIEW_COMMENT_MAX)
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return sendHtml(res, 400, reviewPage(lang, { ...page, comment, error: txt.pick }))
  o.db
    .prepare(
      `INSERT INTO reviews (order_id, sent_at, stars, comment, at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(order_id) DO UPDATE SET stars = excluded.stars, comment = excluded.comment, at = excluded.at`,
    )
    .run(link.order_id, link.created, stars, comment, now())
  log(`отзыв: компания ${link.org_id}, заказ ${link.order_id}, ${stars}★`)
  // открытые приложения компании сразу подтягивают отзыв
  for (const l of o.listeners) l.write(`event: review\ndata: ${JSON.stringify(link.order_id)}\n\n`)
  return sendHtml(res, 200, messagePage(lang, stars >= 4 ? txt.thanks : txt.thanksLow))
}

const safeDecode = (s) => {
  try {
    return decodeURIComponent(s)
  } catch {
    throw new HttpError(400, 'Неверный адрес')
  }
}

// /api/users/:id, /api/platform/orgs/:id, /api/orders/:id/history, /api/photos/:id, /api/videos/:id и /r/<токен>
async function dynamicRoute(req, res, url) {
  const r = url.pathname.match(/^\/r\/([A-Za-z0-9_-]{20,40})$/)
  if (r) return reviewRoute(req, res, r[1])

  let m = url.pathname.match(/^\/api\/users\/([\w-]+)$/)
  if (m) {
    const me = auth(req, url)
    adminOnly(me)
    const target = userRow('u.id = ? AND u.org_id = ?', m[1], me.orgId)
    if (!target) throw new HttpError(404, 'Нет такого сотрудника')
    const isOwner = target.owner_id === target.id
    if (req.method === 'PATCH') {
      const { name, password, disabled, role, invite } = await readJson(req, MAX_FORM)
      if (target.id === me.id && (disabled || role === 'staff')) throw new HttpError(400, 'Нельзя отключить или понизить себя')
      // свой пароль — только со старым, через /api/password: украденной сессии не хватит, чтобы забрать аккаунт
      if (target.id === me.id && password !== undefined) throw new HttpError(400, 'Свой пароль меняйте в разделе «Мой пароль»', 'own_password')
      if (name !== undefined && !goodName(String(name).trim())) throw new HttpError(400, 'Имя без ссылок и адресов', 'bad_name')
      if (isOwner && target.id !== me.id && (disabled !== undefined || role !== undefined || password !== undefined))
        throw new HttpError(403, 'Владельца компании нельзя изменить', 'owner')
      if (name !== undefined) db.prepare('UPDATE users SET name = ? WHERE id = ?').run(String(name).trim().slice(0, 100), target.id)
      if (role !== undefined) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role === 'admin' ? 'admin' : 'staff', target.id)
      if (password !== undefined) {
        if (String(password).length < PASS_MIN) throw new HttpError(400, `Пароль — минимум ${PASS_MIN} символов`, 'weak_password')
        db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(hashPass(password), target.id)
        revokeSessions('user_id = ?', target.id)
      }
      if (disabled !== undefined) {
        if (!disabled && target.disabled) userLimit(me)
        db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, target.id)
        if (disabled) revokeSessions('user_id = ?', target.id)
      }
      // приглашение ещё раз — пока сотрудник не задал пароль
      if (invite) {
        if (!target.email || target.pass) throw new HttpError(400, 'Сотрудник уже задал пароль')
        inviteLimit(me)
        await mailUser(req, target, 'invite')
      }
      return send(res, 200, { user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(target.id)) })
    }
    if (req.method === 'DELETE') {
      if (target.id === me.id) throw new HttpError(400, 'Нельзя удалить себя')
      if (isOwner) throw new HttpError(403, 'Владельца компании нельзя удалить', 'owner')
      revokeSessions('user_id = ?', target.id)
      db.prepare('DELETE FROM tokens WHERE user_id = ?').run(target.id)
      db.prepare('DELETE FROM users WHERE id = ?').run(target.id)
      return send(res, 200, { ok: true })
    }
  }

  m = url.pathname.match(/^\/api\/platform\/orgs\/([\w-]+)$/)
  if (m) {
    const me = auth(req, url)
    platformOnly(me)
    const org = db.prepare('SELECT * FROM orgs WHERE id = ?').get(m[1])
    if (!org) throw new HttpError(404, 'Нет такой компании')
    if (org.id === me.orgId) throw new HttpError(400, 'Это ваша компания')
    if (req.method === 'PATCH') {
      const { blocked, pro, trialDays, password } = await readJson(req, MAX_FORM)
      // заблокировать компанию — только с паролем: украденной сессии мало
      if (blocked) checkMyPass(me, password)
      if (trialDays !== undefined) {
        const d = Math.max(0, Math.min(365, Number(trialDays) || 0))
        db.prepare('UPDATE orgs SET trial_until = ?, trial_mailed = 0 WHERE id = ?').run(d ? now() + d * 86400_000 : 0, org.id)
        log(`пробный период «${org.name}»: ${d} дн.`)
      }
      if (pro !== undefined) {
        db.prepare('UPDATE orgs SET pro = ? WHERE id = ?').run(pro ? 1 : 0, org.id)
        log(`Pro ${pro ? 'включён' : 'выключен'}: «${org.name}»`)
      }
      if (blocked !== undefined) {
        db.prepare('UPDATE orgs SET blocked = ? WHERE id = ?').run(blocked ? 1 : 0, org.id)
        // заблокированные сразу теряют доступ
        if (blocked) {
          revokeSessions('user_id IN (SELECT id FROM users WHERE org_id = ?)', org.id)
          for (const r of orgStore(org.id).listeners) r.end()
        }
        log(`компания ${blocked ? 'заблокирована' : 'разблокирована'}: «${org.name}»`)
      }
      return send(res, 200, { org: orgSummary(db.prepare('SELECT * FROM orgs WHERE id = ?').get(org.id)) })
    }
    if (req.method === 'DELETE') {
      checkMyPass(me, (await readJson(req, MAX_FORM)).password)
      log(`компания удалена владельцем платформы: «${org.name}» (${org.id})`)
      deleteOrg(org.id)
      return send(res, 200, { ok: true })
    }
  }

  m = url.pathname.match(/^\/api\/trash\/([^/]+)\/restore$/)
  if (m && req.method === 'POST') {
    const u = auth(req, url)
    adminOnly(u)
    const o = u.org
    const row = o.db.prepare('SELECT trash FROM orders WHERE id = ? AND deleted = 1 AND trash IS NOT NULL').get(m[1])
    if (!row) throw new HttpError(404, 'Заказа нет в корзине', 'not_in_trash')
    const data = { ...JSON.parse(row.trash), updatedAt: now() }
    const rev = nextRev(o)
    o.db
      .prepare('UPDATE orders SET data = ?, updated_at = ?, deleted = 0, rev = ?, updated_by = ?, trash = NULL, deleted_at = NULL WHERE id = ?')
      .run(JSON.stringify(data), data.updatedAt, rev, u.id, m[1])
    addHistory(o, m[1], u.id, 'restore', [])
    broadcast(o, rev)
    log(`заказ восстановлен из корзины: ${u.login}, ${m[1]}`)
    return send(res, 200, { ok: true })
  }

  m = url.pathname.match(/^\/api\/orders\/([^/]+)\/history$/)
  if (m && req.method === 'GET') {
    const u = auth(req, url)
    const names = new Map(db.prepare('SELECT id, name, login FROM users WHERE org_id = ?').all(u.orgId).map((r) => [r.id, r.name || r.login]))
    // бесплатно — история за FREE_HISTORY_DAYS дней (записи хранятся, видны после оплаты)
    const since = u.pro ? 0 : now() - FREE_HISTORY_DAYS * 86400_000
    const history = u.org.db
      .prepare('SELECT at, action, changes, user_id FROM history WHERE order_id = ? AND at >= ? ORDER BY id DESC LIMIT 200')
      .all(safeDecode(m[1]), since)
      .map((r) => ({ at: r.at, user: names.get(r.user_id) ?? '—', action: r.action, changes: JSON.parse(r.changes) }))
    const hidden = since ? u.org.db.prepare('SELECT COUNT(*) AS n FROM history WHERE order_id = ? AND at < ?').get(safeDecode(m[1]), since).n : 0
    return send(res, 200, { history, hidden })
  }

  m = url.pathname.match(/^\/api\/photos\/([^/]+)$/)
  if (m) {
    const u = auth(req, url)
    const p = photoPath(u.org, m[1])
    if (req.method === 'PUT') {
      // бесплатно — до FREE_QUOTA (1 ГБ), дальше фото остаются на телефоне
      const buf = await readBody(req, MAX_PHOTO)
      // фото не перезаписывается: у каждого снимка свой id, а заменить фото повреждений при приёмке
      // (доказательство в споре с клиентом) нельзя никому. Повторная загрузка — просто «уже есть»
      if (existsSync(p)) return send(res, 200, { ok: true, exists: true })
      const old = 0
      checkQuota(u, buf.length - old)
      // запись через временный файл — не оставляем обрезанные фото
      writeFileSync(p + '.tmp', buf)
      renameSync(p + '.tmp', p)
      u.org.bytes += buf.length - old
      return send(res, 200, { ok: true })
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!existsSync(p)) throw new HttpError(404, 'Нет фото')
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': statSync(p).size, 'Cache-Control': 'private, max-age=31536000, immutable' })
      if (req.method === 'HEAD') return res.end()
      return createReadStream(p).pipe(res)
    }
  }
  m = url.pathname.match(/^\/api\/videos\/([^/]+)$/)
  if (m) {
    const u = auth(req, url)
    const { path, type } = videoPath(u.org, m[1])
    if (req.method === 'PUT') {
      proOnly(u)
      // как и фото — без перезаписи; тело не читаем
      if (existsSync(path)) {
        req.resume()
        return send(res, 200, { ok: true, exists: true })
      }
      const old = 0
      checkQuota(u, Number(req.headers['content-length'] ?? 0) - old)
      // без Content-Length — не дальше остатка квоты
      const limit = Math.min(MAX_VIDEO, quotaOf(u) - u.org.bytes + old)
      // место занимаем сразу — несколько загрузок одновременно не превысят квоту
      u.org.bytes += limit - old
      let size = old
      try {
        size = await saveStream(req, path, limit)
      } finally {
        u.org.bytes += size - limit
      }
      return send(res, 200, { ok: true })
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!existsSync(path)) throw new HttpError(404, 'Нет видео')
      const size = statSync(path).size
      const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=31536000, immutable' }
      // Range — чтобы плеер мог перематывать без загрузки целиком
      const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/)
      if (range && (range[1] || range[2])) {
        const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
        const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
        if (start >= size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${size}` })
          return res.end()
        }
        res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 })
        if (req.method === 'HEAD') return res.end()
        return createReadStream(path, { start, end }).pipe(res)
      }
      res.writeHead(200, { ...headers, 'Content-Length': size })
      if (req.method === 'HEAD') return res.end()
      return createReadStream(path).pipe(res)
    }
  }
  throw new HttpError(404, 'Не найдено')
}

const server = createServer(async (req, res) => {
  const origin = req.headers.origin
  if (origin && ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range')
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Max-Age', '86400')
  }
  if (req.method === 'OPTIONS') return res.writeHead(204).end()

  const url = new URL(req.url ?? '/', 'http://x')
  try {
    const handler = routes[`${req.method} ${url.pathname}`]
    if (handler) {
      const out = await handler(req, url, res)
      if (out !== undefined) send(res, 200, out)
      return
    }
    await dynamicRoute(req, res, url)
  } catch (e) {
    // телефон оборвал загрузку (пропала сеть, приложение свернули) — не ошибка сервера, загрузит заново
    if (req.aborted || e?.code === 'ECONNRESET' || e?.message === 'aborted') {
      log('загрузка оборвана телефоном', req.method, url.pathname)
      if (!res.headersSent && !res.destroyed) res.destroy()
      return
    }
    const status = e instanceof HttpError ? e.status : 500
    if (status === 500) {
      log('ошибка', req.method, url.pathname, e)
      try {
        recordError({ source: 'server', version: SERVER_VERSION, device: '', place: `${req.method} ${url.pathname}`, message: e?.message ?? String(e), stack: e?.stack ?? '', who: '' })
      } catch {
        /* база недоступна — останется в журнале */
      }
    }
    // текст внутренних ошибок — только в журнал
    const error = status === 500 ? 'Внутренняя ошибка сервера' : e.message
    if (!res.headersSent) send(res, status, { error, ...(e instanceof HttpError && e.code ? { code: e.code } : {}) })
    else res.end()
  }
})

// видео до 300 МБ с телефона по мобильной сети грузится дольше стандартных 5 минут
server.requestTimeout = 30 * 60_000
server.listen(PORT, () => log(`Windauto server :${PORT}, data=${DATA}, origins=${ORIGINS.join(' ')}`))

for (const sig of ['SIGINT', 'SIGTERM'])
  process.on(sig, () => {
    log('остановка')
    for (const id of [...ORGS.keys()]) closeOrg(id)
    server.close(() => {
      db.close()
      process.exit(0)
    })
  })
