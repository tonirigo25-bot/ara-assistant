const db = require("./db");

const cols = db.prepare("PRAGMA table_info(monthly_snapshots)").all().map(c => c.name);

if (!cols.includes("period_type")) {
  db.exec("ALTER TABLE monthly_snapshots ADD COLUMN period_type TEXT NOT NULL DEFAULT 'month'");
  console.log("Añadida columna period_type");
} else {
  console.log("period_type ya existe");
}

console.log("OK");
