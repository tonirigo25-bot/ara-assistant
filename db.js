const path = require("path");
const Database = require("better-sqlite3");

// En local: ara.db en el proyecto
// En Render: apunta a un disco persistente, ej /var/data/ara.db
const dbFile = process.env.DB_FILE || path.join(__dirname, "ara.db");

const db = new Database(dbFile);
module.exports = db;
