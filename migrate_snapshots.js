const db = require("./db");

function cols(table){
  try { return db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name); }
  catch { return []; }
}

function has(table){ 
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function createNew(){
  db.exec(`
    CREATE TABLE IF NOT EXISTS monthly_snapshots (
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

  try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshots_unique ON monthly_snapshots(user_id, period_type, period_start)"); } catch {}
}

function rebuild(){
  console.log("Rebuild monthly_snapshots...");

  // rename old
  const ts = new Date().toISOString().replace(/[:.]/g,"-");
  const oldName = `monthly_snapshots_old_${ts}`;

  db.exec(`ALTER TABLE monthly_snapshots RENAME TO ${oldName};`);
  console.log("Renombrada tabla vieja ->", oldName);

  // create new
  createNew();
  console.log("Creada tabla nueva monthly_snapshots");

  // attempt copy if old has compatible columns
  const oldCols = cols(oldName);
  const newCols = cols("monthly_snapshots");

  const canCopy =
    oldCols.includes("user_id") &&
    (oldCols.includes("period_start") || oldCols.includes("month") || oldCols.includes("start")) &&
    (oldCols.includes("period_end") || oldCols.includes("end")) &&
    (oldCols.includes("income_cents") || oldCols.includes("income")) &&
    (oldCols.includes("expense_cents") || oldCols.includes("expense")) &&
    (oldCols.includes("balance_cents") || oldCols.includes("balance")) &&
    (oldCols.includes("top_categories_json") || oldCols.includes("top_categories")) &&
    (oldCols.includes("created_at") || oldCols.includes("created"));

  if (!canCopy) {
    console.log("No se puede copiar historico (schema viejo distinto). Se deja backup en", oldName);
    return;
  }

  // best-effort mapping
  const map = {
    user_id: oldCols.includes("user_id") ? "user_id" : null,
    period_type: oldCols.includes("period_type") ? "period_type" : "'month'",
    period_start: oldCols.includes("period_start") ? "period_start" : (oldCols.includes("start") ? "start" : "month"),
    period_end: oldCols.includes("period_end") ? "period_end" : (oldCols.includes("end") ? "end" : "month"),
    income_cents: oldCols.includes("income_cents") ? "income_cents" : "income",
    expense_cents: oldCols.includes("expense_cents") ? "expense_cents" : "expense",
    balance_cents: oldCols.includes("balance_cents") ? "balance_cents" : "balance",
    top_categories_json: oldCols.includes("top_categories_json") ? "top_categories_json" : "top_categories",
    created_at: oldCols.includes("created_at") ? "created_at" : "created"
  };

  const sql = `
    INSERT OR IGNORE INTO monthly_snapshots
    (user_id, period_type, period_start, period_end, income_cents, expense_cents, balance_cents, top_categories_json, created_at)
    SELECT
      ${map.user_id},
      ${map.period_type},
      ${map.period_start},
      ${map.period_end},
      ${map.income_cents},
      ${map.expense_cents},
      ${map.balance_cents},
      ${map.top_categories_json},
      ${map.created_at}
    FROM ${oldName};
  `;

  try {
    db.exec(sql);
    const n = db.prepare("SELECT COUNT(*) AS n FROM monthly_snapshots").get().n;
    console.log("Copiados snapshots ->", n);
  } catch (e) {
    console.log("No se pudo copiar. Backup en", oldName);
    console.log(e.message);
  }
}

if (!has("monthly_snapshots")) {
  console.log("No existe monthly_snapshots. Creando...");
  createNew();
  console.log("OK");
  process.exit(0);
}

const c = cols("monthly_snapshots");
const needs = ["user_id","period_type","period_start","period_end","income_cents","expense_cents","balance_cents","top_categories_json","created_at"];
const missing = needs.filter(x => !c.includes(x));

if (missing.length === 0) {
  console.log("monthly_snapshots OK (schema actualizado)");
  process.exit(0);
}

console.log("Faltan columnas:", missing.join(", "));
rebuild();
console.log("OK");
