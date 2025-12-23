const db = require("./db");

function tableExists(name){
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function cols(name){
  return db.prepare(`PRAGMA table_info(${name})`).all().map(c=>c.name);
}

console.log("DB:", db.prepare("PRAGMA database_list").all());

if (tableExists("monthly_snapshots")) {
  const oldName = "monthly_snapshots_old_" + Date.now(); // <-- SIN GUIONES
  db.exec(`ALTER TABLE monthly_snapshots RENAME TO "${oldName}"`); // <-- entre comillas
  console.log("Backup creado:", oldName);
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

console.log("Columnas nuevas:", cols("monthly_snapshots"));
console.log("OK");
