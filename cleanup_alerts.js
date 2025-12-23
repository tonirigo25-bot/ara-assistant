const db = require("./db");
db.exec(`DELETE FROM budget_alerts WHERE sent_at < datetime('now','-180 days');`);
console.log("OK: budget_alerts cleaned");
