const dotenv = require("dotenv");
dotenv.config({ quiet: true });

process.env.TZ = process.env.TZ || "Europe/Madrid";

const path = require("path");
const express = require("express");
const { Telegraf } = require("telegraf");
const cron = require("node-cron");
const dayjs = require("dayjs");

const OpenAI = require("openai");
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const db = require("./db");

// parser optional
let parse = (t)=>({ type:"unknown" });
try { parse = require("./parser").parse; } catch {}

const app = express();
app.use(express.json());

const bot = new Telegraf(process.env.BOT_TOKEN);

const USER_NAME = (process.env.USER_NAME && String(process.env.USER_NAME).trim()) ? String(process.env.USER_NAME).trim() : "Sr Rigo";
const PORT = Number(process.env.PORT || 10000);
// ---------- helpers ----------
const fmtEUR = (cents) => (cents / 100).toLocaleString("es-ES", { style: "currency", currency: "EUR" });

function stripWeird(s){
  // fuera emojis + chars raros típicos
  return String(s||"")
    .replace(/[\u{1F300}-\u{1FAFF}]/gu, "")
    .replace(/[\u{2600}-\u{27BF}]/gu, "")
    .replace(/\s+/g," ")
    .trim();
}

function safeReply(ctx, s) {
  const t0 = stripWeird(String(s ?? "").replace(/\r\n/g, "\n"));
  if (!t0) return;
  const max = 3500;
  const t = t0.length <= max ? t0 : (t0.slice(0, max) + "\n...");
  return ctx.reply(t);
}

function norm(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[¿?¡!.,;:()"]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function eurToCents(v){
  const n = Number(String(v).replace(",", "."));
  if (!Number.isFinite(n)) return null;
  return Math.round(n*100);
}

function mondayWeekRange(now){
  // week starts Monday (ES)
  const d = now.startOf("day");
  const dow = (d.day() + 6) % 7; // Mon=0
  const start = d.subtract(dow, "day");
  const end = start.add(7,"day").subtract(1,"millisecond");
  return [start.toISOString(), end.toISOString()];
}

function periodToRange(period, user_id){
  const now = dayjs();
  if (period === "day") return [now.startOf("day").toISOString(), now.endOf("day").toISOString()];
  if (period === "week") return mondayWeekRange(now);
  if (period === "month") return [now.startOf("month").toISOString(), now.endOf("month").toISOString()];
  if (period === "year") return [now.startOf("year").toISOString(), now.endOf("year").toISOString()];
  if (period === "cycle") return cycleRange(user_id, now);
  return [now.startOf("month").toISOString(), now.endOf("month").toISOString()];
}

function prevRange(period, user_id){
  const now = dayjs();
  if (period === "day"){ const d = now.subtract(1,"day"); return [d.startOf("day").toISOString(), d.endOf("day").toISOString()]; }
  if (period === "week"){ const d = now.subtract(1,"week"); return mondayWeekRange(d); }
  if (period === "month"){ const d = now.subtract(1,"month"); return [d.startOf("month").toISOString(), d.endOf("month").toISOString()]; }
  if (period === "year"){ const d = now.subtract(1,"year"); return [d.startOf("year").toISOString(), d.endOf("year").toISOString()]; }
  if (period === "cycle") return prevCycleRange(user_id);
  const d = now.subtract(1,"month"); return [d.startOf("month").toISOString(), d.endOf("month").toISOString()];
}

// ---------- DB schema (robusto) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  type TEXT NOT NULL,
  amount_cents INTEGER,
  currency TEXT DEFAULT 'EUR',
  category TEXT,
  title TEXT,
  note TEXT,
  occur_at TEXT,
  created_at TEXT NOT NULL,
  source TEXT DEFAULT 'telegram'
);

CREATE TABLE IF NOT EXISTS sent_reminders (
  entry_id INTEGER PRIMARY KEY,
  sent_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  pattern TEXT NOT NULL,
  category TEXT NOT NULL,
  created_at TEXT NOT NULL
);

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

try { db.exec("CREATE INDEX IF NOT EXISTS idx_entries_user_created ON entries(user_id, created_at)"); } catch {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshots_unique ON monthly_snapshots(user_id, period_type, period_start)"); } catch {}

// ---------- statements ----------
const insertEntry = db.prepare(`
  INSERT INTO entries (user_id, chat_id, type, amount_cents, category, title, note, occur_at, created_at, source)
  VALUES (@user_id, @chat_id, @type, @amount_cents, @category, @title, @note, @occur_at, @created_at, 'telegram')
`);

const dueReminders = db.prepare(`
  SELECT id, chat_id, note
  FROM entries
  WHERE type='reminder'
    AND occur_at IS NOT NULL
    AND occur_at <= ?
    AND COALESCE(note,'') <> ''
    AND id NOT IN (SELECT entry_id FROM sent_reminders)
  ORDER BY occur_at ASC
  LIMIT 25
`);

const markReminderSent = db.prepare(`INSERT OR IGNORE INTO sent_reminders (entry_id, sent_at) VALUES (?, ?)`);

const sumByType = db.prepare(`
  SELECT COALESCE(SUM(amount_cents),0) AS sum
  FROM entries
  WHERE user_id=@user_id AND type=@type AND created_at BETWEEN @start AND @end
`);

const summaryTotals = db.prepare(`
  SELECT
    COALESCE(SUM(CASE WHEN type='income' THEN amount_cents ELSE 0 END),0) AS income_cents,
    COALESCE(SUM(CASE WHEN type='expense' THEN amount_cents ELSE 0 END),0) AS expense_cents,
    COALESCE(SUM(CASE WHEN type='expense' THEN 1 ELSE 0 END),0) AS expense_count,
    COALESCE(SUM(CASE WHEN type='income' THEN 1 ELSE 0 END),0) AS income_count
  FROM entries
  WHERE user_id=@user_id AND created_at BETWEEN @start AND @end
`);

const topCategories = db.prepare(`
  SELECT COALESCE(NULLIF(TRIM(category),''), 'otros') AS category,
         COALESCE(SUM(amount_cents),0) AS sum_cents,
         COUNT(*) AS count
  FROM entries
  WHERE user_id=@user_id AND type='expense' AND created_at BETWEEN @start AND @end
  GROUP BY COALESCE(NULLIF(TRIM(category),''), 'otros')
  ORDER BY sum_cents DESC
  LIMIT @limit
`);

const timeseries = db.prepare(`
  SELECT date(created_at) AS day,
         COALESCE(SUM(CASE WHEN type='expense' THEN amount_cents ELSE 0 END),0) AS expense_cents,
         COALESCE(SUM(CASE WHEN type='income' THEN amount_cents ELSE 0 END),0) AS income_cents
  FROM entries
  WHERE user_id=@user_id AND created_at BETWEEN @start AND @end
  GROUP BY date(created_at)
  ORDER BY date(created_at) ASC
`);

const listEntriesPeriod = db.prepare(`
  SELECT id, type, amount_cents, currency, category, title, note, occur_at, created_at
  FROM entries
  WHERE user_id=@user_id AND created_at BETWEEN @start AND @end
  ORDER BY id DESC
  LIMIT @limit
`);

const listEntriesAll = db.prepare(`
  SELECT id, type, amount_cents, currency, category, title, note, occur_at, created_at
  FROM entries
  WHERE user_id=@user_id
  ORDER BY id DESC
  LIMIT @limit
`);

const findRules = db.prepare(`SELECT pattern, category FROM rules WHERE user_id=? ORDER BY LENGTH(pattern) DESC`);

const insertSnapshot = db.prepare(`
  INSERT OR IGNORE INTO monthly_snapshots
  (user_id, period_type, period_start, period_end, income_cents, expense_cents, balance_cents, top_categories_json, created_at)
  VALUES (@user_id, @period_type, @period_start, @period_end, @income_cents, @expense_cents, @balance_cents, @top_categories_json, @created_at)
`);

const snapshotsForYear = db.prepare(`
  SELECT period_type, period_start, period_end, income_cents, expense_cents, balance_cents
  FROM monthly_snapshots
  WHERE user_id=? AND period_type=? AND period_start >= ? AND period_start < ?
  ORDER BY period_start ASC
`);

const lastPayrolls = db.prepare(`
  SELECT created_at AS ts
  FROM entries
  WHERE user_id = ?
    AND type = 'income'
    AND (LOWER(COALESCE(category,''))='nomina' OR LOWER(COALESCE(note,'')) LIKE '%nomina%' OR LOWER(COALESCE(note,'')) LIKE '%salario%' OR LOWER(COALESCE(note,'')) LIKE '%sueldo%')
  ORDER BY created_at DESC
  LIMIT ?
`);

function getPayrollTsList(user_id, limit=2){
  return lastPayrolls.all(user_id, limit).map(r=>r.ts);
}

// ---------- categorization ----------
const CATEGORIES = [
  "supermercado","comida","bebidas","ocio","transporte","gasolina","coche",
  "suscripciones","casa","facturas","salud","ropa","tecnologia","viajes",
  "regalos","educacion","mascotas","otros","nomina"
];

function ruleCategory(user_id, text){
  const t = norm(text);
  const rows = findRules.all(user_id);
  for (const r of rows) if (t.includes(norm(r.pattern))) return r.category;
  return null;
}

function categorizeLocal(text){
  const t = norm(text);
  const rules = [
    { cat:"suscripciones", keys:["netflix","spotify","prime","hbo","disney","icloud","google one"] },
    { cat:"supermercado", keys:["mercadona","carrefour","lidl","aldi","dia","alcampo","supermercado","super"] },
    { cat:"gasolina", keys:["repsol","cepsa","bp","gasolina","diesel","gasoil","gasolinera"] },
    { cat:"transporte", keys:["uber","cabify","taxi","metro","bus","tren","renfe","billete"] },
    { cat:"comida", keys:["restaurante","bar","menu","pizza","kebab","burger","glovo","just eat","ubereats"] },
    { cat:"bebidas", keys:["cerveza","vino","copa","bebida","refresco","coca cola"] },
    { cat:"ocio", keys:["cine","concierto","discoteca","steam","psn"] },
    { cat:"facturas", keys:["luz","agua","gas","internet","movistar","vodafone","orange","factura"] },
    { cat:"salud", keys:["farmacia","medico","dentista","clinica","seguro","fisio"] },
    { cat:"ropa", keys:["zara","hm","bershka","ropa","zapatos","nike","adidas","decathlon"] },
    { cat:"tecnologia", keys:["pccomponentes","mediamarkt","apple","movil","portatil","auriculares"] },
    { cat:"viajes", keys:["hotel","airbnb","vuelo","ryanair","vueling","viaje"] },
    { cat:"mascotas", keys:["veterinario","pienso","mascota","perro","gato"] }
  ];
  for (const r of rules) if (r.keys.some(k=>t.includes(norm(k)))) return r.cat;
  return null;
}

async function categorizeAI(userText){
  if (!process.env.OPENAI_API_KEY) return null;
  try{
    const r = await openai.responses.create({
      model:"gpt-4o-mini",
      instructions: `Devuelve SOLO una categoría exacta de esta lista: ${CATEGORIES.join(", ")}. Sin emojis. Si dudas, devuelve "otros".`,
      input: userText,
      temperature: 0
    });
    const out = norm(r.output_text || "");
    const found = CATEGORIES.find(c => norm(c)===out) || null;
    return found || "otros";
  }catch{
    return null;
  }
}

async function ensureCategory(user_id, text, draft){
  if (draft.type === "income"){
    if (norm(text).includes("nomina") || norm(text).includes("nómina") || norm(text).includes("salario") || norm(text).includes("sueldo")){
      draft.category = "nomina";
      return draft;
    }
  }
  if (draft.category && String(draft.category).trim()) return draft;

  const rc = ruleCategory(user_id, text);
  if (rc) { draft.category = rc; return draft; }

  const local = categorizeLocal(text + " " + (draft.note||"") + " " + (draft.title||""));
  if (local) { draft.category = local; return draft; }

  const ai = await categorizeAI(text);
  draft.category = ai || "otros";
  return draft;
}

// ---------- cycle & snapshots ----------
function cycleRange(user_id, now=dayjs()){
  const payrolls = getPayrollTsList(user_id, 1);
  if (payrolls.length){
    return [dayjs(payrolls[0]).toISOString(), now.endOf("day").toISOString()];
  }
  // fallback: month
  return [now.startOf("month").toISOString(), now.endOf("month").toISOString()];
}

function prevCycleRange(user_id){
  const payrolls = getPayrollTsList(user_id, 2);
  if (payrolls.length >= 2){
    return [dayjs(payrolls[1]).toISOString(), dayjs(payrolls[0]).subtract(1,"millisecond").toISOString()];
  }
  const now = dayjs().subtract(1,"month");
  return [now.startOf("month").toISOString(), now.endOf("month").toISOString()];
}

function buildSnapshot(user_id, period_type, start, end){
  const tot = summaryTotals.get({ user_id, start, end });
  const cats = topCategories.all({ user_id, start, end, limit: 12 });
  return {
    user_id,
    period_type,
    period_start: start,
    period_end: end,
    income_cents: tot.income_cents,
    expense_cents: tot.expense_cents,
    balance_cents: tot.income_cents - tot.expense_cents,
    top_categories_json: JSON.stringify(cats),
    created_at: new Date().toISOString()
  };
}

function saveSnapshotIfMissing(snap){
  insertSnapshot.run(snap);
}

function closeCycleOnPayroll(user_id, payrollIso){
  const payrolls = getPayrollTsList(user_id, 2);
  if (payrolls.length < 2) return null;
  const start = dayjs(payrolls[1]).toISOString();
  const end = dayjs(payrollIso).subtract(1,"millisecond").toISOString();
  const snap = buildSnapshot(user_id, "cycle", start, end);
  saveSnapshotIfMissing(snap);
  return snap;
}

function maybeClosePreviousMonth(user_id){
  // si ya ha terminado el mes anterior, guardamos snapshot mensual (solo una vez)
  const now = dayjs();
  const prev = now.subtract(1,"month");
  const start = prev.startOf("month").toISOString();
  const end = prev.endOf("month").toISOString();

  // si end es futuro, nada
  if (dayjs(end).isAfter(now)) return null;

  const snap = buildSnapshot(user_id, "month", start, end);
  saveSnapshotIfMissing(snap);
  return snap;
}

function annualSummary(user_id, year, period_type){
  const yStart = dayjs(new Date(year,0,1)).startOf("year").toISOString();
  const yEnd = dayjs(new Date(year+1,0,1)).startOf("year").toISOString();
  const rows = snapshotsForYear.all(user_id, period_type, yStart, yEnd);
  let inc=0, exp=0;
  rows.forEach(r=>{ inc += r.income_cents; exp += r.expense_cents; });
  return { year, period_type, income_cents: inc, expense_cents: exp, balance_cents: inc-exp, rows };
}

// ---------- chat (humano) ----------
async function araHumanReply(userText){
  if (!process.env.OPENAI_API_KEY) return `${USER_NAME}, me falta OPENAI_API_KEY.`;
  try{
    const r = await openai.responses.create({
      model:"gpt-4o-mini",
      instructions:`Eres Ara, asistente personal de ${USER_NAME}. Español natural. SIN emojis. Frases cortas.
Reglas: Llámale siempre "${USER_NAME}". No menús salvo que pida "ayuda". No menciones APIs/BD/JSON.`,
      input:userText,
      temperature:0.5
    });
    return stripWeird(r.output_text||"") || `${USER_NAME}, dime eso otra vez.`;
  }catch{
    return `${USER_NAME}, ahora mismo no puedo usar el modo conversación.`;
  }
}

// ---------- bot ----------
bot.start((ctx)=> safeReply(ctx, `Listo, ${USER_NAME}. ¿Qué necesita?`));

bot.on("text", async (ctx)=>{
  const user_id = String(ctx.from.id);
  const chat_id = String(ctx.chat.id);
  const text = String(ctx.message.text||"").trim();
  const q = norm(text);

  // guardar mes anterior si procede (no molesta)
  try { maybeClosePreviousMonth(user_id); } catch {}

  // nómina (cierra ciclo y abre nuevo)
  if (q.startsWith("nomina ") || q.startsWith("nómina ") || q.includes("ingresado la nomina") || q.includes("ingresado la nómina")){
    const m = text.match(/(\d+[.,]?\d{0,2})/);
    if (!m) return safeReply(ctx, `${USER_NAME}, dime el importe. Ej: nomina 1500`);
    const cents = eurToCents(m[1]);
    if (!cents || cents<=0) return safeReply(ctx, `${USER_NAME}, importe no válido.`);
    const nowIso = new Date().toISOString();

    const draft = await ensureCategory(user_id, text, {
      user_id, chat_id,
      type:"income",
      amount_cents: cents,
      category:"nomina",
      title:"nomina",
      note:"nomina",
      occur_at:null,
      created_at: nowIso
    });

    insertEntry.run(draft);

    const snap = closeCycleOnPayroll(user_id, nowIso);
    if (snap) return safeReply(ctx, `${USER_NAME}, nómina registrada. He cerrado el ciclo anterior y he empezado uno nuevo.`);
    return safeReply(ctx, `${USER_NAME}, nómina registrada. A partir de esta nómina ya tenemos ciclos.`);
  }

  // preguntas típicas (sin “no lo pillo”)
  const wantsHelp = q.includes("ayuda") || q.includes("que puedes hacer");
  if (wantsHelp){
    return safeReply(ctx, `${USER_NAME}, ejemplos:
- 20€ bebidas / 12€ Mercadona / 8€ Spotify
- ¿cuánto he gastado hoy/esta semana/este mes/este ciclo?
- ¿en qué lo he gastado?
- últimos movimientos
- nómina 1500`);
  }

  // totals
  if (q.includes("cuanto") && (q.includes("gast") || q.includes("gasto"))){
    const p = q.includes("hoy") ? "day" : q.includes("semana") ? "week" : q.includes("ciclo") ? "cycle" : q.includes("ano")||q.includes("año") ? "year" : "month";
    const [start,end] = periodToRange(p, user_id);
    const sum = sumByType.get({ user_id, type:"expense", start, end }).sum;
    return safeReply(ctx, `${USER_NAME}, llevas gastado ${fmtEUR(sum)} (${labelPeriod(p)}).`);
  }

  if (q.includes("cuanto") && (q.includes("ingres") || q.includes("cobre") || q.includes("ingreso"))){
    const p = q.includes("hoy") ? "day" : q.includes("semana") ? "week" : q.includes("ciclo") ? "cycle" : q.includes("ano")||q.includes("año") ? "year" : "month";
    const [start,end] = periodToRange(p, user_id);
    const sum = sumByType.get({ user_id, type:"income", start, end }).sum;
    return safeReply(ctx, `${USER_NAME}, has ingresado ${fmtEUR(sum)} (${labelPeriod(p)}).`);
  }

  if (q.includes("en que") && q.includes("gast")){
    const p = q.includes("hoy") ? "day" : q.includes("semana") ? "week" : q.includes("ciclo") ? "cycle" : q.includes("ano")||q.includes("año") ? "year" : "month";
    const [start,end] = periodToRange(p, user_id);
    const rows = topCategories.all({ user_id, start, end, limit: 8 });
    if (!rows.length) return safeReply(ctx, `${USER_NAME}, aún no hay suficientes gastos en ese periodo.`);
    const lines = rows.map((r,i)=> `${i+1}) ${r.category}: ${fmtEUR(r.sum_cents)} (${r.count})`).join("\n");
    return safeReply(ctx, `${USER_NAME}, top categorías (${labelPeriod(p)}):\n${lines}`);
  }

  if (q.includes("ultimos") || q.includes("últimos")){
    const [start,end] = periodToRange("month", user_id);
    const rows = listEntriesPeriod.all({ user_id, start, end, limit: 8 });
    if (!rows.length) return safeReply(ctx, `${USER_NAME}, aún no tengo movimientos.`);
    const lines = rows.map(r=>{
      const d = new Date(r.created_at).toLocaleString("es-ES");
      const tag = r.type==="expense" ? "Gasto" : (r.type==="income" ? "Ingreso" : r.type);
      return `- ${tag} ${r.amount_cents!=null?fmtEUR(r.amount_cents):""} · ${r.category||"otros"} · ${(r.note||"")} · ${d}`;
    }).join("\n");
    return safeReply(ctx, `${USER_NAME}, últimos movimientos:\n${lines}`);
  }

  // registrar con parser local
  const p = parse(text);
  if (p && p.type && p.type !== "unknown"){
    let draft = {
      user_id, chat_id,
      type: p.type,
      amount_cents: p.amount_cents ?? null,
      category: p.category ?? null,
      title: p.title ?? null,
      note: p.note ?? null,
      occur_at: p.occur_at ?? null,
      created_at: new Date().toISOString()
    };

    if ((draft.type==="expense" || draft.type==="income") && (draft.amount_cents==null)){
      return safeReply(ctx, `${USER_NAME}, me falta el importe.`);
    }

    draft = await ensureCategory(user_id, text, draft);
    insertEntry.run(draft);

    if (draft.type==="income" && draft.category==="nomina"){
      const snap = closeCycleOnPayroll(user_id, draft.created_at);
      if (snap) return safeReply(ctx, `${USER_NAME}, nómina registrada. He cerrado el ciclo anterior.`);
      return safeReply(ctx, `${USER_NAME}, nómina registrada. A partir de esta ya contamos ciclos.`);
    }

    return safeReply(ctx, `Hecho, ${USER_NAME}. (${draft.category||"otros"})`);
  }

  // fallback conversación humana
  const msg = await araHumanReply(text);
  return safeReply(ctx, msg);
});

function labelPeriod(p){
  return ({day:"hoy",week:"esta semana",month:"este mes",cycle:"este ciclo",year:"este año"})[p] || p;
}

// ---------- API ----------
function getLastUserId(){
  return db.prepare("SELECT user_id FROM entries ORDER BY id DESC LIMIT 1").get()?.user_id || "";
}

app.get("/api/summary", (req,res)=>{
  const period = String(req.query.period || "month");
  const user_id = String(req.query.user_id || "") || getLastUserId();

  const [start,end] = periodToRange(period, user_id);
  const tot = summaryTotals.get({ user_id, start, end });
  const cats = topCategories.all({ user_id, start, end, limit: 12 });
  const ts = timeseries.all({ user_id, start, end });

  const [ps,pe] = prevRange(period, user_id);
  const prev = summaryTotals.get({ user_id, start: ps, end: pe });

  res.json({
    user_id,
    user_name: USER_NAME,
    period,
    start, end,
    income_cents: tot.income_cents,
    expense_cents: tot.expense_cents,
    balance_cents: tot.income_cents - tot.expense_cents,
    income_count: tot.income_count,
    expense_count: tot.expense_count,
    top_categories: cats,
    timeseries: ts,
    compare: {
      prev_start: ps,
      prev_end: pe,
      prev_income_cents: prev.income_cents,
      prev_expense_cents: prev.expense_cents,
      d_income_cents: tot.income_cents - prev.income_cents,
      d_expense_cents: tot.expense_cents - prev.expense_cents
    }
  });
});

app.get("/api/entries", (req,res)=>{
  const period = String(req.query.period || "");
  const user_id = String(req.query.user_id || "") || getLastUserId();
  const limit = Math.min(Number(req.query.limit || 200), 500);

  if (period){
    const [start,end] = periodToRange(period, user_id);
    return res.json(listEntriesPeriod.all({ user_id, start, end, limit }));
  }
  res.json(listEntriesAll.all({ user_id, limit }));
});

app.get("/api/export.csv", (req,res)=>{
  const period = String(req.query.period || "");
  const user_id = String(req.query.user_id || "") || getLastUserId();
  const limit = 2000;

  let rows = [];
  if (period){
    const [start,end] = periodToRange(period, user_id);
    rows = listEntriesPeriod.all({ user_id, start, end, limit });
  } else {
    rows = listEntriesAll.all({ user_id, limit });
  }

  const header = ["id","type","amount_cents","currency","category","title","note","occur_at","created_at"];
  const esc = (v)=> `"${String(v??"").replace(/"/g,'""')}"`;
  const lines = [header.join(",")].concat(rows.map(r=> header.map(k=>esc(r[k])).join(",")));

  res.setHeader("Content-Type","text/csv; charset=utf-8");
  res.setHeader("Content-Disposition",'attachment; filename="ara-export.csv"');
  res.send(lines.join("\n"));
});

app.get("/api/annual", (req,res)=>{
  const user_id = String(req.query.user_id || "") || getLastUserId();
  const year = Number(req.query.year || dayjs().year());
  const period_type = String(req.query.period_type || "month"); // month|cycle
  const a = annualSummary(user_id, year, period_type);
  res.json({ user_id, user_name: USER_NAME, ...a });
});

app.get("/app", (_,res)=> res.sendFile(path.join(__dirname,"app.html")));

app.get("/health", (_,res)=> res.status(200).send("ok"));
app.get("/", (_,res)=> res.send("Ara API running"));

app.listen(PORT, ()=> console.log("API on http://localhost:" + PORT));

// ---------- reminders worker ----------
cron.schedule("* * * * *", async ()=>{
  const nowIso = new Date().toISOString();
  const rows = dueReminders.all(nowIso);
  for (const r of rows){
    try{
      await bot.telegram.sendMessage(r.chat_id, `${USER_NAME}: ${stripWeird(r.note)}`);
      markReminderSent.run(r.id, new Date().toISOString());
    }catch{}
  }
});
console.log("Ara Telegram bot running");