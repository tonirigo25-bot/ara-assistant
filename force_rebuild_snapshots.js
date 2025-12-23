const db = require("./db");

function has(table){
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
}
function cols(table){
  try { return db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name); }
  catch { return []; }
}

const before = has("monthly_snapshots") ? cols("monthly_snapshots") : [];
console.log("Antes:", before);

if (has("monthly_snapshots")) {
  const ts = new Date().toISOString().replace(/[:.]/g,"-");
  const oldName = `monthly_snapshots_backup_${ts}`;
  db.exec(`ALTER TABLE monthly_snapshots RENAME TO ${oldName};`);
  console.log("Backup:", oldName);
}

db.exec(`
  CREATE TABLE monthly_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    period_type TEXT NOT NULL DEFAULT 'month',
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    income_cents INTEGER NOT NULL,
    expense_cents INTEGER NOT NULL,
    balance_cents INTEGER NOT NULL,
    top_categories_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshots_unique ON monthly_snapshots(user_id, period_type, period_start)");
} catch {}

const after = cols("monthly_snapshots");
console.log("Despues:", after);
console.log("OK");
