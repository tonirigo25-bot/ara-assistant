const fs = require("fs");

const p = ".\\server.js";
let s = fs.readFileSync(p, "utf8");

// 1) Asegurar PORT default 10000 (Render)
s = s.replace(
  /const PORT = Number\(process\.env\.PORT \|\| [0-9]+\);\s*/g,
  'const PORT = Number(process.env.PORT || 10000);\n'
);

// 2) Añadir /health si no existe
if (!s.includes('app.get("/health"')) {
  s = s.replace(
    /app\.get\("\/app".*?\);\s*/s,
    (m)=> m + '\napp.get("/health", (_,res)=> res.status(200).send("ok"));\n'
  );
}

// 3) Reemplazar bloque final de arranque (bot.launch + logs) por webhook/polling
//    Buscamos un final típico: app.listen... + bot.launch... + logs
//    Si ya lo tocaste, iguala por "app.listen(" y "Ara Telegram bot running"
const marker = "Ara Telegram bot running";
if (!s.includes("WEBHOOK_PATH")) {
  // elimina bot.launch() si existe al final
  s = s.replace(/\n\s*bot\.launch\(\);\s*\n/g, "\n");

  // asegura que existe un app.listen (si hay uno, lo dejamos)
  // añadimos el bloque justo antes del console.log del marker si existe,
  // si no, lo añadimos al final.
  const block = `
const WEBHOOK_PATH = process.env.WEBHOOK_PATH || "/telegram";
const BASE_URL = (process.env.WEBHOOK_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\\/$/, "");

// Webhook (producción) o Polling (local)
if (BASE_URL) {
  app.use(WEBHOOK_PATH, bot.webhookCallback(WEBHOOK_PATH));
  bot.telegram.setWebhook(BASE_URL + WEBHOOK_PATH);
  console.log("Webhook ON:", BASE_URL + WEBHOOK_PATH);
} else {
  bot.launch();
  console.log("Polling ON (local)");
}
`;

  if (s.includes(marker)) {
    s = s.replace(new RegExp(`\\n.*${marker}.*\\n`), `\n${block}\nconsole.log("${marker}");\n`);
  } else {
    s += `\n${block}\nconsole.log("${marker}");\n`;
  }
}

fs.writeFileSync(p, s, "utf8");
console.log("OK: server.js parcheado para Render (webhook/polling + health + PORT)");
