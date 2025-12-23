const dayjs = require("dayjs");

function toCents(x) {
  const n = Number(String(x).replace(",", ".").replace("€", "").trim());
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

function extractAmount(text) {
  const m = String(text).match(/(\d+(?:[.,]\d{1,2})?)\s*€?/);
  return m ? toCents(m[1]) : null;
}

function parseDateTime(text) {
  const t = String(text);

  // mañana 10:30
  let m = t.match(/\bmañana\b\s+(\d{1,2}):(\d{2})/i);
  if (m)
    return dayjs()
      .add(1, "day")
      .hour(+m[1])
      .minute(+m[2])
      .second(0)
      .millisecond(0)
      .toISOString();

  // hoy 18:00
  m = t.match(/\bhoy\b\s+(\d{1,2}):(\d{2})/i);
  if (m)
    return dayjs()
      .hour(+m[1])
      .minute(+m[2])
      .second(0)
      .millisecond(0)
      .toISOString();

  // el 02/01 10:00 (año opcional)
  m = t.match(/\b(?:el\s*)?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s+(\d{1,2}):(\d{2})/i);
  if (m) {
    const d = +m[1],
      mo = +m[2] - 1;
    const yRaw = m[3];
    const y = yRaw ? (String(yRaw).length === 2 ? 2000 + +yRaw : +yRaw) : dayjs().year();
    const hh = +m[4],
      mm = +m[5];
    return dayjs(new Date(y, mo, d, hh, mm, 0, 0)).toISOString();
  }

  return null;
}

function cleanNote(text) {
  return String(text)
    .replace(/^(gasto|gast[eé]|pag[ué]e|ingreso|cobr[eé]|me han pagado)\s+/i, "")
    .replace(/\brecu[eé]rdame\b/i, "")
    .trim();
}

function parse(text) {
  const t = String(text || "").trim();

  // tarea: ...
  let m = t.match(/^(tarea|pendiente)\s*:\s*(.*)$/i);
  if (m) {
    const occur_at = parseDateTime(m[2]);
    const title = m[2].replace(/\b(hoy|mañana)\b.*$/i, "").trim() || m[2].trim();
    return { type: "task", title, occur_at };
  }

  // nota: ...
  m = t.match(/^(nota)\s*:\s*(.*)$/i);
  if (m) return { type: "note", note: m[2] };

  // recuérdame ...
  m = t.match(/^recu[eé]rdame\s+(.*)$/i);
  if (m) {
    const occur_at = parseDateTime(m[1]);
    return { type: "reminder", note: cleanNote(m[1]), occur_at };
  }

  // gasto explícito
  m = t.match(/^(gasto|gast[eé]|pag[ué]e)\s+(.*)$/i);
  if (m) return { type: "expense", amount_cents: extractAmount(m[2]), note: cleanNote(m[2]) };

  // ingreso explícito
  m = t.match(/^(ingreso|cobr[eé]|me han pagado)\s+(.*)$/i);
  if (m) return { type: "income", amount_cents: extractAmount(m[2]), note: cleanNote(m[2]) };

  // shorthand: "Amazon 49,90" / "20€ bebidas"
  const amount_cents = extractAmount(t);
  if (amount_cents != null) return { type: "expense", amount_cents, note: cleanNote(t) };

  return { type: "unknown" };
}

module.exports = { parse };