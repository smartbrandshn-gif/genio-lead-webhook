import "dotenv/config";
import express from "express";
import nodemailer from "nodemailer";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerPowerFmRoutes } from "./powerfm.js";

const PORT = Number(process.env.PORT || 10000);
const LEAD_WEBHOOK_SECRET = process.env.LEAD_WEBHOOK_SECRET || "";
const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_APP_PASSWORD = process.env.SMTP_APP_PASSWORD || "";
const LEAD_TO_EMAIL = process.env.LEAD_TO_EMAIL || "";
// Genio Demo (sales demo agent): destino propio, no afecta LEAD_TO_EMAIL de otros clientes
const DEMO_LEAD_TO_EMAIL = process.env.DEMO_LEAD_TO_EMAIL || "smartbrandshn@gmail.com";
const DEMO_FROM_EMAIL = "genionotificaciones@gmail.com";
const GENIO_NOTIFICACIONES_FROM = `"Genio Notificaciones" <genionotificaciones@gmail.com>`;
const PEDIDO_TO_EMAIL = process.env.PEDIDO_TO_EMAIL || "";
const LEAD_FROM_NAME = process.env.LEAD_FROM_NAME || "Genio Demo";
const CLIENT_LABEL = process.env.CLIENT_LABEL || "Genio Demo";

const CANALES = new Set(["whatsapp", "telefono", "email"]);
const PLACEHOLDER_BAD =
  /(sin\s+nombre|sin\s+especificar|n[uú]mero\s+entrante|usuario\s+sin|no\s+proporcionad|unknown|(?<![\p{L}\p{N}_])n\/?a(?![\p{L}\p{N}_])|pendiente|placeholder|(?<![\p{L}\p{N}_])999999(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])caller[_-]?id(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])telefono(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])whatsapp(?![\p{L}\p{N}_])|por\s+definir|sin\s+horario|a\s+definir|despu[eé]s|luego|cuando\s+sea)/iu;

const app = express();
app.use((req, res, next) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    req.rawBody = Buffer.concat(chunks);
    const ct = (req.headers["content-type"] || "").toLowerCase();
    const rawText = req.rawBody.toString("utf8");
    req.rawText = rawText;
    req.body = {};
    try {
      if (rawText.trim()) {
        if (ct.includes("json") || rawText.trim().startsWith("{")) {
          req.body = JSON.parse(rawText);
        } else {
          try {
            req.body = JSON.parse(rawText);
          } catch {
            req.body = Object.fromEntries(new URLSearchParams(rawText));
          }
        }
      }
    } catch {
      req.body = {};
    }
    next();
  });
});

function guatemalaTimestamp(date = new Date()) {
  const raw = new Intl.DateTimeFormat("es-GT", {
    timeZone: "America/Guatemala",
    dateStyle: "full",
    timeStyle: "medium",
  }).format(date);
  // Día y mes con mayúscula inicial (Jueves, Octubre) en correos/notificaciones
  return raw.replace(
    /\b(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/gi,
    (w) => w.charAt(0).toUpperCase() + w.slice(1)
  );
}

function checkSecret(req) {
  if (!LEAD_WEBHOOK_SECRET) {
    return { ok: false, status: 500, error: "LEAD_WEBHOOK_SECRET no configurado" };
  }
  const header = req.get("X-Lead-Secret") || req.get("x-lead-secret") || "";
  const query = typeof req.query.secret === "string" ? req.query.secret : "";
  const provided = header || query;
  if (!provided || provided !== LEAD_WEBHOOK_SECRET) {
    return { ok: false, status: 401, error: "Secreto inválido o ausente" };
  }
  return { ok: true };
}

function looksFake(v) {
  const s = String(v || "").trim();
  if (!s) return true;
  if (PLACEHOLDER_BAD.test(s)) return true;
  return false;
}

// Pedido/detalle: texto libre (platos con tildes, «Proteína», «Al mojo», comentarios). Solo es «falso» si está vacío
// o si TODO el valor es un placeholder; nunca rechazar un pedido real por una palabra suelta dentro del texto.
const PEDIDO_PLACEHOLDER_ONLY =
  /^(?:n\/?a|ninguno|ning[uú]n|nada|vac[ií]o|pendiente|placeholder|unknown|sin\s+especificar|por\s+definir|a\s+definir|no\s+proporcionad[oa]|-+|\.+)$/iu;
function looksFakePedido(v) {
  const s = String(v || "").trim();
  if (!s) return true;
  return PEDIDO_PLACEHOLDER_ONLY.test(s);
}

function pick(map, names) {
  for (const n of names) {
    if (map[n] != null && String(map[n]).trim() !== "") return String(map[n]).trim();
  }
  return "";
}

function extractLead(req) {
  const merged = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  const nombre = pick(merged, ["nombre", "name"]);
  const telefono = pick(merged, ["telefono_whatsapp", "telefono", "whatsapp", "phone", "caller_number", "from"]);
  const interes = pick(merged, ["interes", "interest", "rubro", "producto"]).toLowerCase();
  const horario = pick(merged, ["horario_contacto", "horario"]);
  let canal = pick(merged, ["canal_preferido", "canal"]).toLowerCase();
  if (canal === "correo" || canal === "mail") canal = "email";
  if (canal === "llamada" || canal === "phone") canal = "telefono";
  if (canal === "wa") canal = "whatsapp";
  const notas = pick(merged, ["notas", "notes", "summary"]);
  const negocio = pick(merged, ["negocio", "empresa", "business"]);
  const plan_interes = pick(merged, ["plan_interes", "plan"]);
  // Same multi-source phone resolve as pedidos (body.caller_id → X-Caller-Number)
  const phone = resolveCallerPhone(req);
  return {
    nombre,
    telefono_whatsapp: telefono,
    interes,
    horario_contacto: horario,
    canal_preferido: canal,
    notas,
    negocio,
    plan_interes,
    caller_id: phone.caller_id,
    _callerIdSource: phone.source,
    _bodyKeys: bodyKeysForLog(req),
    _xCallerNumberPresent: phone.xCallerNumberPresent,
    _callerIdDestTestPresent: phone.callerIdDestTestPresent,
    _callerIdDestTestForLog: phone.callerIdDestTestForLog,
  };
}

function validateLead(lead) {
  if (!lead.nombre || looksFake(lead.nombre)) return { ok: false, error: "nombre real es requerido" };
  if (!lead.telefono_whatsapp || looksFake(lead.telefono_whatsapp) || !/\d{7,}/.test(lead.telefono_whatsapp)) {
    return { ok: false, error: "telefono real es requerido" };
  }
  if (!lead.interes || looksFake(lead.interes)) return { ok: false, error: "interes/rubro es requerido" };
  // Demo mode (Genio Demo sales agent): negocio present → horario/notas optional
  const demo = Boolean(lead.negocio);
  if (demo && looksFake(lead.negocio)) return { ok: false, error: "negocio real es requerido" };
  if (!demo && (!lead.horario_contacto || looksFake(lead.horario_contacto))) {
    return { ok: false, error: "horario_contacto real es requerido" };
  }
  if (lead.canal_preferido && !CANALES.has(lead.canal_preferido)) {
    return { ok: false, error: "canal_preferido debe ser whatsapp|telefono|email" };
  }
  if (!lead.canal_preferido) lead.canal_preferido = "telefono";
  if (!demo && (!lead.notas || looksFake(lead.notas) || /sin\s+notas/i.test(lead.notas))) {
    return { ok: false, error: "notas reales son requeridas" };
  }
  return { ok: true };
}

function buildEmail(lead) {
  const ts = guatemalaTimestamp();
  const subject = lead.negocio
    ? `Nuevo lead: ${lead.nombre}`
    : `[Lead ${CLIENT_LABEL}] ${lead.interes} — ${lead.nombre}`;
  const text = [
    `Nuevo lead — ${CLIENT_LABEL}`,
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Nombre: ${lead.nombre}`,
    ...(lead.negocio ? [`Negocio: ${lead.negocio}`] : []),
    ...(lead.plan_interes ? [`Plan de interés: ${lead.plan_interes}`] : []),
    `Teléfono / WhatsApp: ${lead.telefono_whatsapp}`,
    `Interés / rubro: ${lead.interes}`,
    `Horario: ${lead.horario_contacto || "(n/a)"}`,
    `Canal: ${lead.canal_preferido}`,
    `Notas: ${lead.notas || "(sin notas)"}`,
    `Número de cliente: ${lead.caller_id || "(n/a)"}`,
  ].join("\n");
  if (lead.negocio) {
    const { kvTable, card } = EMAIL_UI;
    const contacto = [["Nombre completo", lead.nombre], ["Teléfono", EMAIL_UI.fmtTel(lead.telefono_whatsapp)]];
    const negocio = [["Nombre del negocio", lead.negocio], ["Rubro / interés", lead.interes.charAt(0).toUpperCase() + lead.interes.slice(1)]];
    if (lead.plan_interes) negocio.push(["Plan de interés", lead.plan_interes]);
    const cards = [card("Contacto", kvTable(contacto)), card("Negocio", kvTable(negocio))];
    if (lead.horario_contacto) cards.push(card("Horario de contacto", kvTable([["Horario", lead.horario_contacto]])));
    if (lead.notas) cards.push(EMAIL_UI.notasCard(lead.notas));
    return { subject, text, html: EMAIL_UI.shell(ts, "", cards) }; // franja verde: solo fecha/hora (mismo diseño Manzano)
  }
  const esc = (s) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const row = (l, v) =>
    `<tr><td style="padding:6px 12px;font-weight:600">${esc(l)}</td><td style="padding:6px 12px">${esc(v)}</td></tr>`;
  const html = `<!DOCTYPE html><html lang="es"><body style="font-family:system-ui,sans-serif;background:#f8fafc;padding:24px">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
    <div style="background:#0f766e;color:#fff;padding:16px 20px">
      <h1 style="margin:0;font-size:18px">Lead — ${esc(CLIENT_LABEL)}</h1>
      <p style="margin:4px 0 0;opacity:.9;font-size:13px">Genio Demo</p>
    </div>
    <p style="padding:16px 20px 0;color:#64748b;font-size:13px">${esc(ts)}</p>
    <table style="width:100%;border-collapse:collapse;margin:8px 0 16px">
      ${row("Nombre", lead.nombre)}
      ${lead.negocio ? row("Negocio", lead.negocio) : ""}
      ${lead.plan_interes ? row("Plan de interés", lead.plan_interes) : ""}
      ${row("Teléfono / WhatsApp", lead.telefono_whatsapp)}
      ${row("Interés / rubro", lead.interes)}
      ${row("Horario", lead.horario_contacto || "(n/a)")}
      ${row("Canal", lead.canal_preferido)}
      ${row("Notas", lead.notas || "(sin notas)")}
      ${row("Número de cliente", lead.caller_id || "(n/a)")}
    </table>
  </div></body></html>`;
  return { subject, text, html };
}

function normalizePago(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (!s) return "";
  if (/\b(efectivo|cash|dinero|billete|contado)\b/.test(s) || s === "efectivo") return "Efectivo";
  if (/\b(tarjeta|card|credito|credito|debito|visa|mastercard|credit|debit)\b/.test(s) || s === "tarjeta") {
    return "Tarjeta";
  }
  return "";
}

/** Non-empty RTN; case-insensitive "no" → exact "No"; else free text (name + number). */
function normalizeRtn(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^no$/i.test(s)) return "No";
  return s;
}

/** número de cliente: digits the customer dictates. Empty/fake → "no" (pedido validation will reject "no"). */
function normalizeCallerId(raw) {
  const s = String(raw || "").trim();
  if (!s) return "no";
  if (/^no$/i.test(s)) return "no";
  if (looksFake(s)) return "no";
  return s;
}

/**
 * Resolve número de cliente for Wangs pedidos.
 * Order: body.numero_cliente / caller_id → header X-Caller-Number (digits only).
 * Missing → "no" (validatePedido rejects). Never use destination_number as the customer phone.
 */
function resolveCallerPhone(req) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const bodyRaw =
    body.numero_cliente != null && String(body.numero_cliente).trim() !== ""
      ? body.numero_cliente
      : body.caller_id != null && String(body.caller_id).trim() !== ""
        ? body.caller_id
        : body.callerId != null && String(body.callerId).trim() !== ""
          ? body.callerId
          : body.telefono != null && String(body.telefono).trim() !== ""
            ? body.telefono
            : "";
  // Express req.get is case-insensitive; detect header key presence separately
  const headerHeaderPresent = Object.keys(req.headers || {}).some(
    (k) => k.toLowerCase() === "x-caller-number"
  );
  const headerRaw = req.get("X-Caller-Number") || "";
  const fromBody = bodyRaw ? normalizeCallerId(bodyRaw) : "";
  const fromHeaderRaw = headerRaw ? normalizeCallerId(headerRaw) : "";
  const fromHeader = fromHeaderRaw && fromHeaderRaw !== "no" ? fromHeaderRaw : "";
  // Prefer client-dictated body; header only if it has real digits
  const resolved = (fromBody && fromBody !== "no" ? fromBody : "") || fromHeader || fromBody || "no";
  let source = "";
  if (fromBody && fromBody !== "no") source = "body.numero_cliente";
  else if (fromHeader) source = "header.X-Caller-Number";
  else source = "default.no";
  const destTestRaw =
    body.caller_id_dest_test != null ? String(body.caller_id_dest_test).trim() : "";
  return {
    caller_id: resolved,
    source,
    bodyCallerIdPresent: Boolean(String(bodyRaw || "").trim()),
    xCallerNumberPresent: headerHeaderPresent,
    callerIdDestTestPresent: Boolean(destTestRaw),
    callerIdDestTestForLog: destTestRaw || undefined,
    _callerIdRaw: bodyRaw || headerRaw || "",
  };
}

function bodyKeysForLog(req) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  return Object.keys(body);
}

function extractPedido(req) {
  const merged = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  const nombre_cliente = pick(merged, ["nombre_cliente", "nombre", "name"]);
  const pedido_completo = pick(merged, ["pedido_completo", "pedido", "order"]);
  let notas = pick(merged, ["notas", "notes"]);
  // Optional: empty / omit / "sin notas" → treat as empty
  if (!notas || /sin\s+notas/i.test(notas) || looksFake(notas)) notas = "";
  // Opcional (solo email Wangs): p. ej. "salsa aparte". Vacío / falso / "sin comentario" → "".
  let comentario_cocina = pick(merged, ["comentario_cocina", "comentario_para_cocina", "nota_cocina"]);
  comentario_cocina = String(comentario_cocina || "").replace(/\s+/g, " ").trim();
  if (
    !comentario_cocina ||
    looksFake(comentario_cocina) ||
    /^(sin|ning[uú]n[ao]?|no\s+(hay|aplica|tiene))\b.{0,20}$/i.test(comentario_cocina) ||
    /^(n\/?a|ninguno|ninguna|no|null|undefined)$/i.test(comentario_cocina)
  ) comentario_cocina = "";
  else if (comentario_cocina.length > 300) comentario_cocina = comentario_cocina.slice(0, 300).trim();
  const total_pedido = pick(merged, ["total_pedido", "total", "total_del_pedido"]);
  const pagoRaw = pick(merged, ["metodo_pago", "pago", "payment"]);
  const rtnRaw = pick(merged, ["rtn", "RTN", "factura_rtn"]);
  const motivoRaw = pick(merged, ["motivo_cancelacion", "motivo", "razon_cancelacion", "reason"]);
  // Wangs envía el tipo de pedido en `tipo` ('recoger' | 'comer en el restaurante').
  // Aliases por compatibilidad. Vacío si no viene; no se valida (el pedido sigue).
  const tipoRaw = pick(merged, ["tipo", "tipo_pedido", "modalidad", "para"]);
  const tipo_pedido = rossoTipoPedido(tipoRaw) || tipoRaw;
  const phone = resolveCallerPhone(req);
  return {
    nombre_cliente,
    pedido_completo,
    notas,
    comentario_cocina,
    total_pedido,
    tipo_pedido,
    metodo_pago: normalizePago(pagoRaw),
    rtn: normalizeRtn(rtnRaw),
    motivo_cancelacion: motivoRaw && !looksFake(motivoRaw) ? String(motivoRaw).trim() : "",
    caller_id: phone.caller_id,
    _pagoRaw: pagoRaw,
    _rtnRaw: rtnRaw,
    _callerIdRaw: phone._callerIdRaw,
    _callerIdSource: phone.source,
    _bodyKeys: bodyKeysForLog(req),
    _xCallerNumberPresent: phone.xCallerNumberPresent,
    _callerIdDestTestPresent: phone.callerIdDestTestPresent,
    _callerIdDestTestForLog: phone.callerIdDestTestForLog,
  };
}

function validatePedido(pedido) {
  if (!pedido.nombre_cliente || looksFake(pedido.nombre_cliente)) {
    return { ok: false, error: "nombre_cliente real es requerido" };
  }
  if (!pedido.pedido_completo || looksFakePedido(pedido.pedido_completo)) {
    return { ok: false, error: "pedido_completo es requerido" };
  }
  if (!pedido.total_pedido || looksFake(pedido.total_pedido)) {
    return { ok: false, error: "total_pedido es requerido" };
  }
  if (!pedido.metodo_pago) {
    return { ok: false, error: 'metodo_pago debe ser "Efectivo" o "Tarjeta"' };
  }
  if (!pedido.rtn) {
    return { ok: false, error: "Falta el campo rtn: usa No si no quiere factura, o nombre y número de RTN si sí" };
  }
  // número de cliente: MUST be real digits the customer gave (never invent / never "no")
  const phone = String(pedido.caller_id || "").trim();
  if (
    !phone ||
    /^no$/i.test(phone) ||
    looksFake(phone) ||
    !/\d{7,}/.test(phone)
  ) {
    return {
      ok: false,
      error:
        "numero_cliente real es requerido: digitos que el cliente diga (no inventar, no omitir)",
    };
  }
  return { ok: true };
}

/** Soften literal \\n / \\r\\n from agents into real newlines; trim each line;
 *  normalize common Spanish quantity words to digits (uno→1 … cinco→5). */
function normalizePedidoQtyWords(line) {
  const map = {
    uno: "1",
    una: "1",
    dos: "2",
    tres: "3",
    cuatro: "4",
    cinco: "5",
  };
  return String(line || "").replace(
    /\b(uno|una|dos|tres|cuatro|cinco)\b/gi,
    (m) => map[m.toLowerCase()] || m
  );
}

function formatPedidoCompleto(raw) {
  return String(raw || "")
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\n")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => normalizePedidoQtyWords(line.trim()))
    .join("\n");
}


function buildCancelPedidoEmail(pedido) {
  // esc/row no existían en este scope ("esc is not defined" → 502); usar helpers compartidos
  const esc = escHtml;
  const row = htmlRow;
  const ts = guatemalaTimestamp();
  const subject = `[CANCELADO Wangs] ${pedido.nombre_cliente} — ${pedido.total_pedido}`;
  const pedidoBody = formatPedidoCompleto(pedido.pedido_completo);
  const numeroCliente = pedido.caller_id || "no";
  const motivo = pedido.motivo_cancelacion || "El cliente canceló el pedido en la llamada";
  const text = [
    "PEDIDO CANCELADO — Wangs",
    "NO PREPARAR / NO ENTREGAR",
    `Hora: ${ts}`,
    `Motivo: ${motivo}`,
    "",
    `Cliente: ${pedido.nombre_cliente}`,
    "Pedido (cancelado):",
    pedidoBody,
    `Notas / solicitudes especiales: ${pedido.notas || "(ninguna)"}`,
    `Total: ${pedido.total_pedido}`,
    `Método de pago: ${pedido.metodo_pago}`,
    `RTN: ${pedido.rtn}`,
    `número de cliente: ${numeroCliente}`,
  ].join("\n");
  const pedidoHtml = `<div style="padding:4px 20px 12px">
      <div style="font-weight:600;margin:0 0 8px;font-size:14px">Pedido cancelado</div>
      <pre style="margin:0;padding:12px 14px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;white-space:pre-line;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,'Liberation Mono',monospace,system-ui;font-size:14px;line-height:1.45;color:#1c1917">${esc(pedidoBody)}</pre>
    </div>`;
  const html = `<!DOCTYPE html><html lang="es"><body style="font-family:system-ui,sans-serif;background:#f8fafc;padding:24px">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
    <div style="background:#b91c1c;color:#fff;padding:16px 20px">
      <h1 style="margin:0;font-size:18px">PEDIDO CANCELADO — Wangs</h1>
      <p style="margin:4px 0 0;opacity:.9;font-size:13px">NO PREPARAR · Genio</p>
    </div>
    <p style="padding:16px 20px 0;color:#64748b;font-size:13px">${esc(ts)}</p>
    <table style="width:100%;border-collapse:collapse;margin:8px 0 0">
      ${row("Motivo", motivo)}
      ${row("Cliente", pedido.nombre_cliente)}
    </table>
    ${pedidoHtml}
    <table style="width:100%;border-collapse:collapse;margin:0 0 16px">
      ${row("Notas / solicitudes", pedido.notas || "(ninguna)")}
      ${row("Total", pedido.total_pedido)}
      ${row("Método de pago", pedido.metodo_pago)}
      ${row("RTN", pedido.rtn)}
      ${row("número de cliente", numeroCliente)}
    </table>
  </div></body></html>`;
  return { subject, text, html };
}

/* ---------- Diseño de email compartido (cards, verde #166534) ---------- */
const EMAIL_UI = (() => {
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const ACCENT = "#166534", ACCENT_BG = "#f0fdf4", ACCENT_SUB = "#bbf7d0";
  const kv = (l, v, last) => `<tr><td style="${F}padding:8px 0;font-size:13px;color:#6b7280;width:38%;vertical-align:top;${last ? "" : "border-bottom:1px solid #f1f1f1;"}">${escHtml(l)}</td><td style="${F}padding:8px 0;font-size:14px;color:#111827;font-weight:bold;vertical-align:top;${last ? "" : "border-bottom:1px solid #f1f1f1;"}">${escHtml(v)}</td></tr>`;
  const kvTable = (r) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">${r.map(([a, b], i) => kv(a, b, i === r.length - 1)).join("")}</table>`;
  const card = (t, inner) => `<tr><td style="padding:0 24px 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;border:1px solid #e5e7eb;border-radius:8px;background:#ffffff">
    <tr><td style="${F}padding:12px 16px 4px;font-size:12px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:${ACCENT}">${escHtml(t)}</td></tr>
    <tr><td style="padding:0 16px 12px">${inner}</td></tr></table></td></tr>`;
  const itemsTable = (items, total, extra = []) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin-top:8px">
    <tr><td style="${F}padding:6px 10px;font-size:11px;font-weight:bold;text-transform:uppercase;color:#6b7280;background:#f9fafb;border-bottom:1px solid #e5e7eb">Detalle del pedido</td></tr>
    ${items.map((it) => {
      const t = String(it).trim();
      const bullet = /^[·•]/.test(t);
      const sub = /^[-–—]/.test(t);
      const pad = bullet
        ? "padding:3px 10px 3px 36px;font-size:13px;color:#374151;"
        : sub
          ? "padding:6px 10px 4px 18px;font-size:13px;color:#6b7280;font-weight:600;"
          : "padding:9px 10px;font-size:14px;color:#111827;font-weight:bold;";
      return `<tr><td style="${F}${pad}border-bottom:1px solid #f1f1f1">${escHtml(it)}</td></tr>`;
    }).join("")}${extra.length ? `<tr><td style="padding:4px 0 8px">${kvTable(extra)}</td></tr>` : ""}
    <tr><td style="padding:0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse"><tr>
      <td style="${F}padding:12px 10px;font-size:15px;font-weight:bold;color:${ACCENT};background:${ACCENT_BG}">Total</td>
      <td align="right" style="${F}padding:12px 10px;font-size:16px;font-weight:bold;color:${ACCENT};background:${ACCENT_BG};text-align:right">${escHtml(total)}</td></tr></table></td></tr></table>`;
  const notasCard = (notas) => card("Notas", `<div style="${F}font-size:14px;color:#111827;line-height:1.5;padding-top:6px">${escHtml(notas)}</div>`);
  const shell = (title, subtitle, cards) => `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3f4f6">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f4f6"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-collapse:separate;border:1px solid #e5e7eb;border-radius:10px">
  <tr><td style="background:${ACCENT};padding:22px 24px;border-radius:10px 10px 0 0">
    <div style="${F}font-size:20px;font-weight:bold;color:#ffffff">${escHtml(title)}</div>
    ${subtitle ? `<div style="${F}font-size:13px;color:${ACCENT_SUB};padding-top:6px">${escHtml(subtitle)}</div>` : ""}
  </td></tr>
  <tr><td style="height:20px;line-height:20px;font-size:0">&nbsp;</td></tr>
  ${cards.join("\n  ")}
  <tr><td style="${F}padding:4px 24px 20px;font-size:11px;color:#9ca3af;text-align:center">Notificación automática · Genio</td></tr>
</table></td></tr></table></body></html>`;
  const fmtTel = (t) => { const d = String(t || "").replace(/\D/g, "").replace(/^504(?=\d{8}$)/, ""); return d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4)}` : String(t || ""); };
  return { kv, kvTable, card, itemsTable, notasCard, shell, fmtTel };
})();

// Solo Wangs: detalle agrupado estilo Manzano. Cada línea sin guion = encabezado del plato
// (ej. «1 Solo 18»); líneas con -, •, *, · = opciones de ese plato → «• …» (sangría).
// No se parte por comas ni « y » (así «Aderezos: 2 Ranch, 1 Blue Cheese» queda en una sola línea).
// Si el pedido viene en un solo párrafo (sin saltos de línea), se usa el split anterior.
function wangsDetalleItems(body) {
  const lines = String(body || "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return rossoSplitItems(body);
  return lines.map((l) => {
    const m = l.match(/^[-–•*·]\s*(.*)$/);
    return m ? `• ${m[1].trim()}` : l;
  }).filter((l) => l !== "•");
}

function buildPedidoEmail(pedido) {
  const ts = guatemalaTimestamp();
  const subject = `Nuevo pedido: ${pedido.nombre_cliente}`;
  const pedidoBody = formatPedidoCompleto(pedido.pedido_completo);
  const detalleItems = wangsDetalleItems(pedidoBody);
  const numeroCliente = pedido.caller_id || "no";
  const tipoPedido = pedido.tipo_pedido || "(no indicado)";
  const text = [
    "Nuevo pedido — Wangs",
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Cliente: ${pedido.nombre_cliente}`,
    "Pedido:",
    detalleItems.map((l, i) => (l.startsWith("• ") ? `   ${l}` : (i ? `\n${l}` : l))).join("\n"),
    ...(pedido.comentario_cocina ? [`Comentario para cocina: ${pedido.comentario_cocina}`] : []),
    `Notas / solicitudes especiales: ${pedido.notas || "(ninguna)"}`,
    `Total: ${pedido.total_pedido}`,
    `Tipo de pedido: ${tipoPedido}`,
    `Método de pago: ${pedido.metodo_pago}`,
    `RTN: ${pedido.rtn}`,
    `número de cliente: ${numeroCliente}`,
  ].join("\n");
  const { kvTable, card } = EMAIL_UI;
  const cards = [
    card("Cliente", kvTable([["Nombre", pedido.nombre_cliente], ["Teléfono", EMAIL_UI.fmtTel(numeroCliente)]])),
    card("Pedido", kvTable([["Tipo de pedido", tipoPedido], ["Método de pago", pedido.metodo_pago]]) + EMAIL_UI.itemsTable(detalleItems, String(pedido.total_pedido), pedido.comentario_cocina ? [["Comentario para cocina", pedido.comentario_cocina]] : [])),
    card("Factura", kvTable([["RTN", pedido.rtn]])),
  ];
  if (pedido.notas) cards.push(EMAIL_UI.notasCard(pedido.notas));
  const html = EMAIL_UI.shell(ts, "", cards); // franja verde: solo fecha/hora
  return { subject, text, html };
}

/* ---------- Restaurantes adicionales (slug /enviar-pedido) ----------
 * Builders parametrizados por nombre de negocio. Mismo formato que Wangs
 * (los builders/rutas de Wangs arriba y abajo NO se tocan).
 */
function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function htmlRow(l, v) {
  return `<tr><td style="padding:6px 12px;font-weight:600;vertical-align:top">${escHtml(l)}</td><td style="padding:6px 12px">${escHtml(v)}</td></tr>`;
}

function buildPedidoEmailFor(business, pedido) {
  const ts = guatemalaTimestamp();
  const subject = `[Pedido ${business}] ${pedido.nombre_cliente} — ${pedido.total_pedido}`;
  const pedidoBody = formatPedidoCompleto(pedido.pedido_completo);
  const numeroCliente = pedido.caller_id || "no";
  const text = [
    `Nuevo pedido — ${business}`,
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Cliente: ${pedido.nombre_cliente}`,
    "Pedido:",
    pedidoBody,
    `Notas / solicitudes especiales: ${pedido.notas || "(ninguna)"}`,
    `Total: ${pedido.total_pedido}`,
    `Método de pago: ${pedido.metodo_pago}`,
    `RTN: ${pedido.rtn}`,
    `número de cliente: ${numeroCliente}`,
  ].join("\n");
  const pedidoHtml = `<div style="padding:4px 20px 12px">
      <div style="font-weight:600;margin:0 0 8px;font-size:14px">Pedido</div>
      <pre style="margin:0;padding:12px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;white-space:pre-line;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,'Liberation Mono',monospace,system-ui;font-size:14px;line-height:1.45;color:#1c1917">${escHtml(pedidoBody)}</pre>
    </div>`;
  const html = `<!DOCTYPE html><html lang="es"><body style="font-family:system-ui,sans-serif;background:#f8fafc;padding:24px">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
    <div style="background:#b45309;color:#fff;padding:16px 20px">
      <h1 style="margin:0;font-size:18px">Pedido — ${escHtml(business)}</h1>
      <p style="margin:4px 0 0;opacity:.9;font-size:13px">Genio · notificaciones</p>
    </div>
    <p style="padding:16px 20px 0;color:#64748b;font-size:13px">${escHtml(ts)}</p>
    <table style="width:100%;border-collapse:collapse;margin:8px 0 0">
      ${htmlRow("Cliente", pedido.nombre_cliente)}
    </table>
    ${pedidoHtml}
    <table style="width:100%;border-collapse:collapse;margin:0 0 16px">
      ${htmlRow("Notas / solicitudes", pedido.notas || "(ninguna)")}
      ${htmlRow("Total", pedido.total_pedido)}
      ${htmlRow("Método de pago", pedido.metodo_pago)}
      ${htmlRow("RTN", pedido.rtn)}
      ${htmlRow("número de cliente", numeroCliente)}
    </table>
  </div></body></html>`;
  return { subject, text, html };
}

function buildCancelPedidoEmailFor(business, pedido) {
  const ts = guatemalaTimestamp();
  const subject = `[CANCELADO ${business}] ${pedido.nombre_cliente} — ${pedido.total_pedido}`;
  const pedidoBody = formatPedidoCompleto(pedido.pedido_completo);
  const numeroCliente = pedido.caller_id || "no";
  const motivo = pedido.motivo_cancelacion || "El cliente canceló el pedido en la llamada";
  const text = [
    `PEDIDO CANCELADO — ${business}`,
    "NO PREPARAR / NO ENTREGAR",
    `Hora: ${ts}`,
    `Motivo: ${motivo}`,
    "",
    `Cliente: ${pedido.nombre_cliente}`,
    "Pedido (cancelado):",
    pedidoBody,
    `Notas / solicitudes especiales: ${pedido.notas || "(ninguna)"}`,
    `Total: ${pedido.total_pedido}`,
    `Método de pago: ${pedido.metodo_pago}`,
    `RTN: ${pedido.rtn}`,
    `número de cliente: ${numeroCliente}`,
  ].join("\n");
  const pedidoHtml = `<div style="padding:4px 20px 12px">
      <div style="font-weight:600;margin:0 0 8px;font-size:14px">Pedido cancelado</div>
      <pre style="margin:0;padding:12px 14px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;white-space:pre-line;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,'Liberation Mono',monospace,system-ui;font-size:14px;line-height:1.45;color:#1c1917">${escHtml(pedidoBody)}</pre>
    </div>`;
  const html = `<!DOCTYPE html><html lang="es"><body style="font-family:system-ui,sans-serif;background:#f8fafc;padding:24px">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
    <div style="background:#b91c1c;color:#fff;padding:16px 20px">
      <h1 style="margin:0;font-size:18px">PEDIDO CANCELADO — ${escHtml(business)}</h1>
      <p style="margin:4px 0 0;opacity:.9;font-size:13px">NO PREPARAR · Genio</p>
    </div>
    <p style="padding:16px 20px 0;color:#64748b;font-size:13px">${escHtml(ts)}</p>
    <table style="width:100%;border-collapse:collapse;margin:8px 0 0">
      ${htmlRow("Motivo", motivo)}
      ${htmlRow("Cliente", pedido.nombre_cliente)}
    </table>
    ${pedidoHtml}
    <table style="width:100%;border-collapse:collapse;margin:0 0 16px">
      ${htmlRow("Notas / solicitudes", pedido.notas || "(ninguna)")}
      ${htmlRow("Total", pedido.total_pedido)}
      ${htmlRow("Método de pago", pedido.metodo_pago)}
      ${htmlRow("RTN", pedido.rtn)}
      ${htmlRow("número de cliente", numeroCliente)}
    </table>
  </div></body></html>`;
  return { subject, text, html };
}

function createTransport() {
  // Solo pruebas locales: MAIL_DRY_RUN=1 no envía nada; guarda cada mensaje (JSON, adjuntos en base64) en MAIL_DRY_RUN_DIR.
  if (process.env.MAIL_DRY_RUN === "1") {
    const json = nodemailer.createTransport({ jsonTransport: true });
    const dir = process.env.MAIL_DRY_RUN_DIR || "./.mail-dry-run";
    return {
      sendMail: async (msg) => {
        const info = await json.sendMail(msg);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`), info.message);
        return { messageId: `dry-run-${Date.now()}` };
      },
    };
  }
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: { user: SMTP_USER, pass: SMTP_APP_PASSWORD },
  });
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "genio-lead-webhook",
    client: CLIENT_LABEL,
    time: guatemalaTimestamp(),
    smtpConfigured: Boolean(SMTP_USER && SMTP_APP_PASSWORD && LEAD_TO_EMAIL),
    pedidoToConfigured: Boolean(PEDIDO_TO_EMAIL || LEAD_TO_EMAIL),
    secretConfigured: Boolean(LEAD_WEBHOOK_SECRET),
  });
});

async function handleLead(req, res) {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const lead = extractLead(req);
  console.log("[lead] inbound meta", {
    bodyKeys: lead._bodyKeys,
    xCallerNumberPresent: lead._xCallerNumberPresent,
    callerIdSource: lead._callerIdSource || "(none)",
    callerIdDestTestPresent: lead._callerIdDestTestPresent,
    // caller_id_dest_test logged for diagnostics only — never used as customer phone
    callerIdDestTest: lead._callerIdDestTestForLog,
  });
  console.log("[lead] inbound", {
    nombre: lead.nombre,
    telefono_whatsapp: lead.telefono_whatsapp,
    interes: lead.interes,
    horario_contacto: lead.horario_contacto,
    canal_preferido: lead.canal_preferido,
    notas: lead.notas,
    caller_id: lead.caller_id,
  });

  const validated = validateLead(lead);
  if (!validated.ok) return res.status(400).json({ ok: false, error: validated.error });

  if (!lead.caller_id && lead.telefono_whatsapp) lead.caller_id = lead.telefono_whatsapp;

  try {
    const transport = createTransport();
    const { subject, text, html } = buildEmail(lead);
    const leadTo = lead.negocio ? DEMO_LEAD_TO_EMAIL : LEAD_TO_EMAIL;
    const info = await transport.sendMail({
      from: lead.negocio ? `"Genio Notificaciones" <${DEMO_FROM_EMAIL}>` : `"${LEAD_FROM_NAME}" <${SMTP_USER}>`,
      to: leadTo,
      subject,
      text,
      html,
    });
    console.log(`[lead] enviado a ${leadTo} id=${info.messageId}`);
    return res.json({ ok: true, message: "Lead enviado", messageId: info.messageId });
  } catch (err) {
    console.error("[lead] SMTP", err?.message || err);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
  }
}
// Calculadora: suma precios para agentes de voz (sin email)
function handleCalcularTotal(req, res) {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });
  const b = req.body || {};
  console.log("[calcular] inbound", JSON.stringify(b).slice(0, 300));
  let nums = null;
  // Evalúa "cantidad*precio" (x, ×), quita espacios, L y comas de miles. Devuelve NaN si no es válido.
  const evalTerm = (raw) => {
    if (typeof raw === "number") return raw;
    const t = String(raw).replace(/\s+/g, "").replace(/[x×X]/g, "*").replace(/(^|\*)[LQ](?=\d)/gi, "$1");
    if (!/^\d+(\.\d+)?(\*\d+(\.\d+)?)*$/.test(t)) return NaN;
    return t.split("*").map(Number).reduce((a, n) => a * n, 1);
  };
  // Coma pegada entre dígitos con 3 dígitos después (ej. 1,380) es ambigua (miles o separador): se rechaza para que el agente reintente sin comas.
  const ambiguousComma = (str) => /\d,\d{3}(?!\d)/.test(String(str));
  const splitSum = (str) => String(str).replace(/\s+/g, "").split(/[+,;]/).filter((x) => x !== "");
  const list = b.precios ?? b.sumandos ?? b.numbers ?? b.valores;
  const rawInput = list !== undefined && list !== null && list !== "" ? list : b.expresion;
  if ((Array.isArray(rawInput) ? rawInput : [rawInput]).some((x) => typeof x === "string" && ambiguousComma(x))) {
    return res.status(400).json({ ok: false, error: "No usar comas de miles: escribir los precios sin comas, ej. 1380*2+816.50" });
  }
  if (list !== undefined && list !== null && list !== "") {
    const arr = Array.isArray(list) ? list.flatMap((x) => (typeof x === "number" ? [x] : splitSum(x))) : splitSum(list);
    nums = arr.map(evalTerm);
  } else if (typeof b.expresion === "string" && b.expresion.trim()) {
    nums = splitSum(b.expresion).map(evalTerm);
  }
  if (nums && nums.some((n) => !Number.isFinite(n))) {
    return res.status(400).json({ ok: false, error: "expresion inválida: usar solo cantidad*precio unidos con +" });
  }
  if (!nums || !nums.length) return res.status(400).json({ ok: false, error: "Enviar precios (array o lista separada por comas) o expresion" });
  if (nums.some((n) => !Number.isFinite(n))) return res.status(400).json({ ok: false, error: "Valores no numéricos" });
  const total = Math.round(nums.reduce((a, n) => a + n, 0) * 100) / 100;
  return res.json({ ok: true, total: Number(total) });
}
app.post("/webhooks/calcular-total", handleCalcularTotal);
app.post("/webhooks/calcular", handleCalcularTotal);

// Arnie's Express: día y hora exactos en Honduras (America/Tegucigalpa) y disponibilidad de desayunos. Solo lectura, sin email.
const ARNIES_EXPRESS_DIAS_ES = { Sun: "domingo", Mon: "lunes", Tue: "martes", Wed: "miércoles", Thu: "jueves", Fri: "viernes", Sat: "sábado" };
const ARNIES_EXPRESS_HORARIO_DESAYUNOS = "Lunes a viernes de 8:00 A.M. a 10:30 A.M.";
const ARNIES_EXPRESS_HORARIO_GENERAL = "Lunes a viernes de 8:00 A.M. a 8:00 P.M.; sábado y domingo de 11:00 A.M. a 7:30 P.M.";
const ARNIES_EXPRESS_MSG_DESAYUNOS_NO = "NO disponibles ahora. El desayuno es solo de lunes a viernes, de ocho a diez y media de la mañana; después de las diez y media ya no se vende desayuno.";
function arniesExpressHorario(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Tegucigalpa",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || "";
  const dia = ARNIES_EXPRESS_DIAS_ES[get("weekday")] || get("weekday");
  let hour = Number(get("hour"));
  if (hour === 24) hour = 0; // algunos engines devuelven 24 para medianoche
  const minute = Number(get("minute"));
  const esEntreSemana = !["sábado", "domingo"].includes(dia);
  const minutos = hour * 60 + minute;
  const desayunos = esEntreSemana && minutos >= 8 * 60 && minutos <= 10 * 60 + 30;
  const abierto = esEntreSemana
    ? minutos >= 8 * 60 && minutos <= 20 * 60
    : minutos >= 11 * 60 && minutos <= 19 * 60 + 30;
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return {
    ok: true,
    dia_semana: dia,
    hora_actual_honduras: `${h12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "A.M." : "P.M."}`,
    restaurante_abierto: abierto,
    desayunos_disponibles: desayunos,
    mensaje_desayunos: desayunos ? "Desayunos disponibles ahora." : ARNIES_EXPRESS_MSG_DESAYUNOS_NO,
    horario_desayunos: ARNIES_EXPRESS_HORARIO_DESAYUNOS,
    horario_general: ARNIES_EXPRESS_HORARIO_GENERAL,
  };
}
function handleHorarioArniesExpress(req, res) {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });
  return res.json(arniesExpressHorario(new Date()));
}
app.post("/webhooks/horario-arnies-express", handleHorarioArniesExpress);

app.post("/webhooks/enviar-lead", handleLead);
app.post("/webhooks/lead", handleLead);

app.post("/webhooks/enviar-pedido", async (req, res) => {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const pedido = extractPedido(req);
  console.log("[pedido] inbound meta", {
    bodyKeys: pedido._bodyKeys,
    xCallerNumberPresent: pedido._xCallerNumberPresent,
    callerIdSource: pedido._callerIdSource || "(none)",
    callerIdDestTestPresent: pedido._callerIdDestTestPresent,
    // caller_id_dest_test logged for diagnostics only — never used as customer phone
    callerIdDestTest: pedido._callerIdDestTestForLog,
  });
  console.log("[pedido] inbound", {
    nombre_cliente: pedido.nombre_cliente,
    pedido_completo: pedido.pedido_completo,
    notas: pedido.notas,
    total_pedido: pedido.total_pedido,
    metodo_pago: pedido.metodo_pago,
    rtn: pedido.rtn,
    caller_id: pedido.caller_id,
    _pagoRaw: pedido._pagoRaw,
    _rtnRaw: pedido._rtnRaw,
    _callerIdRaw: pedido._callerIdRaw,
    _callerIdSource: pedido._callerIdSource,
  });

  const validated = validatePedido(pedido);
  if (!validated.ok) return res.status(400).json({ ok: false, error: validated.error });

  const toEmail = PEDIDO_TO_EMAIL || LEAD_TO_EMAIL;
  if (!toEmail) {
    return res.status(500).json({ ok: false, error: "PEDIDO_TO_EMAIL / LEAD_TO_EMAIL no configurado" });
  }
  if (!SMTP_USER || !SMTP_APP_PASSWORD) {
    return res.status(500).json({ ok: false, error: "SMTP no configurado" });
  }

  try {
    const transport = createTransport();
    const { subject, text, html } = buildPedidoEmail(pedido);
    const info = await transport.sendMail({
      from: GENIO_NOTIFICACIONES_FROM,
      to: toEmail,
      subject,
      text,
      html,
    });
    console.log(`[pedido] enviado a ${toEmail} id=${info.messageId}`);
    return res.json({
      ok: true,
      message: "Pedido enviado",
      messageId: info.messageId,
      to: toEmail,
      metodo_pago: pedido.metodo_pago,
      rtn: pedido.rtn,
      caller_id: pedido.caller_id || "No disponible",
    });
  } catch (err) {
    console.error("[pedido] SMTP", err?.message || err);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
  }
});

app.post("/webhooks/cancelar-pedido", async (req, res) => {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const pedido = extractPedido(req);
  console.log("[cancel-pedido] inbound meta", {
    bodyKeys: pedido._bodyKeys,
    xCallerNumberPresent: pedido._xCallerNumberPresent,
    callerIdSource: pedido._callerIdSource || "(none)",
  });
  console.log("[cancel-pedido] inbound", {
    nombre_cliente: pedido.nombre_cliente,
    pedido_completo: pedido.pedido_completo,
    total_pedido: pedido.total_pedido,
    metodo_pago: pedido.metodo_pago,
    rtn: pedido.rtn,
    caller_id: pedido.caller_id,
    motivo_cancelacion: pedido.motivo_cancelacion,
  });

  const validated = validatePedido(pedido);
  if (!validated.ok) return res.status(400).json({ ok: false, error: validated.error });

  const toEmail = PEDIDO_TO_EMAIL || LEAD_TO_EMAIL;
  if (!toEmail) {
    return res.status(500).json({ ok: false, error: "PEDIDO_TO_EMAIL / LEAD_TO_EMAIL no configurado" });
  }
  if (!SMTP_USER || !SMTP_APP_PASSWORD) {
    return res.status(500).json({ ok: false, error: "SMTP no configurado" });
  }

  try {
    const transport = createTransport();
    const { subject, text, html } = buildCancelPedidoEmail(pedido);
    const fromName = LEAD_FROM_NAME || "Pedido Wangs";
    const info = await transport.sendMail({
      from: `"${fromName}" <${SMTP_USER}>`,
      to: toEmail,
      subject,
      text,
      html,
    });
    console.log(`[cancel-pedido] enviado a ${toEmail} id=${info.messageId}`);
    return res.json({
      ok: true,
      message: "Cancelación enviada",
      messageId: info.messageId,
      to: toEmail,
      caller_id: pedido.caller_id || "No disponible",
    });
  } catch (err) {
    console.error("[cancel-pedido] SMTP", err?.message || err);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
  }
});

/* ---------- Wangs: reservas (ruta nueva; no toca rutas existentes) ---------- */
function extractReservaWangs(req) {
  const merged = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  const nombre_cliente = pick(merged, ["nombre_cliente", "nombre", "name"]);
  const personasRaw = merged.reserva_personas != null ? String(merged.reserva_personas).trim() : "";
  const reserva_fecha = pick(merged, ["reserva_fecha", "fecha", "dia"]);
  const reserva_hora = pick(merged, ["reserva_hora", "hora"]);
  let notas = pick(merged, ["notas", "notes"]);
  if (!notas || /sin\s+notas/i.test(notas) || looksFake(notas)) notas = "";
  const phone = resolveCallerPhone(req);
  return { nombre_cliente, reserva_personas: personasRaw, reserva_fecha, reserva_hora, notas, caller_id: phone.caller_id, _callerIdSource: phone.source };
}

function validateReservaWangs(r) {
  if (!r.nombre_cliente || looksFake(r.nombre_cliente)) return "nombre_cliente real es requerido";
  const phone = String(r.caller_id || "").trim();
  if (!phone || /^no$/i.test(phone) || looksFake(phone) || phone.replace(/\D/g, "").length < 7) {
    return "numero_cliente real es requerido: digitos que el cliente diga (no inventar, no omitir)";
  }
  if (!r.reserva_personas || looksFake(r.reserva_personas)) return "reserva_personas es requerido (número de personas)";
  if (!r.reserva_fecha || looksFake(r.reserva_fecha)) return "reserva_fecha es requerida (día)";
  if (!r.reserva_hora || looksFake(r.reserva_hora)) return "reserva_hora es requerida";
  return "";
}

function buildReservaWangsEmail(r) {
  const ts = guatemalaTimestamp();
  const subject = `Nueva reserva: ${r.nombre_cliente}`;
  const tel = EMAIL_UI.fmtTel(r.caller_id);
  const lines = [
    "Nueva reserva — Wangs",
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Nombre: ${r.nombre_cliente}`,
    `Teléfono: ${tel}`,
    `Personas: ${r.reserva_personas}`,
    `Día: ${r.reserva_fecha}`,
    `Hora: ${r.reserva_hora}`,
  ];
  if (r.notas) lines.push(`Notas: ${r.notas}`);
  const cards = [
    EMAIL_UI.card("Reserva", EMAIL_UI.kvTable([
      ["Nombre", r.nombre_cliente],
      ["Teléfono", tel],
      ["Personas", String(r.reserva_personas)],
      ["Día", r.reserva_fecha],
      ["Hora", r.reserva_hora],
    ])),
  ];
  if (r.notas) cards.push(EMAIL_UI.notasCard(r.notas));
  const html = EMAIL_UI.shell(ts, "", cards); // franja verde: solo fecha/hora
  return { subject, text: lines.join("\n"), html };
}

app.post("/webhooks/enviar-reserva", async (req, res) => {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const r = extractReservaWangs(req);
  console.log("[reserva-wangs] inbound", r);
  const err = validateReservaWangs(r);
  if (err) return res.status(400).json({ ok: false, error: err });

  const toEmail = PEDIDO_TO_EMAIL || LEAD_TO_EMAIL;
  if (!toEmail) {
    return res.status(500).json({ ok: false, error: "PEDIDO_TO_EMAIL / LEAD_TO_EMAIL no configurado" });
  }
  if (!SMTP_USER || !SMTP_APP_PASSWORD) {
    return res.status(500).json({ ok: false, error: "SMTP no configurado" });
  }

  try {
    const transport = createTransport();
    const { subject, text, html } = buildReservaWangsEmail(r);
    const info = await transport.sendMail({
      from: GENIO_NOTIFICACIONES_FROM,
      to: toEmail,
      subject,
      text,
      html,
    });
    console.log(`[reserva-wangs] enviado a ${toEmail} id=${info.messageId}`);
    return res.json({ ok: true, message: "Reserva enviada", messageId: info.messageId, to: toEmail });
  } catch (e) {
    console.error("[reserva-wangs] SMTP", e?.message || e);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: e?.message || String(e) });
  }
});

/**
 * Rutas de pedido/cancelación para un restaurante adicional.
 * Mismo payload, validación, secreto y manejo de número que Wangs.
 * IMPORTANTE: registrar ANTES del handler 404.
 */
function registerRestaurantPedidoRoutes({ slug, business, toEmail, fromName }) {
  const tag = `[${slug}-pedido]`;
  const cancelTag = `[${slug}-cancel-pedido]`;

  app.post(`/webhooks/${slug}/enviar-pedido`, async (req, res) => {
    const auth = checkSecret(req);
    if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

    const pedido = extractPedido(req);
    console.log(`${tag} inbound meta`, {
      bodyKeys: pedido._bodyKeys,
      xCallerNumberPresent: pedido._xCallerNumberPresent,
      callerIdSource: pedido._callerIdSource || "(none)",
      callerIdDestTestPresent: pedido._callerIdDestTestPresent,
      callerIdDestTest: pedido._callerIdDestTestForLog,
    });
    console.log(`${tag} inbound`, {
      nombre_cliente: pedido.nombre_cliente,
      pedido_completo: pedido.pedido_completo,
      notas: pedido.notas,
      total_pedido: pedido.total_pedido,
      metodo_pago: pedido.metodo_pago,
      rtn: pedido.rtn,
      caller_id: pedido.caller_id,
      _pagoRaw: pedido._pagoRaw,
      _rtnRaw: pedido._rtnRaw,
      _callerIdRaw: pedido._callerIdRaw,
      _callerIdSource: pedido._callerIdSource,
    });

    const validated = validatePedido(pedido);
    if (!validated.ok) return res.status(400).json({ ok: false, error: validated.error });

    if (!toEmail) {
      return res.status(500).json({ ok: false, error: `Destino de pedidos ${business} no configurado` });
    }
    if (!SMTP_USER || !SMTP_APP_PASSWORD) {
      return res.status(500).json({ ok: false, error: "SMTP no configurado" });
    }

    try {
      const transport = createTransport();
      const { subject, text, html } = buildPedidoEmailFor(business, pedido);
      const info = await transport.sendMail({
        from: `"${fromName}" <${SMTP_USER}>`,
        to: toEmail,
        subject,
        text,
        html,
      });
      console.log(`${tag} enviado a ${toEmail} id=${info.messageId}`);
      return res.json({
        ok: true,
        message: "Pedido enviado",
        messageId: info.messageId,
        to: toEmail,
        metodo_pago: pedido.metodo_pago,
        rtn: pedido.rtn,
        caller_id: pedido.caller_id || "No disponible",
      });
    } catch (err) {
      console.error(`${tag} SMTP`, err?.message || err);
      return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
    }
  });

  app.post(`/webhooks/${slug}/cancelar-pedido`, async (req, res) => {
    const auth = checkSecret(req);
    if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

    const pedido = extractPedido(req);
    console.log(`${cancelTag} inbound meta`, {
      bodyKeys: pedido._bodyKeys,
      xCallerNumberPresent: pedido._xCallerNumberPresent,
      callerIdSource: pedido._callerIdSource || "(none)",
    });
    console.log(`${cancelTag} inbound`, {
      nombre_cliente: pedido.nombre_cliente,
      pedido_completo: pedido.pedido_completo,
      total_pedido: pedido.total_pedido,
      metodo_pago: pedido.metodo_pago,
      rtn: pedido.rtn,
      caller_id: pedido.caller_id,
      motivo_cancelacion: pedido.motivo_cancelacion,
    });

    const validated = validatePedido(pedido);
    if (!validated.ok) return res.status(400).json({ ok: false, error: validated.error });

    if (!toEmail) {
      return res.status(500).json({ ok: false, error: `Destino de pedidos ${business} no configurado` });
    }
    if (!SMTP_USER || !SMTP_APP_PASSWORD) {
      return res.status(500).json({ ok: false, error: "SMTP no configurado" });
    }

    try {
      const transport = createTransport();
      const { subject, text, html } = buildCancelPedidoEmailFor(business, pedido);
      const info = await transport.sendMail({
        from: `"${fromName}" <${SMTP_USER}>`,
        to: toEmail,
        subject,
        text,
        html,
      });
      console.log(`${cancelTag} enviado a ${toEmail} id=${info.messageId}`);
      return res.json({
        ok: true,
        message: "Cancelación enviada",
        messageId: info.messageId,
        to: toEmail,
        caller_id: pedido.caller_id || "No disponible",
      });
    } catch (err) {
      console.error(`${cancelTag} SMTP`, err?.message || err);
      return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
    }
  });
}

/* ---------- Rosso Napoletano (2 sucursales: Foresta / Proceres) ----------
 * Ruta independiente: pedidos y/o reservas. No modifica rutas existentes.
 */
const ROSSO_FORESTA_TO_EMAIL = process.env.ROSSO_FORESTA_TO_EMAIL || "sarmientod6@gmail.com";
const ROSSO_PROCERES_TO_EMAIL = process.env.ROSSO_PROCERES_TO_EMAIL || "sarmientod6@gmail.com";
const ROSSO_FROM = `"Rosso Napoletano Pedidos" <genionotificaciones@gmail.com>`;
const TUCHI_TO_EMAIL = process.env.TUCHI_TO_EMAIL || "sarmientod6@gmail.com";
const TUCHI_FROM = `"Tuchi Pedidos" <genionotificaciones@gmail.com>`;
const MANZANO_TO_EMAIL = process.env.MANZANO_TO_EMAIL || "sarmientod6@gmail.com";
const MANZANO_FROM = `"Genio Notificaciones" <genionotificaciones@gmail.com>`;
const IZAKAYA_TO_EMAIL = process.env.IZAKAYA_TO_EMAIL || "sarmientod6@gmail.com";
const IZAKAYA_FROM = `"Genio Notificaciones" <genionotificaciones@gmail.com>`;
const ARNIES_TO_EMAIL = process.env.ARNIES_TO_EMAIL || "sarmientod6@gmail.com";
const ARNIES_FROM = `"Genio Notificación" <genionotificaciones@gmail.com>`;
// Arnie's Express (food court, solo para recoger). Correo TEMPORAL = mismo destinatario que Arnie's; cambiar con la env ARNIES_EXPRESS_TO_EMAIL o aquí.
const ARNIES_EXPRESS_TO_EMAIL = process.env.ARNIES_EXPRESS_TO_EMAIL || process.env.ARNIES_TO_EMAIL || "sarmientod6@gmail.com";
const ARNIES_EXPRESS_FROM = `"Genio Notificaciones" <genionotificaciones@gmail.com>`;
const DISH_TO_EMAIL = process.env.DISH_TO_EMAIL || "sarmientod6@gmail.com";
const DISH_FROM = `"Genio Notificación" <genionotificaciones@gmail.com>`;
const PULHAPANZAC_TO_EMAIL = process.env.PULHAPANZAC_TO_EMAIL || "sarmientod6@gmail.com";
const PULHAPANZAC_RESERVA_TO_EMAIL = "sarmientod6@gmail.com, pulhahn@gmail.com, catarataspulhapanzak@gmail.com";
const PULHAPANZAC_FROM = `"Genio Notificaciones" <genionotificaciones@gmail.com>`;
const PULHAPANZAC_NOTA_FROM = `"Genio Notificaciones" <genionotificaciones@gmail.com>`;
const FINCAZUNA_TO_EMAIL = process.env.FINCAZUNA_TO_EMAIL || "sarmientod6@gmail.com";
const FINCAZUNA_FROM = `"Genio Notificaciones" <genionotificaciones@gmail.com>`;
const CHANCHITO_TO_EMAIL = process.env.CHANCHITO_TO_EMAIL || "sarmientod6@gmail.com"; // TEMPORAL - solo pruebas: reemplazar por el correo real de El Chanchito antes de salir en vivo
const CHANCHITO_FROM = `"El Chanchito Pedidos" <genionotificaciones@gmail.com>`;
const rossoBrand = (p) => (p.sucursal === "Manzano" ? "El Manzano" : p.sucursal === "El Chanchito" ? "El Chanchito" : p.sucursal === "Izakaya" ? "Izakaya Sushi Bar" : p.sucursal === "Dish" ? "Dish" : p.sucursal === "ArniesExpress" ? "Arnie's Express" : p.sucursal === "Arnies" ? "Arnie's" : p.sucursal === "Pulhapanzac" ? "PULHAPANZAK" : ["Tuchi"].includes(p.sucursal) ? p.sucursal : "Rosso Napoletano");

function rossoNorm(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}
function rossoSucursal(raw) {
  const s = rossoNorm(raw);
  if (s.includes("foresta")) return "Foresta";
  if (s.includes("procer")) return "Proceres";
  if (s.includes("tuchi")) return "Tuchi";
  if (s.includes("manzano")) return "Manzano";
  if (s.includes("chanchito")) return "El Chanchito";
  if (s.includes("izakaya")) return "Izakaya";
  // Arnie's Express va ANTES que Arnie's (si no, "arniesexpress" caería en la rama de Arnie's)
  if (s.includes("arnie") && s.includes("express")) return "ArniesExpress";
  if (s.includes("arnie")) return "Arnies";
  if (s.includes("dish")) return "Dish";
  if (s.includes("pulhapanz") || s.includes("pulapanz")) return "Pulhapanzac";
  if (s.includes("fincazuna") || s.includes("finca zuna") || s.includes("finca_zuna")) return "FincaZuna";
  return "";
}
function rossoBool(raw) {
  if (typeof raw === "boolean") return raw;
  const s = rossoNorm(raw);
  if (["true", "si", "s", "yes", "1", "sí"].includes(s)) return true;
  if (["false", "no", "n", "0"].includes(s)) return false;
  return null;
}
function rossoTipo(raw) {
  const s = rossoNorm(raw);
  if (!s) return "pedido";
  if (s.includes("ambos") || (s.includes("pedido") && s.includes("reserva"))) return "ambos";
  if (s.includes("reserva")) return "reserva";
  if (s.includes("pedido")) return "pedido";
  return "";
}
function rossoTipoPedido(raw) {
  const s = rossoNorm(raw);
  if (s.includes("recog") || s.includes("llevar")) return "Para recoger";
  if (s.includes("comer") || s.includes("restaurante") || s.includes("mesa") || s.includes("aqui")) return "Comer en el restaurante";
  return "";
}
function rossoTelefono(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("504")) d = d.slice(3);
  return /^\d{8}$/.test(d) ? d : "";
}
function rossoTotal(raw) {
  const s = String(raw ?? "").replace(/lempiras?|lps?\.?|\bL\b|,/gi, "").trim();
  const n = Number(s);
  return s && Number.isFinite(n) && n >= 0 ? n : null;
}
function rossoMoney(n) {
  return `${Number.isInteger(n) ? n : n.toFixed(2)} lempiras`;
}

// Vacío, "no", "ninguno", "ninguna" → "Ninguno"
function normComentarioCliente(v) {
  const t = v == null ? "" : String(v).trim();
  return !t || /^(no|ninguno|ninguna)\.?$/i.test(t) ? "Ninguno" : t;
}

function extractRosso(req) {
  const m = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  const raw = (k) => (m[k] == null ? "" : typeof m[k] === "boolean" ? m[k] : String(m[k]).trim());
  return {
    tipo: rossoTipo(raw("tipo")),
    _tipoRaw: raw("tipo"),
    sucursal: rossoSucursal(raw("sucursal")),
    nombre: String(raw("nombre")),
    telefono: rossoTelefono(raw("telefono")),
    tipo_pedido: rossoTipoPedido(raw("tipo_pedido")),
    _tipoPedidoRaw: raw("tipo_pedido"),
    hora_recogida: String(raw("hora_recogida")),
    // Solo Arnie's (otros flujos los ignoran): campos propios del correo de pedido
    tipo_servicio: String(raw("tipo_servicio")),
    forma_pago: String(raw("forma_pago")),
    hora_estimada: String(raw("hora_estimada")),
    pedido: String(raw("pedido") || raw("pedido_completo") || raw("detalle_pedido") || raw("detalle")),
    total: rossoTotal(raw("total")),
    necesita_rtn: rossoBool(raw("necesita_rtn")),
    telefono_confirmado: rossoBool(raw("telefono_confirmado")),
    rtn_numero: String(raw("rtn_numero")),
    rtn_nombre: String(raw("rtn_nombre")),
    // Solo El Manzano (opcional): comentario del cliente (aliases comentario / comentarios)
    // Solo El Manzano (opcional): evento privado (aliases tipo_de_evento / evento)
    tipo_evento: String(raw("tipo_evento") || raw("tipo_de_evento") || raw("evento")),
    comentario_cliente: normComentarioCliente(raw("comentario_cliente") || raw("comentario") || raw("comentarios")),
    ...(() => {
      let notas = String(raw("notas_cliente") || raw("notas"));
      let pago = String(raw("metodo_pago"));
      const re = /(m[eé]todo de )?pago\s*:\s*(efectivo|tarjeta)\s*[.;,]?/i;
      const mm = notas.match(re);
      if (mm) { if (!pago) pago = mm[2]; notas = notas.replace(re, "").replace(/^[\s.;,|-]+|[\s.;,|-]+$/g, "").trim(); }
      if (/^\s*no\s*aplica\s*$/i.test(pago)) pago = "";
      pago = pago ? pago.charAt(0).toUpperCase() + pago.slice(1).toLowerCase() : "";
      return { notas, metodo_pago: pago };
    })(),
    reserva_nombre: String(raw("reserva_nombre")) || String(raw("nombre")),
    reserva_personas: (() => {
      const n = parseInt(String(raw("reserva_personas") || raw("cantidad_personas")).replace(/\D/g, ""), 10);
      return n > 0 ? n : null;
    })(),
    reserva_fecha: String(raw("reserva_fecha")),
    reserva_hora: String(raw("reserva_hora")),
    // Pulapanzác cabaña / visita: campos de Daniel (+ aliases)
    tipo_reserva: String(raw("tipo_reserva")),
    dias_reserva: String(raw("dias_reserva") || raw("dias_estadia")),
    dias_estadia: String(raw("dias_estadia") || raw("dias_reserva")),
    cantidad_personas: (() => {
      const n = parseInt(String(raw("cantidad_personas") || raw("reserva_personas")).replace(/\D/g, ""), 10);
      return n > 0 ? n : null;
    })(),
    cabana_elegida: String(raw("cabana_elegida")),
    // Pulhapanzac reserva: notas verbatim (alias pedido_especial)
    notas_reserva: (() => {
      const v = m.notas != null && String(m.notas).trim() !== "" ? m.notas : m.pedido_especial;
      return v == null ? "" : String(v);
    })(),
    // Pulhapanzac reserva: total verbatim (opcional)
    total_reserva: m.total == null ? "" : String(m.total),
    notas_cliente: String(raw("notas_cliente") || raw("notas")),
    fecha_llegada: String(raw("fecha_llegada") || raw("fecha_entrada")),
    fecha_entrada: String(raw("fecha_entrada") || raw("fecha_llegada")),
    fecha_salida: String(raw("fecha_salida")),
    correo_electronico: String(raw("correo_electronico") || raw("correo") || raw("email")),
    cantidad_dias: (() => {
      const n = parseInt(String(raw("cantidad_dias") || raw("dias_estadia") || raw("dias_reserva")).replace(/\D/g, ""), 10);
      return n > 0 ? n : null;
    })(),
    menor_de_5_anos: (() => {
      const rawV = raw("menor_de_5_anos") || raw("menores_de_5") || raw("menor_de_5") || raw("ninos_menores_de_5");
      if (rawV === undefined || rawV === null || String(rawV).trim() === "") return null;
      const s = String(rawV).trim().toLowerCase();
      if (["si", "sí", "yes", "true", "1", "s"].includes(s)) return "sí";
      if (["no", "false", "0", "n"].includes(s)) return "no";
      if (rawV === true) return "sí";
      if (rawV === false) return "no";
      // legacy numeric count: any positive → Sí
      const n = parseInt(String(rawV).replace(/\D/g, ""), 10);
      if (n > 0) return "sí";
      if (n === 0) return "no";
      return null;
    })(),
  };
}

// El Manzano y El Chanchito: misma plantilla de pedido/reserva (delivery, eventos, tipo de pedido)
const isManzanoLike = (p) => p.sucursal === "Manzano" || p.sucursal === "El Chanchito";
// Reserva con tipo_evento → email de evento privado (El Manzano y El Chanchito)
const isManzanoEvento = (p) => isManzanoLike(p) && p.tipo === "reserva" && String(p.tipo_evento || "").trim() !== "";

function validateManzanoEvento(p) {
  if (!String(p.reserva_nombre || "").trim() && String(p.nombre || "").trim()) p.reserva_nombre = p.nombre;
  if (!String(p.nombre || "").trim() && String(p.reserva_nombre || "").trim()) p.nombre = p.reserva_nombre;
  if (!p.nombre || looksFake(p.nombre)) return "Evento: nombre es requerido (nombre de quien reserva el evento)";
  if (!p.telefono) return "Evento: telefono es requerido: 8 dígitos sin 504";
  if (p.telefono_confirmado !== true) return "BLOQUEADO: telefono_confirmado debe ser true. Repita el teléfono al cliente en pares, espere que diga sí y vuelva a enviar con telefono_confirmado=true";
  if (!String(p.tipo_evento || "").trim()) return "Evento: tipo_evento es requerido (ej. cumpleaños, boda, reunión empresarial)";
  if (!String(p.reserva_fecha || "").trim()) return "Evento: reserva_fecha es requerida (fecha del evento)";
  if (!String(p.reserva_hora || "").trim()) return "Evento: reserva_hora es requerida (hora del evento)";
  if (!p.reserva_personas && p.cantidad_personas) p.reserva_personas = p.cantidad_personas;
  if (!p.reserva_personas) return "Evento: reserva_personas / cantidad_personas es requerido (número de personas, sin límite máximo)";
  return "";
}

function applyArniesReservaFields(p) {
  if (!String(p.reserva_nombre || "").trim() && String(p.nombre || "").trim()) p.reserva_nombre = p.nombre;
  if (!String(p.nombre || "").trim() && String(p.reserva_nombre || "").trim()) p.nombre = p.reserva_nombre;
  if (!p.reserva_personas && p.cantidad_personas) p.reserva_personas = p.cantidad_personas;
  if (!String(p.tipo_evento || "").trim()) {
    const notas = String(p.notas || p.notas_cliente || "");
    const m = notas.match(/^\s*Tipo de evento:\s*([^\n\r]*)/i);
    if (m && m[1].trim()) {
      p.tipo_evento = m[1].trim();
      p.notas = notas.replace(/^\s*Tipo de evento:\s*[^\n\r]*\r?\n?/, "").trim();
    }
  }
  return p;
}

function validateArniesReserva(p) {
  applyArniesReservaFields(p);
  if (!p.nombre || looksFake(p.nombre)) return "Reserva: nombre es requerido (nombre completo de quien reserva)";
  if (!p.telefono) return "Reserva: telefono es requerido: 8 dígitos sin 504";
  if (p.telefono_confirmado !== true) return "BLOQUEADO: telefono_confirmado debe ser true. Repita el teléfono al cliente en pares, espere que diga sí y vuelva a enviar con telefono_confirmado=true";
  if (!String(p.reserva_fecha || "").trim()) return "Reserva: reserva_fecha es requerida";
  if (!String(p.reserva_hora || "").trim()) return "Reserva: reserva_hora es requerida";
  if (!p.reserva_personas) return "Reserva: reserva_personas / cantidad_personas es requerido (número de personas)";
  if (!String(p.tipo_evento || "").trim()) return "Reserva: tipo_evento es requerido (ej. cumpleaños, aniversario, reunión)";
  return "";
}

function validateRosso(p) {
  if (p.sucursal === "ArniesExpress") {
    // Arnie's Express: solo pedidos para recoger (sin reservas, delivery ni comer en el local)
    if (p.tipo !== "pedido") return "Arnie's Express solo toma pedidos para recoger (no reservas)";
    p.tipo_pedido = "Para recoger";
  }
  if (p.sucursal === "Dish") applyDishPedidoFields(p);
  if (isManzanoEvento(p)) return validateManzanoEvento(p);
  if (p.sucursal === "Arnies" && p.tipo === "reserva") return validateArniesReserva(p);
  if (p.sucursal === "Dish" && p.tipo === "reserva") return validateArniesReserva(p);
  if (!p.tipo) return "tipo inválido: usa 'pedido', 'reserva' o 'ambos'";
  if (!p.sucursal) return "sucursal es requerida: 'Foresta' o 'Proceres'";
  if (!p.nombre || looksFake(p.nombre)) return "nombre es requerido";
  if (!p.telefono) return "telefono es requerido: 8 dígitos sin 504";
  if (p.telefono_confirmado !== true) return "BLOQUEADO: telefono_confirmado debe ser true. Repita el teléfono al cliente en pares, espere que diga sí y vuelva a enviar con telefono_confirmado=true";
  if (p.tipo !== "reserva") {
    if (!p.tipo_pedido) return "tipo_pedido es requerido: 'recoger' o 'comer en el restaurante'";
    if (!p.pedido || looksFakePedido(p.pedido)) return "pedido es requerido";
    if (p.total == null) return "total es requerido (número en lempiras)";
  }
  if (p.tipo !== "pedido") {
    if (!p.reserva_nombre || looksFake(p.reserva_nombre)) return "reserva_nombre es requerido";
    // cantidad_personas / reserva_personas
    if (!p.reserva_personas && p.cantidad_personas) p.reserva_personas = p.cantidad_personas;
    if (!p.reserva_personas) return "reserva_personas / cantidad_personas es requerido (número)";
    if (p.sucursal === "Pulhapanzac") {
      // Reserva de cabaña: nombre, teléfono, correo, fechas, cabaña, tipo, personas
      if (!(p.fecha_entrada || p.fecha_llegada)) return "fecha_entrada es requerida";
      if (!p.fecha_salida) return "fecha_salida es requerida";
      if (!p.correo_electronico || !String(p.correo_electronico).includes("@")) {
        return "correo_electronico es requerido";
      }
      if (!p.cantidad_dias) return "cantidad_dias es requerida";
      if (p.menor_de_5_anos !== "sí" && p.menor_de_5_anos !== "no") {
        return "niños menores es requerido: sí o no";
      }
      if (!String(p.cabana_elegida || "").trim()) return "cabana_elegida es requerida";
      // Fechas clásicas + tipo: llenar si vienen vacíos; nunca dejar vacíos en el payload hacia el email
      const entrada = p.fecha_entrada || p.fecha_llegada;
      const salida = p.fecha_salida;
      if (!String(p.reserva_fecha || "").trim()) p.reserva_fecha = `${entrada} → ${salida}`;
      if (!String(p.reserva_hora || "").trim()) p.reserva_hora = "entrada";
      if (!String(p.tipo_reserva || "").trim()) p.tipo_reserva = "cabaña";
      // total hablado → total_reserva del email
      if ((!p.total_reserva || p.total_reserva === "Por confirmar con el equipo de reservas") && p.total != null && p.total !== "") {
        p.total_reserva = String(p.total);
      }
      if (!p.reserva_nombre) p.reserva_nombre = p.nombre;
      if (!p.notas && p.notas_cliente) p.notas = p.notas_cliente;
    } else {
      if (!p.reserva_fecha) return "reserva_fecha es requerida";
      if (!p.reserva_hora) return "reserva_hora es requerida";
    }
  }
  return "";
}

function buildManzanoEventoEmail(p) {
  const ts = guatemalaTimestamp();
  const nombre = String(p.reserva_nombre || p.nombre || "").trim() || "cliente";
  const personas = String(p.reserva_personas || p.cantidad_personas || "");
  const rows = [
    ["Nombre", nombre],
    ["Teléfono", EMAIL_UI.fmtTel(p.telefono)],
    ["Tipo de evento", String(p.tipo_evento).trim()],
    ["Fecha", p.reserva_fecha],
    ["Hora", p.reserva_hora],
    ["Cantidad de personas", personas],
  ];
  const subject = `Nuevo evento: ${nombre}`;
  const text = [`Nueva reserva de evento — ${rossoBrand(p)}`, "", `Fecha (America/Guatemala): ${ts}`, "", "RESERVA DE EVENTO", ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n");
  const html = EMAIL_UI.shell(ts, "", [EMAIL_UI.card("Nueva reserva de evento", EMAIL_UI.kvTable(rows))]); // franja verde: solo fecha/hora (diseño Manzano)
  return { subject, text, html };
}


/* ---------- Arnie's: correo de pedido con campos propios (no usar en otros restaurantes) ---------- */
function arniesNormTipoServicio(raw) {
  const s = rossoNorm(raw);
  if (!s) return "";
  if (s.includes("comer") || s.includes("restaurante") || s.includes("mesa") || s.includes("aqui")) return "Comer en el restaurante";
  if (s.includes("llevar") || s.includes("recog") || s.includes("takeout") || s.includes("take away")) return "Para llevar";
  return "";
}

function arniesNormFormaPago(raw) {
  const s = rossoNorm(raw);
  if (!s) return "";
  if (/\blink\b/.test(s) || s.includes("enlace") || s.includes("link de pago") || s.includes("linkdepago")) return "Link de pago";
  if (s.includes("tarjeta")) return "Tarjeta";
  if (s.includes("efectivo")) return "Efectivo";
  return "";
}

function isArniesModificacion(comentario) {
  return /^\s*MODIFICACI[OÓ]N DE PEDIDO\s*:/i.test(String(comentario || ""));
}

/** Como parseIzakayaPedido, pero conserva viñetas y acepta «Para llevar:». Solo Arnie's. */
function parseArniesPedido(raw) {
  let s = String(raw || "").trim();
  let tipo = "";
  const ci = s.indexOf(":");
  if (ci > 0 && ci <= 60) {
    const head = s.slice(0, ci).normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    if (/^(?:para\s+)?(?:recoger|llevar)$/i.test(head)) { tipo = "Para llevar"; s = s.slice(ci + 1).replace(/^\s+/, ""); }
    else if (/^(?:para\s+)?comer\s+(?:en\s+)?(?:el\s+)?restaurante$/i.test(head)) { tipo = "Comer en el restaurante"; s = s.slice(ci + 1).replace(/^\s+/, ""); }
  }
  let rtn = "", rtnNombre = "";
  const rm = s.match(/[.;,|]?\s*RTN\s*:?\s*([\d\s-]{6,})(?:\s*,?\s*a\s+nombre\s+de\s+([^.;|\n]+?))?\s*(?=$|[.;|]\s|\.$|\n)/i);
  if (rm) { rtn = rm[1].replace(/\D/g, ""); rtnNombre = (rm[2] || "").trim(); s = s.replace(rm[0], "\n"); }
  const items = s
    .split(/\s*\|\s*|\s*;\s*|\r?\n|(?<=lempiras?)\s*[.,]?\s+(?=\d)/i)
    .map((x) => {
      const t = x.trim().replace(/[.,]$/, "");
      if (!t) return "";
      const m = t.match(/^[-–•*·]\s*(.*)$/);
      const body = m ? m[1].trim() : t;
      const cm = body.match(/^comentario\s+de\s+cocina\s*:\s*(.*)$/i);
      if (cm) return cm[1].trim() ? `• Comentario de cocina: ${cm[1].trim()}` : "";
      if (m) return body ? `• ${body}` : "";
      return t;
    })
    .filter(Boolean);
  return { tipo, pago: "", rtn, rtnNombre, items: items.length ? items : [String(raw || "").trim()] };
}

function buildArniesReservaEmail(p) {
  p = { ...p };
  applyArniesReservaFields(p);
  const ts = guatemalaTimestamp();
  const nombre = String(p.reserva_nombre || p.nombre || "").trim() || "cliente";
  const tel = String(p.telefono || "");
  const telFmt = tel.length === 8 ? `${tel.slice(0, 4)}-${tel.slice(4)}` : tel;
  const personas = String(p.reserva_personas || p.cantidad_personas || "");
  const rows = [
    ["Nombre completo", nombre],
    ["Fecha", p.reserva_fecha],
    ["Hora", p.reserva_hora],
    ["Cantidad de personas", personas],
    ["Teléfono", telFmt || tel],
    ["Tipo de evento", String(p.tipo_evento || "").trim()],
  ];
  const subjectNombre = String(p.reserva_nombre || p.nombre || "").trim();
  const subject = subjectNombre ? `Nueva reserva - ${subjectNombre}` : "Nueva reserva";
  const lines = [
    "Nueva reserva — Arnie's",
    "",
    `Fecha (America/Guatemala): ${ts}`,
    "",
    "RESERVA",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    ...(p.notas ? ["", `Notas: ${p.notas}`] : []),
  ];
  const cards = [EMAIL_UI.card("Reserva", EMAIL_UI.kvTable(rows))];
  if (p.notas) cards.push(EMAIL_UI.notasCard(p.notas));
  const html = EMAIL_UI.shell(ts, "", cards);
  return { subject, text: lines.join("\n"), html };
}

function buildArniesPedidoEmail(p) {
  p = { ...p };
  const ts = guatemalaTimestamp();
  const parsed = parseArniesPedido(p.pedido);
  if (!p.rtn_numero && parsed.rtn) p.rtn_numero = parsed.rtn;
  if (!p.rtn_nombre && parsed.rtnNombre) p.rtn_nombre = parsed.rtnNombre;

  const who = String(p.nombre || "").trim() || "cliente";
  const isMod = isArniesModificacion(p.comentario_cliente);
  const subjectNombre = String(p.nombre || "").trim();
  const subject = isMod
    ? `MODIFICACIÓN DE PEDIDO: ${who}`
    : (subjectNombre ? `Nuevo pedido - ${subjectNombre}` : "Nuevo pedido");

  const tipoServicio = arniesNormTipoServicio(p.tipo_servicio) || parsed.tipo || arniesNormTipoServicio(p.tipo_pedido) || "No";
  const formaPago = arniesNormFormaPago(p.forma_pago) || arniesNormFormaPago(p.metodo_pago) || "No";
  const totalStr = rossoMoney(p.total);
  const tel = String(p.telefono || "");
  const telFmt = tel.length === 8 ? `${tel.slice(0, 4)}-${tel.slice(4)}` : tel;

  const rtnNumero = String(p.rtn_numero || "").trim();
  const rtnNombre = String(p.rtn_nombre || "").trim();
  const facturaRows = (rtnNumero || rtnNombre)
    ? [
        ...(rtnNombre ? [["Nombre del RTN", rtnNombre]] : []),
        ...(rtnNumero ? [["Número de RTN", rtnNumero]] : []),
      ]
    : [["RTN", "No solicitó RTN"]];

  const comentarioRaw = String(p.comentario_cliente == null ? "" : p.comentario_cliente).trim();
  // comentario_cliente: modificación o nota general. Los comentarios de cocina van por plato en `pedido`.
  let extraRows = [];
  if (isMod) {
    const detalle = comentarioRaw.replace(/^\s*MODIFICACI[OÓ]N DE PEDIDO\s*:\s*/i, "").trim();
    extraRows = [["MODIFICACIÓN DE PEDIDO", detalle || comentarioRaw]];
  } else {
    const nota = normComentarioCliente(comentarioRaw);
    if (nota && nota !== "Ninguno") extraRows = [["Nota general", nota]];
  }

  const pedidoMeta = [
    ["Tipo", tipoServicio],
    ["Forma de pago", formaPago],
  ];

  // La cantidad ya va en la línea del plato (p. ej. «2 Tacos…»). Precio unitario y subtotal no se muestran; el total del pedido sí.
  // «• Extra» / «• Extra: …» son un desglose repetido: el extra ya va como línea propia del plato (p. ej. «1 Media orden de lechón 4 oz (extra)»).
  const items = parsed.items.filter((it) => {
    const s = String(it).trim();
    if (/^\s*[-–—*·•]?\s*(cantidad|precio unitario|subtotal)\s*:/i.test(s)) return false;
    if (/^\s*[-–—*·•]?\s*extra\s*(:.*)?$/i.test(s)) return false;
    return true;
  });
  const lines = [
    isMod ? "MODIFICACIÓN DE PEDIDO" : "Nuevo pedido",
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Cliente: ${p.nombre}`,
    `Teléfono: ${telFmt || p.telefono}`,
    "",
    isMod ? "MODIFICACIÓN DE PEDIDO" : "PEDIDO",
    `Tipo: ${tipoServicio}`,
    `Forma de pago: ${formaPago}`,
    "Detalle:",
    items.join("\n"),
    ...extraRows.map(([k, v]) => `${k}: ${v}`),
    `Total: ${totalStr}`,
    "",
    ...facturaRows.map(([k, v]) => `${k}: ${v}`),
    ...(p.notas ? ["", `Notas: ${p.notas}`] : []),
  ];

  const { kvTable, card } = EMAIL_UI;
  const cards = [
    card("Cliente", kvTable([
      ["Nombre", p.nombre],
      ["Teléfono", telFmt],
    ])),
    card(isMod ? "MODIFICACIÓN DE PEDIDO" : "Pedido", kvTable(pedidoMeta) + EMAIL_UI.itemsTable(items, totalStr, extraRows)),
    card("Factura", kvTable(facturaRows)),
  ];
  if (p.notas) cards.push(EMAIL_UI.notasCard(p.notas));
  const html = EMAIL_UI.shell(ts, isMod ? "MODIFICACIÓN DE PEDIDO" : "", cards);
  return { subject, text: lines.join("\n"), html };
}


function applyDishPedidoFields(p) {
  if (!String(p.tipo_pedido || "").trim() && String(p.tipo_servicio || "").trim()) {
    const t = arniesNormTipoServicio(p.tipo_servicio);
    if (t === "Para llevar") p.tipo_pedido = "Para recoger";
    else if (t) p.tipo_pedido = t;
    else p.tipo_pedido = String(p.tipo_servicio).trim();
  }
  return p;
}

function buildDishReservaEmail(p) {
  p = { ...p };
  applyArniesReservaFields(p);
  const ts = guatemalaTimestamp();
  const nombre = String(p.reserva_nombre || p.nombre || "").trim() || "cliente";
  const tel = String(p.telefono || "");
  const telFmt = tel.length === 8 ? `${tel.slice(0, 4)}-${tel.slice(4)}` : tel;
  const personas = String(p.reserva_personas || p.cantidad_personas || "");
  const rows = [
    ["Nombre completo", nombre],
    ["Fecha", p.reserva_fecha],
    ["Hora", p.reserva_hora],
    ["Cantidad de personas", personas],
    ["Teléfono", telFmt || tel],
    ["Tipo de evento", String(p.tipo_evento || "").trim()],
  ];
  const subjectNombre = String(p.reserva_nombre || p.nombre || "").trim();
  const subject = subjectNombre ? `Nueva reserva - ${subjectNombre}` : "Nueva reserva";
  const lines = [
    "Nueva reserva — Dish",
    "",
    `Fecha (America/Guatemala): ${ts}`,
    "",
    "RESERVA",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    ...(p.notas ? ["", `Notas: ${p.notas}`] : []),
  ];
  const cards = [EMAIL_UI.card("Reserva", EMAIL_UI.kvTable(rows))];
  if (p.notas) cards.push(EMAIL_UI.notasCard(p.notas));
  const html = EMAIL_UI.shell(ts, "", cards);
  return { subject, text: lines.join("\n"), html };
}

function buildDishPedidoEmail(p) {
  p = { ...p };
  const ts = guatemalaTimestamp();
  const parsed = parseArniesPedido(p.pedido);
  if (!p.rtn_numero && parsed.rtn) p.rtn_numero = parsed.rtn;
  if (!p.rtn_nombre && parsed.rtnNombre) p.rtn_nombre = parsed.rtnNombre;

  const who = String(p.nombre || "").trim() || "cliente";
  const isMod = isArniesModificacion(p.comentario_cliente);
  const subjectNombre = String(p.nombre || "").trim();
  const subject = isMod
    ? `MODIFICACIÓN DE PEDIDO: ${who}`
    : (subjectNombre ? `Nuevo pedido - ${subjectNombre}` : "Nuevo pedido");

  const tipoServicio = arniesNormTipoServicio(p.tipo_servicio) || parsed.tipo || arniesNormTipoServicio(p.tipo_pedido) || "No";
  const formaPago = arniesNormFormaPago(p.forma_pago) || arniesNormFormaPago(p.metodo_pago) || "No";
  const horaPedido = String(p.hora_estimada || p.hora_recogida || "").trim() || "No indicada";
  const totalStr = rossoMoney(p.total);
  const tel = String(p.telefono || "");
  const telFmt = tel.length === 8 ? `${tel.slice(0, 4)}-${tel.slice(4)}` : tel;

  const rtnNumero = String(p.rtn_numero || "").trim();
  const rtnNombre = String(p.rtn_nombre || "").trim();
  const facturaRows = (rtnNumero || rtnNombre)
    ? [
        ...(rtnNombre ? [["Nombre del RTN", rtnNombre]] : []),
        ...(rtnNumero ? [["Número de RTN", rtnNumero]] : []),
      ]
    : [["RTN", "No solicitó RTN"]];

  const comentarioRaw = String(p.comentario_cliente == null ? "" : p.comentario_cliente).trim();
  let extraRows = [];
  if (isMod) {
    const detalle = comentarioRaw.replace(/^\s*MODIFICACI[OÓ]N DE PEDIDO\s*:\s*/i, "").trim();
    extraRows = [["MODIFICACIÓN DE PEDIDO", detalle || comentarioRaw]];
  } else {
    const nota = normComentarioCliente(comentarioRaw);
    if (nota && nota !== "Ninguno") extraRows = [["Nota general", nota]];
  }

  const pedidoMeta = [
    ["Tipo", tipoServicio],
    ["Forma de pago", formaPago],
    ["Hora del pedido", horaPedido],
  ];

  const items = parsed.items.filter((it) => {
    const s = String(it).trim();
    if (/^\s*[-–—*·•]?\s*(cantidad|precio unitario|subtotal)\s*:/i.test(s)) return false;
    if (/^\s*[-–—*·•]?\s*extra\s*(:.*)?$/i.test(s)) return false;
    return true;
  });
  const lines = [
    isMod ? "MODIFICACIÓN DE PEDIDO" : "Nuevo pedido",
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Cliente: ${p.nombre}`,
    `Teléfono: ${telFmt || p.telefono}`,
    "",
    isMod ? "MODIFICACIÓN DE PEDIDO" : "PEDIDO",
    `Tipo: ${tipoServicio}`,
    `Forma de pago: ${formaPago}`,
    `Hora del pedido: ${horaPedido}`,
    "Detalle:",
    items.join("\n"),
    ...extraRows.map(([k, v]) => `${k}: ${v}`),
    `Total: ${totalStr}`,
    "",
    ...facturaRows.map(([k, v]) => `${k}: ${v}`),
    ...(p.notas ? ["", `Notas: ${p.notas}`] : []),
  ];

  const { kvTable, card } = EMAIL_UI;
  const cards = [
    card("Cliente", kvTable([
      ["Nombre", p.nombre],
      ["Teléfono", telFmt],
    ])),
    card(isMod ? "MODIFICACIÓN DE PEDIDO" : "Pedido", kvTable(pedidoMeta) + EMAIL_UI.itemsTable(items, totalStr, extraRows)),
    card("Factura", kvTable(facturaRows)),
  ];
  if (p.notas) cards.push(EMAIL_UI.notasCard(p.notas));
  const html = EMAIL_UI.shell(ts, isMod ? "MODIFICACIÓN DE PEDIDO" : "", cards);
  return { subject, text: lines.join("\n"), html };
}

/** Arnie's Express: nombre del plato solo en su línea y cada modificador (término, salsa, extra, refresco…) como viñeta debajo.
 *  Acepta lo que mande el agente: «1 Lomito Arnie's, término tres cuartos», «1 refresco 7 Up agrandado», «- Comentario de cocina: …»,
 *  «• …» ya con viñeta, «1 Extra huevo» (se pega como viñeta al Mollete anterior). Solo lo usa buildArniesExpressPedidoEmail. */
function arniesExpressNormSalsa(name) {
  const n = String(name || "").replace(/\s+/g, " ").trim();
  if (/^b[uú]falo$/i.test(n)) return "salsa búfalo";
  if (/^barbacoa$/i.test(n)) return "salsa barbacoa";
  if (/^honey\s*-?\s*mustard$/i.test(n)) return "salsa honey mustard";
  return "";
}

/** Nombre de salsa conocido (búfalo, barbacoa, honey mustard), con o sin la palabra «salsa». */
const ARNIES_EXPRESS_SALSA_NAME = "(?:b[uú]falo|barbacoa|honey\\s*-?\\s*mustard)";
const ARNIES_EXPRESS_SALSA_ONLY = new RegExp(`^(?:salsa\\s*:?\\s*)?(${ARNIES_EXPRESS_SALSA_NAME})$`, "i");
// Tras coma, punto y coma o raya: «, búfalo», «- salsa honey mustard», «— en barbacoa»
const ARNIES_EXPRESS_SALSA_CONN = "(?:(?:bañad[oa]s?\\s+)?(?:en|con)\\s+(?:salsa\\s*:?\\s*)?|salsa\\s*:?\\s+)";
const ARNIES_EXPRESS_SALSA_AFTER_SEP = new RegExp(
  `^(.*?)(?:\\s*[,;]\\s*|\\s+[—–-]\\s+)(?:${ARNIES_EXPRESS_SALSA_CONN})?(${ARNIES_EXPRESS_SALSA_NAME})$`,
  "i"
);
// Sin coma: hay que exigir en/con/salsa para no partir «Boneless Buffalo» (Buffalo ≠ salsa búfalo)
const ARNIES_EXPRESS_SALSA_AFTER_WORD = new RegExp(
  `^(.*?)\\s+${ARNIES_EXPRESS_SALSA_CONN}(${ARNIES_EXPRESS_SALSA_NAME})$`,
  "i"
);

function arniesExpressSalsaBullet(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  const m = t.match(ARNIES_EXPRESS_SALSA_ONLY);
  return m ? arniesExpressNormSalsa(m[1]) : "";
}

function arniesExpressSplitSalsa(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  const m = t.match(ARNIES_EXPRESS_SALSA_AFTER_SEP) || t.match(ARNIES_EXPRESS_SALSA_AFTER_WORD);
  if (!m) return null;
  const dish = m[1].trim();
  const salsa = arniesExpressNormSalsa(m[2]);
  if (!dish || !salsa) return null;
  return { dish, salsa };
}

/** Arnie's Express: nombre del plato solo en su línea y cada modificador (término, salsa, extra, refresco…) como viñeta debajo.
 *  Acepta lo que mande el agente: «1 Lomito Arnie's, término tres cuartos», «1 refresco 7 Up agrandado», «- Comentario de cocina: …»,
 *  «• …» ya con viñeta, «1 Extra huevo» (se pega como viñeta al Mollete anterior). Salsa de Buffalo Wings / Boneless Buffalo:
 *  «, salsa búfalo», «en barbacoa», «- salsa honey mustard», «con honey mustard», «salsa honey mustard» en la misma línea,
 *  o la salsa en la línea siguiente (con o sin la palabra «salsa»). Solo lo usa buildArniesExpressPedidoEmail. */
function arniesExpressFormatItems(items) {
  const out = [];
  const clean = (x) => String(x || "").trim().replace(/^[·•\-–—*]\s*/, "").replace(/\s+/g, " ").replace(/[.,;]+$/, "").trim();
  const PRICE = /\s*[—–-]\s*\d[\d,.]*\s*lempiras?\s*$/i;
  const qtyOf = (t) => { const m = t.match(/^(\d+)\s*(?:x\s*)?(.*)$/i); return m ? [m[1], m[2]] : ["", t]; };
  let last = -1; // índice del último plato de nivel superior (para pegarle el extra de huevo o una salsa suelta)
  const pushSalsa = (salsa) => { out.push(`• ${salsa}`); };
  for (const raw of items) {
    const line = String(raw || "").trim();
    if (!line) continue;
    const isBullet = /^[·•]/.test(line);
    const isSub = /^[-–—]/.test(line);
    let body = clean(line);
    if (!body) continue;
    if (isBullet || isSub) {
      const salsa = arniesExpressSalsaBullet(body);
      if (salsa) { pushSalsa(salsa); continue; }
      const rf = body.match(/^(?:\d+\s*)?(refresco)\s+(.+)$/i);
      if (rf && !/^comentario/i.test(body)) { out.push("refresco"); out.push(`• ${clean(rf[2])}`); continue; }
      out.push(/^comentario\s+de\s+cocina/i.test(body) ? `• ${body.replace(/^comentario\s+de\s+cocina\s*:?\s*/i, "Comentario de cocina: ")}` : `• ${body}`);
      continue;
    }
    // línea suelta que es solo una salsa (con o sin la palabra «salsa») → viñeta del plato anterior
    const salsaOnly = arniesExpressSalsaBullet(body.replace(PRICE, ""));
    if (salsaOnly) { pushSalsa(salsaOnly); continue; }
    // «término …» suelto, en la línea debajo del plato (igual que la salsa)
    const termOnly = body.replace(PRICE, "").match(/^(t[eé]rmino(?:\s*:)?\s+.+)$/i);
    if (termOnly && last >= 0) { out.push(`• ${clean(termOnly[1])}`); continue; }
    // «extra huevo» suelto → viñeta del plato anterior
    const eh = body.match(/^(?:(\d+)\s*(?:x\s*)?)?(extra\s+(?:de\s+)?huevo)(?:\s*[—–-].*)?$/i);
    if (eh && last >= 0) { out.push(`• ${eh[1] && eh[1] !== "1" ? eh[1] + " " : ""}${eh[2].toLowerCase()}`); continue; }
    // refresco con sabor: «refresco» en su línea y el sabor como viñeta
    const [q0, rest0] = qtyOf(body);
    const rf = rest0.replace(PRICE, "").match(/^refresco\s+(.+)$/i);
    if (rf) { out.push(`${q0 ? q0 + " " : ""}refresco`); out.push(`• ${clean(rf[1])}`); continue; }
    // plato + modificadores en la misma línea (coma, punto y coma, raya, paréntesis, «en/con/salsa …»)
    let price = "";
    const pm = body.match(PRICE);
    if (pm) { price = pm[0].replace(/^\s*[—–-]\s*/, " — "); body = body.replace(PRICE, "").trim(); }
    const splitSalsa = arniesExpressSplitSalsa(body);
    if (splitSalsa) {
      out.push(`${clean(splitSalsa.dish)}${price}`);
      last = out.length - 1;
      pushSalsa(splitSalsa.salsa);
      continue;
    }
    let mods = [];
    const par = body.match(/^(.*?)\s*\(([^)]*(?:t[eé]rmino|salsa|extra|sin |con )[^)]*)\)\s*$/i);
    if (par) { body = par[1]; mods = par[2].split(/\s*[,;]\s*/); }
    else {
      const parts = body.split(/\s*[,;]\s+|\s*[,;](?=\S)/);
      body = parts.shift();
      mods = parts;
    }
    out.push(`${clean(body)}${price}`);
    last = out.length - 1;
    for (const m of mods) {
      const c = clean(m);
      if (!c) continue;
      const salsa = arniesExpressSalsaBullet(c);
      out.push(salsa ? `• ${salsa}` : `• ${c.replace(/^(t[eé]rmino|salsa)\s*:\s*/i, "$1 ")}`);
    }
  }
  return out;
}

/** Arnie's Express: copia de buildDishPedidoEmail (con «Hora del pedido»). Solo para recoger; asunto «Arnie's Express - …». No afecta a Arnie's ni a Dish. */
// ───────────────────────── Arnie's Express: detalle del pedido en viñetas (solo correo de Arnie's Express) ─────────────────────────
/** Arnie's Express: agrupa el pedido en platos (viñeta en negrita) con sus modificadores debajo (refresco, salsa, término, extra, comentario),
 *  más chicos y en gris, unidos con « · ». Lee el texto como lo mande el agente: una línea por plato, modificadores en la misma línea
 *  («con refresco 7 Up», «en salsa honey mustard», «, salsa búfalo», «(término medio)») o en la línea siguiente (con o sin «- »/«• »).
 *  Si no puede separar algo, lo muestra completo: nunca se pierde texto. Solo lo usa buildArniesExpressPedidoEmail. */
const SALSA = "(?:b[uú]falo|barbacoa|honey\\s*-?\\s*mustard)";
const DRINK = "(?:refrescos?|sodas?|aguas?|limonadas?|jamaica|t[eé]\\s+fr[ií]o|pepsi|7\\s*up|coca(?:\\s*-?\\s*cola)?)";
const MOD_KW = "(?:refrescos?|sodas?|salsas?|t[eé]rminos?|extras?|aderezos?|comentarios?|sin|con|bebidas?|agrandad[oa]s?|bañad[oa]s?)";
const CONN = "(?:\\s*[,;]\\s*|\\s+[—–-]\\s+|\\s+)";
const axNorm = (x) => String(x ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
const stripBullet = (x) => axNorm(x).replace(/^[·•\-–—*]\s*/, "").trim();
const cap = (x) => (x ? x.charAt(0).toUpperCase() + x.slice(1) : x);
const cleanEnd = (x) => axNorm(x).replace(/[\s.,;:]+$/, "").trim();

const MENU_NAMES = [
  "Desayuno Típico", "Desayuno Americano", "Huevo con Chicharrón y Cilantro", "Panqueques Arnie's", "Desayuno Ranchero",
  "Burritas Arnie's", "Mollete con Chorizo",
  "Parrillada Personal", "Lomito Arnie's", "Bacon Burger", "Buffalo Wings", "Alitas y Costillas", "Típico de Pollo",
  "Hamburguesa con Queso", "Nachos de Pollo", "Chicken Fingers", "Cochinita Pibil", "Boneless Buffalo", "Sopa de Tortilla", "Chuleta Arnie's",
  "Tortillas", "Rice & Beans", "Rice and Beans", "Frijoles Fritos", "Tajadas de Plátano", "Papas Fritas",
  "Chuleta", "Chorizo", "Carnita", "Pechuga de Pollo", "Agua embotellada Zen",
];
const axFold = (x) => axNorm(x).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[’`´]/g, "'");
const MENU_FOLDED = MENU_NAMES.map(axFold).sort((a, b) => b.length - a.length);
function startsWithMenuItem(text) {
  const t = axFold(text).replace(/^\d+\s*(?:x\s*)?/, "");
  return MENU_FOLDED.some((n) => t.startsWith(n));
}

const PRICE_TAIL = /\s*[—–-]\s*\d[\d,.]*\s*(?:lempiras?|lps?\.?)\s*$/i;
const REFRESCO_INTRO = new RegExp(`${CONN}(?:con\\s+|y\\s+|m[aá]s\\s+)?(?:(?:su|un|una|el|la)\\s+)?(?:refresco|soda)\\b\\s*:?\\s*`, "i");
const SALSA_INTRO = new RegExp(`${CONN}(?:(?:bañad[oa]s?\\s+)?(?:en|con)\\s+(?:la\\s+)?(?:salsa\\s*:?\\s*)?|salsa\\s*:?\\s+)(${SALSA})\\b`, "i");
const SALSA_INTRO_SEP = new RegExp(`(?:\\s*[,;]\\s*|\\s+[—–-]\\s+)(${SALSA})\\b`, "i");
const TERMINO_INTRO = new RegExp(`${CONN}t[eé]rmino\\b\\s*:?\\s*`, "i");
const EXTRA_HUEVO_INTRO = new RegExp(`${CONN}(?:con\\s+)?(?:(\\d+)\\s*(?:x\\s*)?)?extra\\s+(?:de\\s+)?huevo\\b`, "i");
const COMENTARIO_INTRO = new RegExp(`${CONN}comentario\\s+de\\s+cocina\\s*:?\\s*`, "i");

function findIntros(s) {
  const found = [];
  const add = (re, kind, valueFromMatch) => {
    const m = s.match(re);
    if (!m || m.index === 0) return;
    if (!cleanEnd(s.slice(0, m.index))) return;
    found.push({ index: m.index, end: m.index + m[0].length, kind, value: valueFromMatch ? m[1] : null, m });
  };
  add(REFRESCO_INTRO, "refresco");
  add(SALSA_INTRO, "salsa", true);
  add(SALSA_INTRO_SEP, "salsa", true);
  add(TERMINO_INTRO, "termino");
  add(EXTRA_HUEVO_INTRO, "extra");
  add(COMENTARIO_INTRO, "comentario");
  found.sort((a, b) => a.index - b.index || b.end - a.end);
  const out = [];
  for (const f of found) if (!out.length || f.index >= out[out.length - 1].end) out.push(f);
  return out;
}

function salsaLabel(v) {
  let t = cleanEnd(v).replace(/^(?:salsa\s*:?\s*)?/i, "");
  if (/^b[uú]falo$/i.test(t)) t = "búfalo";
  if (/^honey\s*-?\s*mustard$/i.test(t)) t = "honey mustard";
  return `Salsa ${t}`;
}
function refrescoLabel(v) {
  let t = cleanEnd(v).replace(/^(?:refrescos?|sodas?)\s*:?\s*/i, "");
  return t ? `Refresco: ${t}` : "Refresco";
}
function terminoLabel(v) {
  const t = cleanEnd(v).replace(/^t[eé]rmino\s*:?\s*/i, "");
  return t ? `Término: ${t}` : "Término";
}

/** Clasifica un fragmento suelto como modificador; null si no lo es. */
function classifyModifier(text) {
  const t = cleanEnd(stripBullet(text));
  if (!t) return null;
  let m;
  if ((m = t.match(/^comentario\s+de\s+cocina\s*:?\s*(.*)$/i))) return { kind: "comentario", label: m[1].trim() ? `Comentario de cocina: ${cleanEnd(m[1])}` : "Comentario de cocina" };
  if (/^t[eé]rmino\b/i.test(t)) return { kind: "termino", label: terminoLabel(t) };
  if ((m = t.match(/^(?:(\d+)\s*(?:x\s*)?)?(extra\s+(?:de\s+)?huevo)$/i))) return { kind: "extra", label: `${m[1] && m[1] !== "1" ? m[1] + " " : ""}Extra huevo` };
  if ((m = t.match(new RegExp(`^(?:salsa\\s*:?\\s*)?(${SALSA})$`, "i"))) || (m = t.match(/^(?:(?:bañad[oa]s?\s+)?(?:en|con)\s+)?salsa\s*:?\s*(.+)$/i))) return { kind: "salsa", label: salsaLabel(m[1]) };
  if ((m = t.match(/^(?:(?:con|y)\s+)?(?:(?:su|un|una|el|la)\s+)?(?:refrescos?|sodas?)\b\s*:?\s*(.*)$/i))) return { kind: "refresco", label: refrescoLabel(m[1]) };
  return null;
}

function isDrinkTitle(title) {
  return new RegExp(`^\\d*\\s*(?:x\\s*)?${DRINK}\\b`, "i").test(axFold(title)) || /^agua embotellada/i.test(axFold(title));
}

function splitTopLevel(text, sepRe) {
  // divide por separador fuera de paréntesis
  const parts = [];
  let depth = 0, cur = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && sepRe.test(ch)) { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Divide «A con refresco X y 1 B ...» en trozos separados por coma, «y», «+» o raya. */
const NEW_ITEM_SEP = /\s*(?:[,;]|\s+[—–-]\s+|\s+y\s+|\s*\+\s*)\s*/gi;
const QTY_START = /^\d+\s*(?:x\s*)?(?=[A-Za-zÁÉÍÓÚÑáéíóúñ])/;

function isNewItemPiece(piece) {
  const t = cleanEnd(stripBullet(piece));
  if (!t || classifyModifier(t)) return false;
  if (/^\d[\d,.]*\s*(?:lempiras?|lps?\.?)\b/i.test(t)) return false; // «— 185 lempiras» es precio, no plato
  return QTY_START.test(t) || startsWithMenuItem(t);
}

/** Divide «A con refresco X y 1 B ...» en trozos, cada uno un plato (separadores fuera de paréntesis). */
function splitNewItemsInLine(line) {
  const s = axNorm(line);
  const cuts = [];
  let depth = 0;
  const re = new RegExp(NEW_ITEM_SEP.source, "gi");
  let m;
  while ((m = re.exec(s))) {
    const before = s.slice(0, m.index);
    depth = (before.match(/\(/g) || []).length - (before.match(/\)/g) || []).length;
    if (depth > 0) continue;
    if (m.index === 0) continue;
    const after = s.slice(m.index + m[0].length);
    if (isNewItemPiece(after)) cuts.push([m.index, m.index + m[0].length]);
  }
  const parts = [];
  let pos = 0;
  for (const [a, b] of cuts) { parts.push(s.slice(pos, a)); pos = b; }
  parts.push(s.slice(pos));
  return parts.map((x) => x.trim()).filter(Boolean);
}

/** Reparte un texto suelto (cola de un modificador) entre modificadores y platos nuevos. */
function distributeTail(text, mods, extraItems) {
  for (const piece of splitTopLevel(text, /[,;]/)) {
    for (const sub of splitNewItemsInLine(piece)) {
      if (isNewItemPiece(sub)) { extraItems.push(sub); continue; }
      const c = classifyModifier(sub);
      mods.push(c || { kind: "otro", label: cleanEnd(sub) });
    }
  }
}

/** Parte una línea de UN plato en { dish, mods:[{kind,label}], extraItems } */
function splitDishLine(line) {
  let s = cleanEnd(stripBullet(line));
  let price = "";
  const pm = s.match(PRICE_TAIL);
  if (pm && cleanEnd(s.slice(0, pm.index))) { price = " " + axNorm(pm[0]).replace(/^[—–-]\s*/, "— "); s = s.slice(0, pm.index).trim(); }
  const mods = [];
  const extraItems = [];
  const parenMods = [];
  // paréntesis final con modificadores
  const par = s.match(/^(.*?)\s*\(([^()]*)\)(.*)$/);
  if (par && par[1].trim() && new RegExp(`\\b${MOD_KW}\\b|\\b${SALSA}\\b`, "i").test(par[2]) && !/^\s*\d/.test(par[2])) {
    const after = par[3].trim();
    s = par[1].trim() + (after ? (/^[,;]/.test(after) ? " " : " ") + after : "");
    for (const piece of splitTopLevel(par[2], /[,;]/)) {
      const c = classifyModifier(piece);
      parenMods.push(c || { kind: "otro", label: cleanEnd(piece) });
    }
  }
  const intros = findIntros(s);
  if (!intros.length) {
    const pieces = splitTopLevel(s, /[,;]/);
    const dish = pieces.shift() || s;
    for (const piece of pieces) {
      if (isNewItemPiece(piece)) { extraItems.push(piece); continue; }
      const c = classifyModifier(piece);
      mods.push(c || { kind: "otro", label: cleanEnd(piece) });
    }
    return { dish: cleanEnd(dish) + price, mods: [...parenMods, ...mods], extraItems };
  }
  const dish = cleanEnd(s.slice(0, intros[0].index));
  for (let i = 0; i < intros.length; i++) {
    const it = intros[i];
    const stop = i + 1 < intros.length ? intros[i + 1].index : s.length;
    const seg = s.slice(it.end, stop);
    if (it.kind === "salsa") {
      mods.push({ kind: "salsa", label: salsaLabel(it.value || seg) });
      if (it.value) distributeTail(seg, mods, extraItems);
      continue;
    }
    if (it.kind === "extra") {
      const q = (it.m[1] && it.m[1] !== "1") ? it.m[1] + " " : "";
      mods.push({ kind: "extra", label: `${q}Extra huevo` });
      distributeTail(seg, mods, extraItems);
      continue;
    }
    // el segmento puede traer comas o «y»: «7 Up, término medio», «7 Up y 1 Boneless…»
    const subs = [];
    for (const piece of splitTopLevel(seg, /[,;]/)) subs.push(...splitNewItemsInLine(piece));
    const first = subs.shift() || "";
    if (it.kind === "refresco") mods.push({ kind: "refresco", label: refrescoLabel(first) });
    else if (it.kind === "termino") mods.push({ kind: "termino", label: terminoLabel(first) });
    else if (it.kind === "comentario") mods.push({ kind: "comentario", label: first ? `Comentario de cocina: ${cleanEnd(first)}` : "Comentario de cocina" });
    for (const sub of subs) {
      if (isNewItemPiece(sub)) { extraItems.push(sub); continue; }
      const c = classifyModifier(sub);
      mods.push(c || { kind: "otro", label: cleanEnd(sub) });
    }
  }
  return { dish: dish + price, mods: [...parenMods, ...mods], extraItems };
}

function arniesExpressBulletGroups(items) {
  const lines = [];
  for (const raw of Array.isArray(items) ? items : [items]) {
    for (const l of String(raw ?? "").split(/\r?\n/)) {
      if (!axNorm(l)) continue;
      if (/^[·•\-–—*]\s*/.test(axNorm(l))) { lines.push(axNorm(l)); continue; }
      lines.push(...splitNewItemsInLine(l));
    }
  }
  const groups = [];
  let cur = null;
  const newGroup = (title, kind = "dish") => { const g = { title, details: [], kind }; groups.push(g); cur = g; return g; };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const isBullet = /^[·•\-–—*]\s*/.test(line);
    const body = stripBullet(line);
    if (/^\s*(?:recoger|para\s+recoger|para\s+llevar)\s*:?\s*$/i.test(body)) continue;
    // «refresco» solo en su línea y el sabor debajo
    if (/^(?:refrescos?|sodas?)\s*:?$/i.test(body) && li + 1 < lines.length) {
      const nxt = stripBullet(lines[li + 1]);
      if (!classifyModifier(nxt) && !startsWithMenuItem(nxt)) {
        li++;
        if (cur && cur.kind !== "drink" && !cur.details.some((d) => d.kind === "refresco")) { cur.details.push({ kind: "refresco", label: refrescoLabel(nxt) }); continue; }
        newGroup(`Refresco ${cleanEnd(nxt)}`, "drink");
        continue;
      }
    }
    const mod = classifyModifier(body);
    if (mod && (isBullet || cur)) {
      if (cur) {
        if (mod.kind === "refresco" && cur.kind === "drink" && !isBullet) { newGroup(cap(cleanEnd(body)), "drink"); continue; }
        cur.details.push(mod); continue;
      }
    }
    if (mod && mod.kind === "refresco") { newGroup(cap(cleanEnd(body)), "drink"); continue; }
    const queue = [line];
    while (queue.length) {
      const piece = queue.shift();
      const r = splitDishLine(piece);
      const title = r.dish || cleanEnd(stripBullet(piece));
      const g = newGroup(title, isDrinkTitle(title) ? "drink" : "dish");
      g.details.push(...r.mods);
      queue.unshift(...r.extraItems);
    }
  }
  // Seguridad: si no quedó ningún plato pero venía texto, mostrarlo completo como viñeta
  if (!groups.length) {
    const all = (Array.isArray(items) ? items : [items]).map((x) => axNorm(x)).filter(Boolean).join(" ");
    if (all) groups.push({ title: all, details: [], kind: "dish" });
  }
  return groups.map((g) => ({ title: g.title, details: g.details.map((d) => d.label) }));
}

/** Arnie's Express: bloque «Detalle del pedido» en viñetas (solo HTML de Arnie's Express).
 *  Cada plato es una viñeta en negrita; sus modificadores (refresco, salsa, término, extra, comentario) van debajo,
 *  más chicos y en gris, unidos con « · ». Tablas + estilos inline para Gmail, Outlook e iOS Mail. */
function arniesExpressBulletsHtml(groups, total, extra = []) {
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const ACCENT = "#166534", ACCENT_BG = "#f0fdf4";
  const rows = groups.map((g, i) => {
    const last = i === groups.length - 1 && !extra.length;
    const border = last ? "" : "border-bottom:1px solid #f1f1f1;";
    const detail = g.details.length
      ? `<div style="${F}font-size:12px;line-height:17px;color:#6b7280;font-weight:normal;padding-top:2px;mso-line-height-rule:exactly;">${escHtml(g.details.join(" · "))}</div>`
      : "";
    return `<tr>
        <td width="16" valign="top" style="${F}width:16px;padding:9px 0 9px 10px;font-size:15px;line-height:19px;color:#166534;${border}">&#8226;</td>
        <td valign="top" style="${F}padding:9px 10px 9px 4px;font-size:14px;line-height:19px;color:#111827;font-weight:bold;${border}"><div style="${F}font-size:14px;line-height:19px;color:#111827;font-weight:bold;">${escHtml(g.title)}</div>${detail}</td>
      </tr>`;
  }).join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin-top:8px">
    <tr><td colspan="2" style="${F}padding:6px 10px;font-size:11px;font-weight:bold;text-transform:uppercase;color:#6b7280;background:#f9fafb;border-bottom:1px solid #e5e7eb">Detalle del pedido</td></tr>
    ${rows}${extra.length ? `<tr><td colspan="2" style="padding:4px 10px 8px">${EMAIL_UI.kvTable(extra)}</td></tr>` : ""}
    <tr><td colspan="2" style="padding:0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse"><tr>
      <td style="${F}padding:12px 10px;font-size:15px;font-weight:bold;color:${ACCENT};background:${ACCENT_BG}">Total</td>
      <td align="right" style="${F}padding:12px 10px;font-size:16px;font-weight:bold;color:${ACCENT};background:${ACCENT_BG};text-align:right">${escHtml(total)}</td></tr></table></td></tr></table>`;
}

/** Arnie's Express: mismas viñetas en la versión de texto plano. */
function arniesExpressBulletsText(groups) {
  const out = [];
  for (const g of groups) {
    out.push(`• ${g.title}`);
    if (g.details.length) out.push(`   ${g.details.join(" · ")}`);
  }
  return out;
}

function buildArniesExpressPedidoEmail(p) {
  p = { ...p };
  if (Array.isArray(p.pedido)) p.pedido = p.pedido.map((x) => String(x ?? "")).join("\n"); // pedido como lista → una línea por ítem
  const ts = guatemalaTimestamp();
  const parsed = parseArniesPedido(p.pedido);
  if (!p.rtn_numero && parsed.rtn) p.rtn_numero = parsed.rtn;
  if (!p.rtn_nombre && parsed.rtnNombre) p.rtn_nombre = parsed.rtnNombre;

  const who = String(p.nombre || "").trim() || "cliente";
  const isMod = isArniesModificacion(p.comentario_cliente);
  const subjectNombre = String(p.nombre || "").trim();
  const subject = isMod
    ? `MODIFICACIÓN DE PEDIDO: ${who}`
    : (subjectNombre ? `Nuevo pedido - ${subjectNombre}` : "Nuevo pedido");

  // Express no muestra en el correo las filas de tipo ni forma de pago
  // (el agente puede seguir enviando esos params; no se renderizan).
  // «Hora para recoger» solo aparece cuando el cliente pidió una hora específica.
  const horaRaw = String(p.hora_estimada || p.hora_recogida || "").trim();
  const horaNorm = horaRaw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").replace(/[.!]+$/, "").trim();
  const horaEspecifica = Boolean(horaRaw) && !["lo antes posible", "antes posible", "asap", "no indicada", "no indicado", "n/a", "na", "ninguna", "ninguno", "no"].includes(horaNorm);
  const totalStr = rossoMoney(p.total);
  const tel = String(p.telefono || "");
  const telFmt = tel.length === 8 ? `${tel.slice(0, 4)}-${tel.slice(4)}` : tel;

  const rtnNumero = String(p.rtn_numero || "").trim();
  const rtnNombre = String(p.rtn_nombre || "").trim();
  const facturaRows = (rtnNumero || rtnNombre)
    ? [
        ...(rtnNombre ? [["Nombre del RTN", rtnNombre]] : []),
        ...(rtnNumero ? [["Número de RTN", rtnNumero]] : []),
      ]
    : [["RTN", "No solicitó RTN"]];

  const comentarioRaw = String(p.comentario_cliente == null ? "" : p.comentario_cliente).trim();
  let extraRows = [];
  if (isMod) {
    const detalle = comentarioRaw.replace(/^\s*MODIFICACI[OÓ]N DE PEDIDO\s*:\s*/i, "").trim();
    extraRows = [["MODIFICACIÓN DE PEDIDO", detalle || comentarioRaw]];
  } else {
    const nota = normComentarioCliente(comentarioRaw);
    if (nota && nota !== "Ninguno") extraRows = [["Nota general", nota]];
  }

  const detailGroups = arniesExpressBulletGroups(parsed.items.filter((it) => {
    const s = String(it).trim();
    if (/^\s*[-–—*·•]?\s*(cantidad|precio unitario|subtotal)\s*:/i.test(s)) return false;
    if (/^\s*[-–—*·•]?\s*extra\s*(:.*)?$/i.test(s)) return false;
    return true;
  }));
  const lines = [
    isMod ? "MODIFICACIÓN DE PEDIDO" : "Nuevo pedido",
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Cliente: ${p.nombre}`,
    `Teléfono: ${telFmt || p.telefono}`,
    "",
    isMod ? "MODIFICACIÓN DE PEDIDO" : "PEDIDO",
    ...(horaEspecifica ? [`Hora para recoger: ${horaRaw}`] : []),
    "Detalle:",
    ...arniesExpressBulletsText(detailGroups),
    ...extraRows.map(([k, v]) => `${k}: ${v}`),
    `Total: ${totalStr}`,
    "",
    ...facturaRows.map(([k, v]) => `${k}: ${v}`),
    ...(p.notas ? ["", `Notas: ${p.notas}`] : []),
  ];

  const { kvTable, card } = EMAIL_UI;
  const cards = [
    card("Cliente", kvTable([
      ["Nombre", p.nombre],
      ["Teléfono", telFmt],
    ])),
    card(isMod ? "MODIFICACIÓN DE PEDIDO" : "Pedido", (horaEspecifica ? kvTable([["Hora para recoger", horaRaw]]) : "") + arniesExpressBulletsHtml(detailGroups, totalStr, extraRows)),
    card("Factura", kvTable(facturaRows)),
  ];
  if (p.notas) cards.push(EMAIL_UI.notasCard(p.notas));
  const html = EMAIL_UI.shell(ts, isMod ? "MODIFICACIÓN DE PEDIDO" : "", cards);
  return { subject, text: lines.join("\n"), html };
}

function buildRossoEmail(p) {
  if (isManzanoEvento(p)) return buildManzanoEventoEmail(p);
  // Arnie's pedidos: plantilla propia. No altera Manzano, Izakaya, Chanchito, Wangs, etc.
  if (p.sucursal === "ArniesExpress" && p.tipo === "pedido") return buildArniesExpressPedidoEmail(p);
  if (p.sucursal === "Arnies" && p.tipo === "pedido") return buildArniesPedidoEmail(p);
  // Arnie's reservas: 6 campos propios (incl. tipo_evento). No usa la plantilla de evento de Manzano.
  if (p.sucursal === "Arnies" && p.tipo === "reserva") return buildArniesReservaEmail(p);
  if (p.sucursal === "Dish" && p.tipo === "pedido") return buildDishPedidoEmail(p);
  if (p.sucursal === "Dish" && p.tipo === "reserva") return buildDishReservaEmail(p);
  p = { ...p };
  if (p.sucursal === "El Chanchito") p = applyChanchitoPedidoFields(p);
  if (p.sucursal === "Dish") p = applyDishPedidoFields(p);
  const ts = guatemalaTimestamp();
  const hasPedido = p.tipo !== "reserva";
  const hasReserva = p.tipo !== "pedido";
  const mz = p.sucursal === "El Chanchito" && hasPedido ? parseChanchitoPedido(p.pedido) : isManzanoLike(p) && hasPedido ? parseManzanoPedido(p.pedido) : (p.sucursal === "Izakaya" || p.sucursal === "Arnies") && hasPedido ? parseIzakayaPedido(p.pedido) : null;
  if (mz) {
    p = { ...p, tipo_pedido: mz.tipo || p.tipo_pedido };
    if (!p.metodo_pago && mz.pago) p.metodo_pago = mz.pago;
    if (!p.rtn_numero && mz.rtn) p.rtn_numero = mz.rtn;
    if (!p.rtn_nombre && mz.rtnNombre) p.rtn_nombre = mz.rtnNombre;
  }
  let subject;
  if (isManzanoLike(p) || p.sucursal === "Pulhapanzac" || p.sucursal === "Izakaya" || p.sucursal === "Arnies") {
    // Subject estilo Manzano: Nuevo pedido/reserva: nombre (sin monto)
    const who = String((!hasPedido ? (p.reserva_nombre || p.nombre) : p.nombre) || "").trim() || "cliente";
    subject = hasPedido ? `Nuevo pedido: ${who}` : `Nueva reserva: ${who}`;
  } else {
    subject = hasPedido
      ? `[Pedido ${["Tuchi", "Pulhapanzac"].includes(p.sucursal) ? (p.sucursal === "Pulhapanzac" ? "PULHAPANZAK" : p.sucursal) : "Rosso " + p.sucursal}] ${p.nombre} - ${rossoMoney(p.total)}`
      : (p.sucursal === "Pulhapanzac"
        ? `[Reserva PULHAPANZAK] ${p.nombre} - ${p.cantidad_personas || p.reserva_personas} personas - ${p.fecha_entrada || p.fecha_llegada} → ${p.fecha_salida}`
        : `[Reserva ${["Tuchi"].includes(p.sucursal) ? p.sucursal : "Rosso " + p.sucursal}] ${p.reserva_nombre} - ${p.reserva_personas} personas - ${p.reserva_fecha} ${p.reserva_hora}`);
  }
  const title = hasPedido && hasReserva ? "Nuevo pedido y reserva" : hasPedido ? "Nuevo pedido" : "Nueva reserva";
  const mzExtra = mz ? [["Comentario del cliente", normComentarioCliente(p.comentario_cliente)], ["Método de pago", p.metodo_pago], ["RTN", p.rtn_numero], ["Factura a nombre de", p.rtn_nombre]].filter(([, v]) => v) : [];
  // Solo El Manzano: platos de precio de temporada (Langosta, Caracol) no entran en el total
  const totalStr = hasPedido
    ? (mz && isManzanoLike(p) && /precio de temporada/i.test(String(p.pedido || ""))
      ? (p.total ? `${rossoMoney(p.total)} + precio de temporada (lo confirma el restaurante)` : "Precio de temporada (lo confirma el restaurante)")
      : rossoMoney(p.total))
    : "";
  const pedidoBody = hasPedido ? (mz ? mz.items.join("\n") : formatPedidoCompleto(p.pedido)) : "";
  const lines = [
    `${title} — ${rossoBrand(p)} (${p.sucursal})`,
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Sucursal: ${p.sucursal}`,
    `Cliente: ${p.nombre}`,
    `Teléfono: ${p.telefono}`,
  ];
  const rows = [["Sucursal", p.sucursal], ["Cliente", p.nombre], ["Teléfono", p.telefono]];
  const pedRows = [];
  const isChanchitoProgramado = p.sucursal === "El Chanchito" && rossoNorm(p.tipo_pedido).includes("programado");
  const horaRecogidaRow = isChanchitoProgramado ? (String(p.hora_recogida || "").trim() || (mz && mz.horaRecogida) || "(no indicada)") : "";
  if (hasPedido) {
    if (isChanchitoProgramado) {
      lines.push("", "PEDIDO", `Tipo de pedido: ${p.tipo_pedido}`, `Hora de recogida: ${horaRecogidaRow}`, "Detalle:", pedidoBody, ...mzExtra.map(([k, v]) => `${k}: ${v}`), `Total: ${totalStr}`);
      pedRows.push(["Tipo de pedido", p.tipo_pedido], ["Hora de recogida", horaRecogidaRow], ["Total", totalStr]);
    } else {
      lines.push("", "PEDIDO", `Tipo de pedido: ${p.tipo_pedido}`, "Detalle:", pedidoBody, ...mzExtra.map(([k, v]) => `${k}: ${v}`), `Total: ${totalStr}`);
      pedRows.push(["Tipo de pedido", p.tipo_pedido], ["Total", totalStr]);
    }
  }
  const resRows = [];
  const isPulhaReserva = hasReserva && p.sucursal === "Pulhapanzac";
  if (hasReserva && isPulhaReserva) {
    const personas = p.cantidad_personas || p.reserva_personas;
    const entrada = p.fecha_entrada || p.fecha_llegada || "";
    const salida = p.fecha_salida || "";
    const nombreCli = p.nombre;
    const correo = p.correo_electronico || "";
    // Reserva cabaña: nombre, tel, correo, fechas, noches+días, personas, menores sí/no
    const noches = p.cantidad_dias;
    const diasCal = noches != null ? noches + 1 : null;
    lines.length = 0;
    lines.push(
      `Nueva reserva — PULHAPANZAK`,
      "",
      `Fecha (America/Guatemala): ${ts}`,
      "",
      "RESERVA DE CABAÑA — PULHAPANZAK",
      `Nombre: ${nombreCli}`,
      `Teléfono: ${p.telefono}`,
      `Correo electrónico: ${correo}`,
      `Fecha de entrada: ${entrada}`,
      `Fecha de salida: ${salida}`,
      `Cantidad de noches: ${noches}`,
      `Cantidad de días: ${diasCal}`,
      `Tipo de reserva: ${p.tipo_reserva || "cabaña"}`,
      `Cabaña elegida: ${p.cabana_elegida || ""}`,
      `Fecha reserva: ${p.reserva_fecha || `${entrada} → ${salida}`}`,
      `Hora reserva: ${p.reserva_hora || "entrada"}`,
      `Cantidad de personas: ${personas}`,
      `niños menores: ${p.menor_de_5_anos}`,
      `Solicitud especial del cliente: ${String(p.notas_reserva || "").trim() ? p.notas_reserva : "Ninguno"}`,
      `total: ${String(p.total_reserva || "").trim() ? p.total_reserva : "Por confirmar"}`,
    );
    resRows.push(
      ["Nombre", nombreCli],
      ["Teléfono", p.telefono],
      ["Correo electrónico", correo],
      ["Fecha de entrada", entrada],
      ["Fecha de salida", salida],
      ["Tipo de reserva", p.tipo_reserva || "cabaña"],
      ["Cabaña elegida", p.cabana_elegida || ""],
      ["Fecha reserva", p.reserva_fecha || `${entrada} → ${salida}`],
      ["Hora reserva", p.reserva_hora || "entrada"],
      ["Cantidad de noches", String(noches)],
      ["Cantidad de días", String(diasCal)],
      ["Cantidad de personas", String(personas)],
      ["niños menores", String(p.menor_de_5_anos)],
      ["Solicitud especial del cliente", String(p.notas_reserva || "").trim() ? p.notas_reserva : "Ninguno"],
      ["total", String(p.total_reserva || "").trim() ? p.total_reserva : "Por confirmar"],
    );
  } else if (hasReserva) {
    lines.push("", "RESERVA DE MESA", `A nombre de: ${p.reserva_nombre}`, `Personas: ${p.reserva_personas}`, `Fecha: ${p.reserva_fecha}`, `Hora: ${p.reserva_hora}`);
    resRows.push(["A nombre de", p.reserva_nombre], ["Personas", String(p.reserva_personas)], ["Fecha", p.reserva_fecha], ["Hora", p.reserva_hora]);
  }
  if (!isPulhaReserva) lines.push("", `Notas: ${p.notas || "(ninguna)"}`);
  const items = mz ? mz.items : rossoSplitItems(p.pedido);
  const telFmt = p.telefono.length === 8 ? `${p.telefono.slice(0, 4)}-${p.telefono.slice(4)}` : p.telefono;
  const { kvTable, card } = EMAIL_UI;
  const itemsTable = EMAIL_UI.itemsTable(items, totalStr, mzExtra);
  const cards = [];
  if (!(hasReserva && isPulhaReserva && !hasPedido)) {
    cards.push(card("Cliente", kvTable([["Nombre", p.nombre], ["Teléfono", telFmt]])));
  }
  if (hasPedido) {
    cards.push(card("Pedido", kvTable(isChanchitoProgramado ? [["Tipo", p.tipo_pedido], ["Hora de recogida", horaRecogidaRow]] : [["Tipo", p.tipo_pedido]]) + itemsTable));
  }
  if (hasReserva && isPulhaReserva) {
    const personas = p.cantidad_personas || p.reserva_personas;
    const entrada = p.fecha_entrada || p.fecha_llegada || "";
    const salida = p.fecha_salida || "";
    const nombreCli = p.nombre;
    const correo = p.correo_electronico || "";
    const nochesKv = p.cantidad_dias;
    const diasKv = nochesKv != null ? nochesKv + 1 : null;
    const kv = [
      ["Nombre", nombreCli],
      ["Teléfono", telFmt],
      ["Correo electrónico", correo],
      ["Fecha de entrada", entrada],
      ["Fecha de salida", salida],
      ["Tipo de reserva", p.tipo_reserva || "cabaña"],
      ["Cabaña elegida", p.cabana_elegida || ""],
      ["Fecha reserva", p.reserva_fecha || `${entrada} → ${salida}`],
      ["Hora reserva", p.reserva_hora || "entrada"],
      ["Cantidad de noches", String(nochesKv)],
      ["Cantidad de días", String(diasKv)],
      ["Cantidad de personas", String(personas)],
      ["niños menores", String(p.menor_de_5_anos)],
      ["Solicitud especial del cliente", String(p.notas_reserva || "").trim() ? p.notas_reserva : "Ninguno"],
      ["total", String(p.total_reserva || "").trim() ? p.total_reserva : "Por confirmar"],
    ];
    cards.push(card("Reserva de cabaña — PULHAPANZAK", kvTable(kv)));
  } else if (hasReserva) {
    cards.push(card("Reserva", kvTable([["A nombre de", p.reserva_nombre], ["Personas", String(p.reserva_personas)], ["Día", p.reserva_fecha], ["Hora", p.reserva_hora]])));
  }
  if (!isPulhaReserva && p.notas) cards.push(EMAIL_UI.notasCard(p.notas));
  const html = (isManzanoLike(p) || p.sucursal === "Pulhapanzac" || p.sucursal === "Izakaya" || p.sucursal === "Arnies")
    ? EMAIL_UI.shell(ts, "", cards) // franja verde: solo fecha/hora
    : EMAIL_UI.shell(`${title} — ${rossoBrand(p)}`, `Sucursal ${p.sucursal} · ${ts}`, cards);
  return { subject, text: lines.join("\n"), html };
}

// Solo El Manzano: "Delivery:/Recoger:/Comer en el restaurante: <items>. Pago: X. RTN: …"
// Parrillas en el email: qty+plato, -Parrilla Personal|Duo|Cuarteto, -Acompañantes, •opts (una línea c/u)
function parseManzanoPedido(raw) {
  let s = String(raw || "").trim();
  let tipo = "";
  const pm = s.match(/^\s*(delivery|domicilio|recoger)\s*:\s*/i);
  if (pm) { tipo = /recoger/i.test(pm[1]) ? "Para recoger" : "Delivery"; s = s.slice(pm[0].length); }
  else {
    // Comer en el restaurante: (sin mayúsculas/tildes; tolera "para comer en (el) restaurante")
    const ci = s.indexOf(":");
    if (ci > 0 && ci <= 60) {
      const head = s.slice(0, ci).normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
      if (/^(?:para\s+)?comer\s+(?:en\s+)?(?:el\s+)?restaurante$/i.test(head)) {
        tipo = "Comer en el restaurante";
        s = s.slice(ci + 1).replace(/^\s+/, "");
      }
    }
  }
  let rtn = "", rtnNombre = "", pago = "";
  const rm = s.match(/[.;,|]?\s*RTN\s*:?\s*([\d\s-]{6,})(?:\s*,?\s*a\s+nombre\s+de\s+([^.;|]+?))?\s*(?=$|[.;|]\s|\.$)/i);
  if (rm) { rtn = rm[1].replace(/\D/g, ""); rtnNombre = (rm[2] || "").trim(); s = s.replace(rm[0], "\n"); }
  const pg = s.match(/[.;,|]?\s*(?:m[eé]todo de )?pago\s*:\s*([^.;|,]+)/i);
  if (pg) { pago = pg[1].trim(); s = s.replace(pg[0], "\n"); }
  if (/^no\s*aplica$/i.test(pago)) pago = "";
  if (pago) pago = pago.charAt(0).toUpperCase() + pago.slice(1).toLowerCase();
  let chunks = s.split(/\s*\|\s*|\s*;\s*|\r?\n/).map((x) => x.trim()).filter(Boolean);
  // Si el modelo pegó " / " en vez de Enter, partir cada chunk
  chunks = chunks.flatMap((c) =>
    /\s\/\s/.test(c) && /(-Parrilla|•|-Acompa)/i.test(c)
      ? c.split(/\s\/\s/).map((x) => x.trim()).filter(Boolean)
      : [c]
  );
  const items = expandManzanoDetalleItems(chunks.length ? chunks : [s.trim()].filter(Boolean));
  return { tipo, pago, rtn, rtnNombre, items: items.length ? items : [String(raw || "").trim()] };
}

function chanchitoTipoPedido(raw) {
  const s = rossoNorm(raw);
  if (!s) return "";
  if (s.includes("programado")) return "Pedido programado";
  return rossoTipoPedido(raw);
}

function extractChanchitoHoraLine(s) {
  // No cortar en "." ni ",": si no, "3:30 p.m." queda en "3:30 p"
  const re = /(?:^|[\n;|])\s*\bHora\s*:\s*([^\n;|]+)/i;
  const src = String(s || "");
  const m = src.match(re);
  if (!m) return { text: src, hora: "" };
  let hora = m[1].trim();
  let rest = "";
  // Pedido en una sola línea («Hora: 3 P.M. Gourmet Sandwich …»): la hora es solo el token de hora; el resto son platos.
  const tm = hora.match(/^(\d{1,2}(?:[:.]\d{2})?\s*(?:(?:a|p)\.?\s*m\.?(?=\s|$|[,;])|hrs?\.?(?=\s|$)|horas(?=\s|$))?|mediod[ií]a|medio\s*d[ií]a)[\s,;]+(?!(?:a|p)\.?\s*m\b)(.*\S.*)$/iu);
  if (tm && /lempiras|\s[-–—]\s|\bL\s?\d/iu.test(tm[2])) { hora = tm[1].trim(); rest = tm[2].replace(/^[.,;\s]+/, ""); }
  const text = src.replace(re, (full) => (/^[\n;|]/.test(full) ? full[0] : "") + (rest ? rest : "")).replace(/^\s+/, "");
  return { text, hora };
}

// Solo El Chanchito: el modelo a veces manda el pedido en un solo párrafo, sin saltos de línea, ej.
// «Gourmet Sandwich con Papas - 295 lempiras, Proteina: Pulled Pork. Yuca con Chicharron - 270 lempiras, Proteina: Costilla Frita, Yuca: Al mojo.»
// Se parte en platos (por «. » o «; ») y cada «Opción: valor» pasa a su propia línea «•Opción: valor».
function splitChanchitoSingleLine(s) {
  const src = String(s || "").trim();
  if (!src || /\n/.test(src)) return src;
  const dishes = src
    .split(/\.\s+(?=[\p{Lu}\d])|;\s*|\s+\|\s+/u)
    .map((d) => d.trim().replace(/\.$/, "").trim())
    .filter(Boolean);
  const out = [];
  for (const d of dishes) {
    // Opciones «Clave: valor» separadas por coma o por «•»
    const parts = d.split(/\s*•\s*|,\s*(?=[^,:]{1,40}:)/u).map((x) => x.trim()).filter(Boolean);
    if (!parts.length) continue;
    const [head, ...opts] = parts;
    out.push(head);
    for (const o of opts) out.push(`•${o}`);
  }
  return out.length ? out.join("\n") : src;
}

// Solo El Chanchito: "Pedido programado:" + opcional "Hora: …". El resto es la misma plantilla que El Manzano.
function parseChanchitoPedido(raw) {
  // Saltos de línea que llegan escapados («\\n» literal) se tratan como Enter
  let s = String(raw || "").replace(/(?:\\r)?\\n/g, "\n").trim();
  let tipo = "";
  const ci = s.indexOf(":");
  if (ci > 0 && ci <= 60) {
    const head = s.slice(0, ci).normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    if (/^(?:(?:para\s+)?(?:pedido\s+)?)?programado$/i.test(head)) {
      tipo = "Pedido programado";
      s = s.slice(ci + 1).replace(/^\s+/, "");
    }
  }
  const horaParsed = extractChanchitoHoraLine(s);
  s = splitChanchitoSingleLine(horaParsed.text);
  const parsed = parseManzanoPedido(s);
  if (tipo) parsed.tipo = tipo;
  parsed.horaRecogida = horaParsed.hora;
  // Nunca dejar el detalle vacío: si no quedó ningún renglón, mostrar el texto recibido tal cual (línea por línea).
  if (!parsed.items.some((x) => String(x || "").trim())) {
    const rawLines = String(raw || "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    parsed.items = s.trim() && rawLines.length ? rawLines : ["(pedido sin detalle: revisar la llamada)"];
  }
  return parsed;
}

function applyChanchitoPedidoFields(p) {
  if (p.sucursal !== "El Chanchito") return p;
  const parsed = parseChanchitoPedido(p.pedido);
  const fromField = chanchitoTipoPedido(p._tipoPedidoRaw || p.tipo_pedido);
  const tipo = parsed.tipo === "Pedido programado" || fromField === "Pedido programado"
    ? "Pedido programado"
    : (parsed.tipo || fromField || p.tipo_pedido);
  const hora = String(p.hora_recogida || "").trim() || parsed.horaRecogida || "";
  return { ...p, tipo_pedido: tipo, hora_recogida: hora };
}

// Solo Izakaya: "Recoger:/Comer en el restaurante:" + líneas "[cantidad] [nombre] [opción] — [precio] lempiras"
// y opcionalmente "RTN: [14 dígitos], a nombre de [nombre]" al final. Cada línea = un renglón (sin lógica de parrillas).
function parseIzakayaPedido(raw) {
  let s = String(raw || "").trim();
  let tipo = "";
  const ci = s.indexOf(":");
  if (ci > 0 && ci <= 60) {
    const head = s.slice(0, ci).normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    if (/^(?:para\s+)?recoger$/i.test(head)) { tipo = "Para recoger"; s = s.slice(ci + 1).replace(/^\s+/, ""); }
    else if (/^(?:para\s+)?comer\s+(?:en\s+)?(?:el\s+)?restaurante$/i.test(head)) { tipo = "Comer en el restaurante"; s = s.slice(ci + 1).replace(/^\s+/, ""); }
  }
  let rtn = "", rtnNombre = "";
  const rm = s.match(/[.;,|]?\s*RTN\s*:?\s*([\d\s-]{6,})(?:\s*,?\s*a\s+nombre\s+de\s+([^.;|\n]+?))?\s*(?=$|[.;|]\s|\.$|\n)/i);
  if (rm) { rtn = rm[1].replace(/\D/g, ""); rtnNombre = (rm[2] || "").trim(); s = s.replace(rm[0], "\n"); }
  const items = s
    .split(/\s*\|\s*|\s*;\s*|\r?\n|(?<=lempiras?)\s*[.,]?\s+(?=\d)/i)
    .map((x) => x.trim().replace(/^[-•*]\s*/, "").replace(/[.,]$/, ""))
    .filter(Boolean);
  return { tipo, pago: "", rtn, rtnNombre, items: items.length ? items : [String(raw || "").trim()] };
}

/** Solo Parrillas (Tradicional, Mar y Tierra, Tierra y Mar). */
function expandManzanoDetalleItems(chunks) {
  const out = [];
  const sizeRe = /\bParrilla\s+(Personal|Duo|Cuarteto)\b/i;
  const parrillaDishRe = /\b(Tradicional|Mar y Tierra|Tierra y Mar)\b/i;
  const pushUnique = (line) => {
    if (!line) return;
    if (/^-Parrilla\s+/i.test(line)) {
      // Solo se colapsa si ya está en el MISMO plato (desde la última línea de plato, sin guion/•); cada parrilla conserva su propia línea de tamaño.
      let start = out.length;
      while (start > 0 && /^[-–—•·*]/.test(out[start - 1])) start--;
      if (start > 0) start--; // incluye la línea de plato
      if (out.slice(start).some((x) => x.toLowerCase() === line.toLowerCase())) return;
    }
    // Solo líneas estructurales (-Acompañantes, •opción, …) se colapsan si se repiten seguidas; los platos repetidos se muestran todos.
    if (/^[-–—•·*]/.test(line) && out.length && out[out.length - 1] === line) return;
    out.push(line);
  };
  for (const raw of chunks) {
    const line = String(raw || "").trim();
    if (!line) continue;
    if (/^[-–—•·*]/.test(line)) {
      let cleaned = line.replace(/^[-–—]\s*/, "-").replace(/^[•·*]\s*/, "•");
      if (/^-Acompa[nñ]antes$/i.test(cleaned)) cleaned = "-Acompañantes";
      else if (/^-Salsa$/i.test(cleaned)) cleaned = "-Salsa";
      else if (/^-Parrilla\s+(Personal|Duo|Cuarteto)$/i.test(cleaned)) {
        const g = cleaned.match(/Parrilla\s+(Personal|Duo|Cuarteto)/i);
        cleaned = `-Parrilla ${g[1].charAt(0).toUpperCase()}${g[1].slice(1).toLowerCase()}`;
      }
      pushUnique(cleaned);
      continue;
    }
    const m = line.match(/^(\d+)\s+(.+?)(?:\s+con\s+(.+))?$/i);
    if (!m) { pushUnique(line); continue; }
    const qty = m[1];
    let rest = m[2].trim();
    const optsRaw = (m[3] || "").trim();
    const isParrilla = sizeRe.test(rest) || sizeRe.test(line) || parrillaDishRe.test(rest);
    if (!isParrilla) { pushUnique(line); continue; }
    let size = "";
    const sm = rest.match(sizeRe);
    if (sm) {
      size = `Parrilla ${sm[1].charAt(0).toUpperCase()}${sm[1].slice(1).toLowerCase()}`;
      rest = rest.replace(sizeRe, " ").replace(/\s+/g, " ").trim();
    }
    if (rest) rest = rest.charAt(0).toUpperCase() + rest.slice(1);
    pushUnique(`${qty} ${rest || line}`);
    if (size) pushUnique(`-${size}`);
    if (optsRaw) {
      pushUnique("-Acompañantes");
      for (const o of optsRaw.split(/\s+y\s+/i).map((x) => x.trim()).filter(Boolean)) {
        pushUnique(`•${o}`);
      }
    }
  }
  return out.length ? out : chunks;
}

function rossoSplitItems(raw) {
  const out = String(raw || "")
    .split(/\r?\n|;|,(?![^()]*\))|\s+y\s+(?=(?:\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b)/i)
    .map((s) => normalizePedidoQtyWords(s.trim().replace(/^[-•*]\s*/, "")))
    .filter(Boolean);
  return out.length ? out : [String(raw || "")];
}

/* ---------- Pulapanzác: nota interna de escalamiento ----------
 * POST /webhooks/pedido-rosso/Pulhapanzac/nota
 * Body: nombre, telefono, motivo, notas; telefono_confirmado optional.
 * Debe registrarse ANTES de la ruta :sucursal/:tipo (pedido|reserva|ambos).
 */
app.post("/webhooks/pedido-rosso/:sucursal/nota", async (req, res) => {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const sucursal = rossoSucursal(req.params.sucursal);
  if (sucursal !== "Pulhapanzac") {
    return res.status(404).json({ ok: false, error: "nota interna solo disponible para Pulhapanzac" });
  }

  const m = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  const raw = (k) => (m[k] == null ? "" : typeof m[k] === "boolean" ? m[k] : String(m[k]).trim());
  const nombre = String(raw("nombre"));
  const telefono = String(raw("telefono"));
  const motivo = String(raw("motivo"));
  const notas = String(raw("notas"));
  const telefono_confirmado = rossoBool(raw("telefono_confirmado"));

  console.log("[pulhapanzac-nota] inbound", { nombre, telefono, motivo, notas, telefono_confirmado });

  if (!nombre || looksFake(nombre)) return res.status(400).json({ ok: false, error: "nombre es requerido" });
  if (!telefono || looksFake(telefono) || !/\d{7,}/.test(telefono)) {
    return res.status(400).json({ ok: false, error: "telefono es requerido" });
  }
  if (!motivo || looksFake(motivo)) return res.status(400).json({ ok: false, error: "motivo es requerido" });
  if (!notas || looksFake(notas)) return res.status(400).json({ ok: false, error: "notas son requeridas" });

  if (!SMTP_USER || !SMTP_APP_PASSWORD) {
    return res.status(500).json({ ok: false, error: "SMTP no configurado" });
  }

  const ts = guatemalaTimestamp();
  const shortMotivo = motivo.length > 80 ? motivo.slice(0, 77) + "…" : motivo;
  const subject = `Nueva nota: ${nombre || shortMotivo}`;
  const spirit = `No pude resolver esto: ${motivo}. Por favor contactar al cliente y darle la información correcta.`;
  const text = [
    "NOTA INTERNA — Cataratas PULHAPANZAK",
    "",
    spirit,
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Nombre: ${nombre}`,
    `Teléfono: ${telefono}`,
    `Motivo: ${motivo}`,
    `Notas: ${notas}`,
  ].join("\n");
  const { kvTable, card } = EMAIL_UI;
  const cards = [
    card("Escalamiento", `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111827;line-height:1.5;padding-top:6px">${escHtml(spirit)}</div>`),
    card("Cliente", kvTable([["Nombre", nombre], ["Teléfono", EMAIL_UI.fmtTel(telefono)]])),
    card("Detalle", kvTable([["Motivo", motivo]])),
    EMAIL_UI.notasCard(notas),
  ];
  const html = EMAIL_UI.shell(ts, "", cards); // franja verde: solo fecha/hora

  try {
    const info = await createTransport().sendMail({
      from: PULHAPANZAC_NOTA_FROM,
      to: PULHAPANZAC_TO_EMAIL,
      subject,
      text,
      html,
    });
    console.log(`[pulhapanzac-nota] enviado a ${PULHAPANZAC_TO_EMAIL} id=${info.messageId}`);
    return res.json({ ok: true, messageId: info.messageId, to: PULHAPANZAC_TO_EMAIL });
  } catch (e) {
    console.error("[pulhapanzac-nota] SMTP", e?.message || e);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: e?.message || String(e) });
  }
});


/* ---------- Finca Zuna: reserva / cambio / cancelación ----------
 * POST /webhooks/pedido-rosso/FincaZuna/reserva|cambio|cancelacion
 * (también /webhooks/pedido/FincaZuna/...)
 * Email estilo Manzano: From Genio Notificaciones, subject sin monto, franja verde solo fecha.
 * Debe registrarse ANTES de la ruta :sucursal/:tipo (pedido|reserva|ambos).
 */
function extractFincaZuna(req) {
  const m = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  const raw = (k) => (m[k] == null ? "" : typeof m[k] === "boolean" ? m[k] : String(m[k]).trim());
  const mascotasRaw = raw("mascotas");
  let mascotas = "";
  if (mascotasRaw !== "") {
    const s = String(mascotasRaw).trim().toLowerCase();
    if (["si", "sí", "yes", "true", "1", "s"].includes(s) || mascotasRaw === true) mascotas = "sí";
    else if (["no", "false", "0", "n"].includes(s) || mascotasRaw === false) mascotas = "no";
    else mascotas = String(mascotasRaw);
  }
  const cantidad = (() => {
    const n = parseInt(String(raw("cantidad_personas") || raw("reserva_personas")).replace(/\D/g, ""), 10);
    return n > 0 ? n : null;
  })();
  return {
    nombre: String(raw("nombre")),
    telefono: rossoTelefono(raw("telefono")) || String(raw("telefono")),
    telefono_confirmado: rossoBool(raw("telefono_confirmado")),
    correo_electronico: String(raw("correo_electronico") || raw("correo") || raw("email")),
    propiedad: String(raw("propiedad") || raw("villa") || raw("cabana") || raw("cabaña")),
    fecha_entrada: String(raw("fecha_entrada") || raw("fecha_llegada")),
    fecha_salida: String(raw("fecha_salida")),
    cantidad_personas: cantidad,
    mascotas,
    notas: String(raw("notas") || raw("notas_cliente")),
    detalle_cambio: String(raw("detalle_cambio") || raw("cambio")),
    motivo: String(raw("motivo")),
  };
}

function validateFincaZuna(p, tipo) {
  if (!p.nombre || looksFake(p.nombre)) return "nombre es requerido";
  const telDigits = String(p.telefono || "").replace(/\D/g, "");
  if (!telDigits || telDigits.length < 7) return "telefono es requerido";
  if (p.telefono_confirmado !== true) {
    return "BLOQUEADO: telefono_confirmado debe ser true. Repita el teléfono al cliente en pares, espere que diga sí y vuelva a enviar con telefono_confirmado=true";
  }
  if (!p.correo_electronico || !String(p.correo_electronico).includes("@")) {
    return "correo_electronico es requerido";
  }
  if (!p.propiedad || looksFake(p.propiedad)) return "propiedad es requerida";
  if (!p.fecha_entrada) return "fecha_entrada es requerida";
  if (!p.fecha_salida) return "fecha_salida es requerida";
  if (tipo === "reserva" || tipo === "cambio") {
    if (!p.cantidad_personas) return "cantidad_personas es requerido (número)";
    if (p.mascotas !== "sí" && p.mascotas !== "no") return "mascotas es requerido: sí o no";
  }
  if (tipo === "cambio" && (!p.detalle_cambio || looksFake(p.detalle_cambio))) {
    return "detalle_cambio es requerido";
  }
  if (tipo === "cancelacion" && (!p.motivo || looksFake(p.motivo))) {
    return "motivo es requerido";
  }
  return "";
}

function buildFincaZunaEmail(p, tipo) {
  const ts = guatemalaTimestamp();
  const who = String(p.nombre || "").trim() || "cliente";
  const titleMap = {
    reserva: "Nueva reserva",
    cambio: "Cambio de reserva",
    cancelacion: "Cancelación",
  };
  const title = titleMap[tipo] || "Nueva reserva";
  const subject = `${title}: ${who}`;
  const telFmt = EMAIL_UI.fmtTel(p.telefono);
  const lines = [
    `${title} — Finca Zuna`,
    "",
    `Fecha (America/Guatemala): ${ts}`,
    `Nombre: ${p.nombre}`,
    `Teléfono: ${p.telefono}`,
    `Correo electrónico: ${p.correo_electronico}`,
    `Propiedad: ${p.propiedad}`,
    `Fecha de entrada: ${p.fecha_entrada}`,
    `Fecha de salida: ${p.fecha_salida}`,
  ];
  const kv = [
    ["Nombre", p.nombre],
    ["Teléfono", telFmt],
    ["Correo electrónico", p.correo_electronico],
    ["Propiedad", p.propiedad],
    ["Fecha de entrada", p.fecha_entrada],
    ["Fecha de salida", p.fecha_salida],
  ];
  if (tipo === "reserva" || tipo === "cambio") {
    lines.push(`Cantidad de personas: ${p.cantidad_personas}`, `Mascotas: ${p.mascotas}`);
    kv.push(["Cantidad de personas", String(p.cantidad_personas)], ["Mascotas", p.mascotas]);
  }
  if (tipo === "cambio") {
    lines.push(`Detalle del cambio: ${p.detalle_cambio}`);
    kv.push(["Detalle del cambio", p.detalle_cambio]);
  }
  if (tipo === "cancelacion") {
    lines.push(`Motivo: ${p.motivo}`);
    kv.push(["Motivo", p.motivo]);
  }
  const notas = String(p.notas || "").trim();
  lines.push(`Notas: ${notas || "Ninguna"}`);
  kv.push(["Notas", notas || "Ninguna"]);

  const { kvTable, card } = EMAIL_UI;
  const cardTitle =
    tipo === "cambio" ? "Cambio de reserva — Finca Zuna"
    : tipo === "cancelacion" ? "Cancelación — Finca Zuna"
    : "Reserva — Finca Zuna";
  const cards = [card(cardTitle, kvTable(kv))];
  const html = EMAIL_UI.shell(ts, "", cards); // franja verde: solo fecha/hora
  return { subject, text: lines.join("\n"), html };
}

const FINCAZUNA_RECENT = new Map();
async function handleFincaZuna(req, res, tipoForced) {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const sucursal = rossoSucursal(req.params.sucursal || "FincaZuna");
  if (sucursal !== "FincaZuna") {
    return res.status(404).json({ ok: false, error: "ruta Finca Zuna inválida" });
  }

  const tipoRaw = String(tipoForced || req.params.tipo || "").toLowerCase();
  const tipo =
    tipoRaw.includes("cancel") ? "cancelacion"
    : tipoRaw.includes("cambi") ? "cambio"
    : tipoRaw.includes("reserv") ? "reserva"
    : "";
  if (!tipo) {
    return res.status(404).json({ ok: false, error: "tipo inválido: reserva|cambio|cancelacion" });
  }

  const p = extractFincaZuna(req);
  console.log(`[fincazuna-${tipo}] inbound`, p);
  const err = validateFincaZuna(p, tipo);
  if (err) return res.status(400).json({ ok: false, error: err });

  const dupKey = [
    "FincaZuna",
    tipo,
    String(p.telefono).replace(/\D/g, ""),
    p.propiedad,
    p.fecha_entrada,
    p.fecha_salida,
    p.detalle_cambio || "",
    p.motivo || "",
  ].join("|").toLowerCase();
  const now = Date.now();
  for (const [k, t] of FINCAZUNA_RECENT) if (now - t > 10 * 60 * 1000) FINCAZUNA_RECENT.delete(k);
  if (FINCAZUNA_RECENT.has(dupKey)) {
    return res.json({ ok: true, duplicado: true, message: "Ya estaba enviado. No volver a enviar; despedirse." });
  }

  if (!SMTP_USER || !SMTP_APP_PASSWORD) {
    return res.status(500).json({ ok: false, error: "SMTP no configurado" });
  }

  const email = buildFincaZunaEmail(p, tipo);
  const toEmail = FINCAZUNA_TO_EMAIL;
  if (process.env.FINCAZUNA_DRY_RUN === "1" || process.env.ROSSO_DRY_RUN === "1") {
    return res.json({ ok: true, dryRun: true, to: toEmail, tipo, ...email });
  }
  try {
    const info = await createTransport().sendMail({
      from: FINCAZUNA_FROM,
      to: toEmail,
      subject: email.subject,
      text: email.text,
      html: email.html,
    });
    FINCAZUNA_RECENT.set(dupKey, Date.now());
    console.log(`[fincazuna-${tipo}] enviado a ${toEmail} id=${info.messageId}`);
    const msg =
      tipo === "cambio" ? "Cambio enviado"
      : tipo === "cancelacion" ? "Cancelación enviada"
      : "Reserva enviada";
    return res.json({ ok: true, message: msg, tipo, sucursal: "FincaZuna", messageId: info.messageId, to: toEmail });
  } catch (e) {
    console.error(`[fincazuna-${tipo}] SMTP`, e?.message || e);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: e?.message || String(e) });
  }
}

function fincaZunaRoute(tipo) {
  return (req, res, next) => {
    const suc = rossoSucursal(req.params.sucursal);
    if (suc === "FincaZuna") return handleFincaZuna(req, res, tipo);
    if (tipo === "reserva") return next(); // otros clientes: ruta Rosso :tipo
    return res.status(404).json({ ok: false, error: "cambio/cancelacion solo disponible para FincaZuna" });
  };
}
app.post("/webhooks/pedido-rosso/:sucursal/cambio", fincaZunaRoute("cambio"));
app.post("/webhooks/pedido-rosso/:sucursal/cancelacion", fincaZunaRoute("cancelacion"));
app.post("/webhooks/pedido/:sucursal/cambio", fincaZunaRoute("cambio"));
app.post("/webhooks/pedido/:sucursal/cancelacion", fincaZunaRoute("cancelacion"));
app.post("/webhooks/pedido-rosso/:sucursal/reserva", fincaZunaRoute("reserva"));
app.post("/webhooks/pedido/:sucursal/reserva", fincaZunaRoute("reserva"));

/* ---------- Finca Zuna: enviar ubicación / cuentas AL CLIENTE ----------
 * POST /webhooks/pedido/FincaZuna/info  (también /webhooks/pedido-rosso/FincaZuna/info)  header X-Lead-Secret
 * Body: correo_electronico (requerido, con «@»), tipo (ubicacion | cuentas | ambos), nombre (opcional), dry_run (opcional).
 * Correo informativo al cliente (NO es confirmación de reserva). Dedupe 10 min por correo+tipo.
 * Debe registrarse ANTES de la ruta genérica /webhooks/pedido/:sucursal/:tipo.
 */
const FINCAZUNA_UBICACION = {
  texto: "Finca Zuna, La Esperanza, Intibucá (a 1,700 msnm)",
  link: "https://maps.google.com/?q=14.291059,-88.092522",
};
const FINCAZUNA_CUENTAS = [
  "BAC, Mary Cristiane Sibrian Kawas, Cédula 0101198200837, Cuenta de cheques en lempiras, No. 203350121",
  "BAC, Mary Cristiane Sibrian Kawas, Cédula 0101198200837, Cuenta de ahorro en dólares, No. 201203855",
  "Banco de Occidente, a nombre de Finca Zuna, Cuenta en lempiras, No. 212470081500",
];
const FINCAZUNA_NOTA_ADELANTO = "Para reservar se solicita un adelanto del 50%. La reserva se confirma una vez realizado el pago.";
const FINCAZUNA_INFO_SUBJECT = {
  ubicacion: "Finca Zuna – Ubicación",
  cuentas: "Finca Zuna – Cuentas para depósito",
  ambos: "Finca Zuna – Ubicación y cuentas",
};

function fincaZunaInfoTipo(raw) {
  const s = String(raw || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (!s) return "";
  if (s === "ambos" || s === "ambas" || (s.includes("ubica") && s.includes("cuenta"))) return "ambos";
  if (s.startsWith("ubica") || s === "direccion" || s === "mapa") return "ubicacion";
  if (s.startsWith("cuenta") || s === "pago" || s === "deposito") return "cuentas";
  return "";
}

function buildFincaZunaInfoEmail(nombre, tipo) {
  const { card, shell } = EMAIL_UI;
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const p = (t) => `<div style="${F}font-size:14px;color:#111827;line-height:1.6;padding:6px 0">${t}</div>`;
  const saludo = nombre ? `Hola ${nombre}` : "Hola";
  const conUbic = tipo === "ubicacion" || tipo === "ambos";
  const conCtas = tipo === "cuentas" || tipo === "ambos";
  const cards = [card("Finca Zuna", p(`${escHtml(saludo)},`) + p("Gracias por comunicarse con <b>Finca Zuna</b>. Esta es la información que nos solicitó."))];
  const text = [`${saludo},`, "", "Gracias por comunicarse con Finca Zuna. Esta es la información que nos solicitó.", ""];
  if (conUbic) {
    cards.push(card("Ubicación", p(escHtml(FINCAZUNA_UBICACION.texto)) + p(`<a href="${FINCAZUNA_UBICACION.link}" style="color:#166534;font-weight:bold">Abrir en Google Maps</a><br><span style="font-size:12px;color:#6b7280">${FINCAZUNA_UBICACION.link}</span>`)));
    text.push("UBICACIÓN", FINCAZUNA_UBICACION.texto, FINCAZUNA_UBICACION.link, "");
  }
  if (conCtas) {
    const lis = FINCAZUNA_CUENTAS.map((c, i) => p(`${i + 1}) ${escHtml(c)}`)).join("");
    cards.push(card("Cuentas para depósito", lis + p(`<b>${escHtml(FINCAZUNA_NOTA_ADELANTO)}</b>`)));
    text.push("CUENTAS PARA DEPÓSITO", ...FINCAZUNA_CUENTAS.map((c, i) => `${i + 1}) ${c}`), "", FINCAZUNA_NOTA_ADELANTO, "");
  }
  cards.push(card("", p("Este correo es solo informativo y no confirma ninguna reserva.") + p("Saludos,<br><b>Finca Zuna</b>")));
  text.push("Este correo es solo informativo y no confirma ninguna reserva.", "", "Saludos,", "Finca Zuna");
  const subject = FINCAZUNA_INFO_SUBJECT[tipo];
  return { subject, text: text.join("\n"), html: shell(subject, "", cards) };
}

const FINCAZUNA_INFO_RECENT = new Map();
async function handleFincaZunaInfo(req, res) {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });
  if (rossoSucursal(req.params.sucursal || "FincaZuna") !== "FincaZuna") {
    return res.status(404).json({ ok: false, error: "info solo disponible para FincaZuna" });
  }
  const m = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  delete m.secret;
  const dryRun = isTruthyFlag(m.dry_run ?? m.dryRun);
  const nombre = pick(m, ["nombre", "name"]).replace(/\s+/g, " ").replace(/[<>]/g, "").slice(0, 80).trim();
  const correoRaw = pick(m, ["correo_electronico", "correo", "email"]);
  const tipoRaw = pick(m, ["tipo", "info", "tipo_info"]);
  console.log("[fincazuna-info] inbound", { tieneCorreo: Boolean(correoRaw), tipo: tipoRaw, nombreLen: nombre.length, dryRun });

  const faltan = [];
  if (!correoRaw || !correoRaw.includes("@")) faltan.push("correo_electronico (obligatorio, debe contener @)");
  const tipo = fincaZunaInfoTipo(tipoRaw);
  if (!tipo) faltan.push("tipo (ubicacion | cuentas | ambos)");
  if (faltan.length) {
    return res.status(400).json({ ok: false, error: `Campos requeridos: ${faltan.join("; ")}` });
  }
  const norm = normalizeCorreoHablado(correoRaw);
  if (!norm.ok) {
    return res.status(400).json({ ok: false, error: "correo_electronico inválido; pídale a la persona que lo repita despacio (un solo correo)." });
  }
  const correo = norm.correo;

  const dupKey = `fincazuna-info|${correo}|${tipo}`;
  const now = Date.now();
  for (const [k, t] of FINCAZUNA_INFO_RECENT) if (now - t > 10 * 60 * 1000) FINCAZUNA_INFO_RECENT.delete(k);
  if (FINCAZUNA_INFO_RECENT.has(dupKey)) {
    return res.json({ ok: true, duplicado: true, message: "Ya estaba enviado a ese correo. No volver a enviar." });
  }

  const email = buildFincaZunaInfoEmail(nombre, tipo);
  if (dryRun) {
    return res.json({ ok: true, dry_run: true, enviado: false, to: correo, tipo, subject: email.subject });
  }
  if (!SMTP_USER || !SMTP_APP_PASSWORD) {
    return res.status(500).json({ ok: false, error: "SMTP no configurado" });
  }
  try {
    const info = await createTransport().sendMail({ from: FINCAZUNA_FROM, to: correo, subject: email.subject, text: email.text, html: email.html });
    FINCAZUNA_INFO_RECENT.set(dupKey, Date.now());
    console.log(`[fincazuna-info] ${tipo} enviado id=${info.messageId}`);
    return res.json({ ok: true, message: `Información enviada (${tipo}) al correo del cliente`, tipo });
  } catch (e) {
    console.error("[fincazuna-info] SMTP", e?.message || e);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: e?.message || String(e) });
  }
}
function fincaZunaInfoRoute(req, res, next) {
  if (rossoSucursal(req.params.sucursal) === "FincaZuna") return handleFincaZunaInfo(req, res);
  return next(); // otros clientes: sin cambios (ruta genérica :tipo)
}
app.post("/webhooks/pedido/:sucursal/info", fincaZunaInfoRoute);
app.post("/webhooks/pedido-rosso/:sucursal/info", fincaZunaInfoRoute);

/* ---------- Transmundo: consulta de Carlota ----------
 * POST /webhooks/pedido/Transmundo/consulta
 * (también /webhooks/pedido-rosso/Transmundo/consulta)
 * Header X-Lead-Secret.
 * En pruebas (TRANSMUNDO_ROUTE_TO_AGENTS apagado, valor por defecto) todos los
 * correos van SOLO a TRANSMUNDO_TO_EMAIL (sarmientod6@gmail.com). El cuerpo
 * indica a qué correo del agente iría cuando se active el ruteo.
 * Debe registrarse ANTES de la ruta genérica /webhooks/pedido/:sucursal/:tipo.
 */
const TRANSMUNDO_TO_EMAIL = process.env.TRANSMUNDO_TO_EMAIL || "sarmientod6@gmail.com";
const TRANSMUNDO_FROM = `"Genio Notificaciones" <genionotificaciones@gmail.com>`;
const TRANSMUNDO_AGENTS = [
  { name: "Kelly Gudiel", email: "kelly.gudiel@transmundohn.com", aliases: ["kelly", "kelly gudiel", "gudiel"] },
  { name: "Perla Dubón", email: "perla.dubon@transmundohn.com", aliases: ["perla", "perla dubon", "dubon"] },
  { name: "Dulce Ferrera", email: "dulce.ferrera@transmundohn.com", aliases: ["dulce", "dulce ferrera", "ferrera"] },
  { name: "Maureen Zúñiga", email: "maureen.zuniga@transmundohn.com", aliases: ["maureen", "maureen zuniga", "zuniga"] },
  { name: "Edwin Rivera", email: "edwin.rivera@transmundohn.com", aliases: ["edwin", "edwin rivera", "rivera"] },
  { name: "María José Baltodano", email: "mariajose.baltodano@transmundohn.com", aliases: ["maria", "maria jose", "maria jose baltodano", "mariajose", "mariajose baltodano", "baltodano"] },
  { name: "Thalía López", email: "thalia.lopez@transmundohn.com", aliases: ["thalia", "thalia lopez", "lopez"] },
  { name: "Jeimmy Márquez", email: "jeimmy.marquez@transmundohn.com", aliases: ["jeimmy", "jeimmy marquez", "marquez"] },
];

function transmundoNorm(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}
function isTransmundoSucursal(raw) {
  const s = transmundoNorm(raw).replace(/[\s_-]+/g, "");
  return s === "transmundo" || s.includes("transmundo");
}
function transmundoRouteToAgentsEnabled() {
  return isTruthyFlag(process.env.TRANSMUNDO_ROUTE_TO_AGENTS);
}
function resolveTransmundoAgente(raw) {
  const s = transmundoNorm(raw);
  if (!s) return null;
  if (s === "nuevo cliente" || s === "nuevo" || s === "clientes nuevos") {
    return { name: "Nuevo cliente", email: "", tipoHint: "nuevo" };
  }
  const hits = TRANSMUNDO_AGENTS.filter((a) => transmundoNorm(a.name) === s || a.aliases.includes(s));
  if (hits.length === 1) return { name: hits[0].name, email: hits[0].email, tipoHint: "frecuente" };
  return null;
}

function extractTransmundo(req) {
  const m = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  const raw = (k) => (m[k] == null ? "" : typeof m[k] === "boolean" || typeof m[k] === "number" ? m[k] : String(m[k]).trim());
  const num = (v) => {
    if (v === "" || v == null) return null;
    const n = Number(String(v).replace(/[^\d.-]/g, ""));
    return Number.isFinite(n) ? n : null;
  };
  const tipoRaw = transmundoNorm(raw("tipo_cliente"));
  const tipo_cliente = tipoRaw.includes("frecuente") ? "frecuente" : (tipoRaw.includes("nuevo") ? "nuevo" : "");
  const p = {
    nombre: String(raw("nombre")),
    telefono: rossoTelefono(raw("telefono")) || String(raw("telefono")),
    telefono_confirmado: rossoBool(raw("telefono_confirmado")),
    agente: String(raw("agente")),
    tipo_cliente,
    consulta: String(raw("consulta")),
    origen: String(raw("origen")),
    destino: String(raw("destino")),
    parada_intermedia: String(raw("parada_intermedia") || raw("paradas")),
    fecha_ida: String(raw("fecha_ida")),
    fecha_regreso: String(raw("fecha_regreso")),
    adultos: num(raw("adultos")),
    ninos: num(raw("ninos") !== "" ? raw("ninos") : raw("niños")),
    visa: String(raw("visa")),
    vacuna_fiebre_amarilla: String(raw("vacuna_fiebre_amarilla")),
    // Campos desglosados (opcionales) del flujo de Carlota
    tipo_consulta: "",
    tipo_boleto: String(raw("tipo_boleto")),
    personas: String(raw("personas")),
    infantes: String(raw("infantes")),
    tipo_vuelo: String(raw("tipo_vuelo")),
    horario: String(raw("horario")),
    maleta_documentada: String(raw("maleta_documentada")),
    personas_maleta: String(raw("personas_maleta")),
    asiento: String(raw("asiento")),
    otra_consulta: String(raw("otra_consulta")),
  };
  p.tipo_consulta = transmundoTipoConsulta(raw("tipo_consulta"), p);
  return p;
}

// "boleto" (compra de boleto aéreo) u "otra". Si no viene, se infiere:
// boleto cuando hay origen/destino; si no, otra.
function transmundoTipoConsulta(rawTipo, p) {
  const s = transmundoNorm(rawTipo);
  if (s) {
    if (s.includes("otra") || s.includes("otro")) return "otra";
    if (s.includes("boleto") || s.includes("vuelo") || s.includes("aereo") || s.includes("ticket")) return "boleto";
  }
  return (String(p.origen || "").trim() || String(p.destino || "").trim()) ? "boleto" : "otra";
}

function validateTransmundo(p) {
  if (!p.nombre || looksFake(p.nombre)) return "nombre es requerido";
  const telDigits = String(p.telefono || "").replace(/\D/g, "");
  if (!telDigits || telDigits.length < 7) return "telefono es requerido";
  if (p.telefono_confirmado !== true) {
    return "BLOQUEADO: telefono_confirmado debe ser true. Repita el teléfono al cliente en pares, espere que diga sí y vuelva a enviar con telefono_confirmado=true";
  }
  if (!p.agente || looksFake(p.agente)) return "agente es requerido";
  if (p.tipo_cliente !== "frecuente" && p.tipo_cliente !== "nuevo") {
    return "tipo_cliente es requerido: frecuente o nuevo";
  }
  if (p.tipo_consulta === "boleto") {
    const hasTrip = String(p.origen || "").trim() || String(p.destino || "").trim();
    if (!hasTrip && (!p.consulta || looksFakePedido(p.consulta))) return "consulta es requerida (o origen/destino del boleto)";
  } else {
    const det = String(p.otra_consulta || "").trim() || String(p.consulta || "").trim();
    if (!det || looksFakePedido(det)) return "consulta es requerida";
  }
  return "";
}

function transmundoRouting(p, resolved) {
  const newClientInbox = String(process.env.TRANSMUNDO_NEW_CLIENT_EMAIL || "").trim();
  let intendedEmail = "";
  let intendedLabel = "";
  if (resolved?.email) {
    intendedEmail = resolved.email;
    intendedLabel = resolved.email;
  } else if (resolved?.name === "Nuevo cliente" || p.tipo_cliente === "nuevo") {
    intendedEmail = newClientInbox;
    intendedLabel = newClientInbox || "sin asignar (aún no hay correo de clientes nuevos)";
  } else {
    intendedEmail = "";
    intendedLabel = `agente no reconocido (${p.agente}); no hay correo de destino`;
  }
  const routeOn = transmundoRouteToAgentsEnabled();
  const toEmail = (routeOn && intendedEmail) ? intendedEmail : TRANSMUNDO_TO_EMAIL;
  return { toEmail, intendedEmail, intendedLabel, routeOn };
}

// Helpers de formato para el correo de Transmundo
function transmundoCap(v) {
  const s = String(v ?? "").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}
function transmundoSiNo(v) {
  if (typeof v === "boolean") return v ? "Sí" : "No";
  const s = transmundoNorm(v);
  if (!s) return "";
  if (["true", "si", "s", "yes", "1"].includes(s)) return "Sí";
  if (["false", "no", "n", "0", "ninguno", "ninguna"].includes(s)) return "No";
  return transmundoCap(v);
}
function transmundoParadaIntermedia(v) {
  const raw = String(v ?? "").trim();
  if (!raw) return [];
  const asSiNo = transmundoSiNo(raw);
  if (asSiNo === "No" || asSiNo === "Sí") return [["Parada intermedia", asSiNo]];
  const parts = raw.split(/[;\r\n]+/).map((s) => s.trim()).filter(Boolean);
  return parts.map((s) => ["Parada intermedia", transmundoCap(s)]);
}
function transmundoInfantes(v) {
  const s = String(v ?? "").trim();
  if (!s) return "";
  if (/^\d+$/.test(s)) return Number(s) === 0 ? "No" : `Sí, ${Number(s)}`;
  return transmundoSiNo(s);
}
function transmundoTipoBoleto(v) {
  const s = transmundoNorm(v);
  if (!s) return "";
  if (s.includes("vuelta") || s.includes("redondo")) return "Ida y vuelta";
  if (s.includes("solo ida") || s === "ida" || s.includes("sencillo") || s.includes("una via")) return "Solo ida";
  return transmundoCap(v);
}
function transmundoPersonas(p) {
  const s = String(p.personas ?? "").trim();
  if (s) return s;
  const total = (p.adultos || 0) + (p.ninos || 0);
  return total > 0 ? String(total) : "";
}
function transmundoPersonasMaleta(p, personas) {
  const s = String(p.personas_maleta ?? "").trim();
  if (!s) return "";
  if (/^\d+$/.test(s) && /^\d+$/.test(personas)) return `${s} de ${personas}`;
  return s;
}

function transmundoEmailHtml(title, ts, sections, footerNote) {
  const F = "font-family:Helvetica,Arial,sans-serif;";
  const G = "#1d6b35";
  const row = (k, v, last) => {
    const border = last ? "" : "border-bottom:1px solid #eeeeee;";
    const val = escHtml(v).replace(/\n/g, "<br>");
    if (!String(k ?? "").trim()) {
      return `<tr><td colspan="2" style="${F}padding:7px 4px;font-size:14px;color:#222222;line-height:1.5;vertical-align:top;${border}">${val}</td></tr>`;
    }
    return `<tr><td style="${F}padding:7px 4px;font-size:14px;color:#666666;width:46%;vertical-align:top;${border}">${escHtml(k)}</td><td style="${F}padding:7px 4px;font-size:14px;color:#222222;font-weight:bold;vertical-align:top;${border}">${val}</td></tr>`;
  };
  const sec = ([t, rows]) => `<tr><td style="padding:0 22px">
    <div style="${F}color:${G};font-size:11px;font-weight:bold;letter-spacing:1px;margin:16px 0 6px;border-bottom:2px solid ${G};padding-bottom:4px">${escHtml(t.toUpperCase())}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">${rows.map(([k, v], i) => row(k, v, i === rows.length - 1)).join("")}</table>
  </td></tr>`;
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#eef0f2">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef0f2"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;background:#ffffff;border-collapse:separate;border-radius:8px">
  <tr><td style="background:${G};padding:18px 22px;border-radius:8px 8px 0 0">
    <div style="${F}font-size:16px;font-weight:bold;color:#ffffff">${escHtml(ts)}</div>
  </td></tr>
  <tr><td style="height:6px;line-height:6px;font-size:0">&nbsp;</td></tr>
  ${sections.map(sec).join("\n  ")}
  <tr><td style="${F}padding:16px;font-size:11px;color:#999999;text-align:center">Notificación automática · Genio${footerNote ? `<br><span style="color:#b0b0b0">${escHtml(footerNote)}</span>` : ""}</td></tr>
</table></td></tr></table></body></html>`;
}

function buildTransmundoEmail(p, routing, resolved) {
  const ts = guatemalaTimestamp();
  const who = String(p.nombre || "").trim() || "cliente";
  const esBoleto = (p.tipo_consulta || transmundoTipoConsulta("", p)) === "boleto";
  const subject = `${esBoleto ? "Compra de boleto aéreo" : "Consulta"} – ${who}`;
  const telFmt = EMAIL_UI.fmtTel(p.telefono);

  const tipoBoleto = transmundoTipoBoleto(p.tipo_boleto);
  const soloIda = tipoBoleto === "Solo ida";
  const personas = transmundoPersonas(p);
  const maleta = transmundoSiNo(p.maleta_documentada);
  const paradaRows = transmundoParadaIntermedia(p.parada_intermedia);
  const sections = [];
  const add = (title, rows) => {
    const r = rows.filter(([, v]) => String(v ?? "").trim());
    if (r.length) sections.push([title, r.map(([k, v]) => [k, String(v).trim()])]);
  };
  add("Cliente", [["Nombre completo", p.nombre], ["Teléfono", telFmt]]);
  if (esBoleto) {
    add("Viaje", [
      ["Tipo de boleto", tipoBoleto],
      ["Fecha de salida", p.fecha_ida],
      ["Fecha de regreso", soloIda ? "" : p.fecha_regreso],
      ["Salida", p.origen],
      ["Destino", p.destino],
      ...paradaRows,
    ]);
    add("Pasajeros", [
      ["Número de personas", personas],
      ["Infantes menores de 2 años", transmundoInfantes(p.infantes)],
    ]);
    add("Preferencias de vuelo", [
      ["Tipo de vuelo", transmundoCap(p.tipo_vuelo)],
      ["Horario preferido", transmundoCap(p.horario)],
      ["Maleta documentada", maleta],
      ["Personas con maleta documentada", maleta === "No" ? "" : transmundoPersonasMaleta(p, personas)],
      ["Asiento", transmundoCap(p.asiento)],
    ]);
    add("Requisitos", [
      ["Visa vigente de EE. UU.", transmundoSiNo(p.visa)],
      ["Vacuna de la fiebre amarilla", transmundoSiNo(p.vacuna_fiebre_amarilla)],
    ]);
  } else {
    add("Solicitud del cliente", [["", String(p.otra_consulta || "").trim() || p.consulta]]);
  }

  const sentToAgent = routing.routeOn && routing.toEmail === routing.intendedEmail;
  const footerNote = sentToAgent
    ? ""
    : `Modo prueba · enviado a ${routing.toEmail} · destinatario real: ${routing.intendedLabel}`;

  const lines = [subject, "", `Fecha (America/Tegucigalpa): ${ts}`];
  for (const [t, rows] of sections) {
    lines.push("", t.toUpperCase());
    for (const [k, v] of rows) lines.push(String(k ?? "").trim() ? `${k}: ${v}` : v);
  }
  const routingNote = sentToAgent
    ? `Este correo se envió al agente: ${routing.intendedLabel}`
    : `MODO PRUEBA: este correo se envió a ${routing.toEmail}. El destinatario real del agente sería: ${routing.intendedLabel}`;
  lines.push("", routingNote);

  const html = transmundoEmailHtml(subject, ts, sections, footerNote);
  return { subject, text: lines.join("\n"), html };
}

const TRANSMUNDO_RECENT = new Map();
async function handleTransmundoConsulta(req, res) {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });
  if (!isTransmundoSucursal(req.params.sucursal || "Transmundo")) {
    return res.status(404).json({ ok: false, error: "consulta solo disponible para Transmundo" });
  }

  const m = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  const dryRun = isTruthyFlag(m.dry_run ?? m.dryRun);
  const p = extractTransmundo(req);
  const resolved = resolveTransmundoAgente(p.agente);
  console.log("[transmundo-consulta] inbound", {
    tipo_cliente: p.tipo_cliente,
    agenteResuelto: resolved?.name || "",
    tipo_consulta: p.tipo_consulta,
    tieneConsulta: Boolean(p.consulta || p.otra_consulta),
    dryRun,
  });
  const err = validateTransmundo(p);
  if (err) return res.status(400).json({ ok: false, error: err });

  const routing = transmundoRouting(p, resolved);
  const dupKey = [
    "Transmundo",
    p.tipo_cliente,
    String(p.telefono).replace(/\D/g, ""),
    resolved?.name || p.agente,
    String(p.consulta || p.otra_consulta).slice(0, 80),
    p.destino || "",
    p.fecha_ida || "",
  ].join("|").toLowerCase();
  const now = Date.now();
  for (const [k, t] of TRANSMUNDO_RECENT) if (now - t > 10 * 60 * 1000) TRANSMUNDO_RECENT.delete(k);
  if (TRANSMUNDO_RECENT.has(dupKey)) {
    return res.json({ ok: true, duplicado: true, message: "Ya estaba enviado. No volver a enviar; despedirse." });
  }

  const email = buildTransmundoEmail(p, routing, resolved);
  if (dryRun || process.env.TRANSMUNDO_DRY_RUN === "1") {
    return res.json({
      ok: true,
      dry_run: true,
      enviado: false,
      to: routing.toEmail,
      destinatario_real: routing.intendedLabel,
      route_to_agents: routing.routeOn,
      subject: email.subject,
      text: email.text,
    });
  }
  if (!SMTP_USER || !SMTP_APP_PASSWORD) {
    return res.status(500).json({ ok: false, error: "SMTP no configurado" });
  }
  try {
    const info = await createTransport().sendMail({
      from: TRANSMUNDO_FROM,
      to: routing.toEmail,
      subject: email.subject,
      text: email.text,
      html: email.html,
    });
    TRANSMUNDO_RECENT.set(dupKey, Date.now());
    console.log(`[transmundo-consulta] enviado id=${info.messageId}`);
    return res.json({
      ok: true,
      message: "Consulta enviada",
      sucursal: "Transmundo",
      messageId: info.messageId,
      to: routing.toEmail,
    });
  } catch (e) {
    console.error("[transmundo-consulta] SMTP", e?.message || e);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: e?.message || String(e) });
  }
}

function transmundoConsultaRoute(req, res) {
  if (isTransmundoSucursal(req.params.sucursal)) return handleTransmundoConsulta(req, res);
  return res.status(404).json({ ok: false, error: "consulta solo disponible para Transmundo" });
}
app.post("/webhooks/pedido/:sucursal/consulta", transmundoConsultaRoute);
app.post("/webhooks/pedido-rosso/:sucursal/consulta", transmundoConsultaRoute);

const ROSSO_FIXED = {
  "ambos": { tipo: "ambos", tipo_pedido: "comer en el restaurante" },
  "pedido": { tipo: "pedido", tipo_pedido: "recoger" },
  "reserva": { tipo: "reserva" },
};
function applyRossoTipoRoute(req, res) {
  const fx = ROSSO_FIXED[String(req.params.tipo).toLowerCase()];
  if (!fx) {
    res.status(404).json({ ok: false, error: "ruta inválida" });
    return false;
  }
  const body = { ...(req.body && typeof req.body === "object" ? req.body : {}), sucursal: req.params.sucursal };
  // Solo El Chanchito: no pisar tipo_pedido=programado con el default 'recoger' de la ruta /pedido
  if (rossoSucursal(body.sucursal) === "El Chanchito" && fx.tipo === "pedido" && chanchitoTipoPedido(body.tipo_pedido) === "Pedido programado") {
    req.body = { ...body, tipo: "pedido", tipo_pedido: "pedido programado" };
  } else {
    req.body = { ...body, ...fx };
  }
  return true;
}
const ROSSO_RECENT = new Map();
async function handleRossoPedido(req, res) {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });
  let p = extractRosso(req);
  if (p.sucursal === "El Chanchito") p = applyChanchitoPedidoFields(p);
  console.log("[rosso] inbound", p);
  const err = validateRosso(p);
  if (err) return res.status(400).json({ ok: false, error: err });
  const dupKey = [p.sucursal, p.tipo, String(p.telefono).replace(/\D/g, ""), p.pedido || "", p.total ?? "", p.reserva_personas ?? "", p.reserva_fecha || "", p.reserva_hora || ""].join("|").toLowerCase();
  const now = Date.now();
  for (const [k, t] of ROSSO_RECENT) if (now - t > 10 * 60 * 1000) ROSSO_RECENT.delete(k);
  if (ROSSO_RECENT.has(dupKey)) return res.json({ ok: true, duplicado: true, message: "Ya estaba enviado. No volver a enviar; despedirse." });
  const toEmail = p.sucursal === "Pulhapanzac" ? (p.tipo === "reserva" ? PULHAPANZAC_RESERVA_TO_EMAIL : PULHAPANZAC_TO_EMAIL) : p.sucursal === "Manzano" ? MANZANO_TO_EMAIL : p.sucursal === "El Chanchito" ? CHANCHITO_TO_EMAIL : p.sucursal === "Izakaya" ? IZAKAYA_TO_EMAIL : p.sucursal === "ArniesExpress" ? ARNIES_EXPRESS_TO_EMAIL : p.sucursal === "Arnies" ? ARNIES_TO_EMAIL : p.sucursal === "Dish" ? DISH_TO_EMAIL : p.sucursal === "Tuchi" ? TUCHI_TO_EMAIL : p.sucursal === "Foresta" ? ROSSO_FORESTA_TO_EMAIL : ROSSO_PROCERES_TO_EMAIL;
  if (!SMTP_USER || !SMTP_APP_PASSWORD) return res.status(500).json({ ok: false, error: "SMTP no configurado" });
  const email = buildRossoEmail(p);
  if (process.env.ROSSO_DRY_RUN === "1") return res.json({ ok: true, dryRun: true, to: toEmail, ...email });
  try {
    const info = await createTransport().sendMail({ from: p.sucursal === "Pulhapanzac" ? PULHAPANZAC_FROM : p.sucursal === "Manzano" ? MANZANO_FROM : p.sucursal === "El Chanchito" ? CHANCHITO_FROM : p.sucursal === "Izakaya" ? IZAKAYA_FROM : p.sucursal === "ArniesExpress" ? ARNIES_EXPRESS_FROM : p.sucursal === "Arnies" ? ARNIES_FROM : p.sucursal === "Dish" ? DISH_FROM : p.sucursal === "Tuchi" ? TUCHI_FROM : ROSSO_FROM, to: toEmail, subject: email.subject, text: email.text, html: email.html });
    ROSSO_RECENT.set(dupKey, Date.now());
    console.log(`[rosso] enviado a ${toEmail} id=${info.messageId}`);
    return res.json({ ok: true, message: p.tipo === "reserva" ? "Reserva enviada" : "Pedido enviado", tipo: p.tipo, sucursal: p.sucursal, messageId: info.messageId, to: toEmail });
  } catch (e) {
    console.error("[rosso] SMTP", e?.message || e);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: e?.message || String(e) });
  }
}

// Ruta neutra (sin "rosso") — Manzano y futuros
app.post("/webhooks/pedido/:sucursal/:tipo", (req, res) => {
  if (!applyRossoTipoRoute(req, res)) return;
  return handleRossoPedido(req, res);
});
// Legacy pedido-rosso
app.post("/webhooks/pedido-rosso/:sucursal/:tipo", (req, res) => {
  if (!applyRossoTipoRoute(req, res)) return;
  return handleRossoPedido(req, res);
});
app.post("/webhooks/pedido-rosso", handleRossoPedido);
app.post("/webhooks/pedido", handleRossoPedido);

/* ---------- Prosperity Partners (demo Marcela Morales / Regina): hoja de reclamos de gastos ----------
 * POST /webhooks/prosperity/hoja-reclamos  (header X-Lead-Secret)
 * Body: nombre (string), correo (string, admite forma hablada «juan arroba gmail punto com»), telefono (opcional).
 * Envía el PDF adjunto al correo del que llama + aviso de copia a PROSPERITY_COPY_EMAIL.
 */
const PROSPERITY_COPY_EMAIL = (process.env.PROSPERITY_COPY_EMAIL || "").trim();
const PROSPERITY_FROM = `"Prosperity Partners" <${DEMO_FROM_EMAIL}>`;
const PROSPERITY_PDF_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "assets", "prosperity", "hoja-reclamos-gastos.pdf");
const PROSPERITY_PDF_FILENAME = "Hoja-de-reclamos-de-gastos-Prosperity-Partners.pdf";
const PROSPERITY_SUBJECT = "Hoja de reclamos de gastos – Prosperity Partners";
const EMAIL_STRICT_RE = /^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,24}$/;

/** Devuelve { ok, correo } normalizado, o { ok:false }. Un solo destinatario; sin comas/;/saltos de línea (anti inyección de CC). */
function normalizeCorreoHablado(raw) {
  const original = String(raw ?? "");
  if (!original.trim() || original.length > 200) return { ok: false };
  if (/[,;<>"'\\()\[\]:\r\n\t]/.test(original)) return { ok: false };
  let s = original.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  s = s
    .replace(/\b(?:guion|gui[oó]n)\s+bajo\b|\bunderscore\b/g, "_")
    .replace(/\bguion\b/g, "-")
    .replace(/\barroba\b/g, "@")
    .replace(/\b(?:punto|dot)\b/g, ".")
    .replace(/\s+/g, "")
    .replace(/\.+$/, "");
  if (s.length > 254 || s.includes("..") || s.split("@").length !== 2) return { ok: false };
  const [local] = s.split("@");
  if (local.endsWith(".") || !EMAIL_STRICT_RE.test(s)) return { ok: false };
  return { ok: true, correo: s };
}

function buildHojaReclamosEmail(nombre) {
  const { card, shell } = EMAIL_UI;
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const p = (t) => `<div style="${F}font-size:14px;color:#111827;line-height:1.6;padding:6px 0">${t}</div>`;
  const body = [
    p(`Hola ${escHtml(nombre)},`),
    p("Con gusto te enviamos adjunta la <b>hoja de reclamos de gastos</b>, tal como lo conversaste con Regina, la asistente de Marcela Morales."),
    p("Complétala con los datos del asegurado, la póliza y el detalle de los gastos, fírmala y adjunta las facturas o comprobantes correspondientes."),
    p("Si tienes dudas, Marcela y su equipo con gusto te ayudan."),
    p("Saludos,<br><b>Prosperity Partners</b>"),
  ].join("");
  const html = shell("Hoja de reclamos de gastos", "Prosperity Partners", [card("Tu documento", body)]);
  const text = [
    `Hola ${nombre},`,
    "",
    "Con gusto te enviamos adjunta la hoja de reclamos de gastos, tal como lo conversaste con Regina, la asistente de Marcela Morales.",
    "Complétala con los datos del asegurado, la póliza y el detalle de los gastos, fírmala y adjunta las facturas o comprobantes correspondientes.",
    "Si tienes dudas, Marcela y su equipo con gusto te ayudan.",
    "",
    "Saludos,",
    "Prosperity Partners",
  ].join("\n");
  return { subject: PROSPERITY_SUBJECT, text, html };
}

function buildHojaReclamosCopyEmail({ nombre, correo, telefono }) {
  const ts = guatemalaTimestamp();
  const { kvTable, card, shell, fmtTel } = EMAIL_UI;
  const rows = [["Nombre", nombre], ["Correo", correo], ["Teléfono", telefono ? fmtTel(telefono) : "(no indicado)"], ["Documento", PROSPERITY_PDF_FILENAME]];
  const html = shell(ts, "", [card("Hoja de reclamos enviada", kvTable(rows))]);
  const text = [
    "Hoja de reclamos enviada — Prosperity Partners (demo Marcela Morales)",
    "",
    `Fecha (America/Guatemala): ${ts}`,
    ...rows.map(([k, v]) => `${k}: ${v}`),
  ].join("\n");
  return { subject: `Copia: hoja de reclamos enviada a ${nombre}`, text, html };
}

app.post("/webhooks/prosperity/hoja-reclamos", async (req, res) => {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const merged = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  delete merged.secret;
  const nombre = pick(merged, ["nombre", "name"]).replace(/\s+/g, " ").replace(/[<>]/g, "").slice(0, 80).trim();
  const telefono = pick(merged, ["telefono", "telefono_whatsapp", "phone"]).replace(/[^\d+\-() ]/g, "").slice(0, 25).trim();
  const correoRaw = pick(merged, ["correo", "email", "correo_electronico"]);
  console.log("[prosperity-hoja] inbound", { bodyKeys: Object.keys(req.body || {}), nombreLen: nombre.length, tieneCorreo: Boolean(correoRaw) });

  if (!nombre) {
    return res.status(400).json({ ok: false, error: "nombre_requerido", mensaje: "Falta el nombre de la persona; pídeselo e inténtalo de nuevo." });
  }
  const norm = normalizeCorreoHablado(correoRaw);
  if (!norm.ok) {
    return res.status(400).json({ ok: false, error: "correo_invalido", mensaje: "El correo no es válido; pídele a la persona que lo repita letra por letra (un solo correo)." });
  }
  const correo = norm.correo;

  let pdf;
  try {
    pdf = fs.readFileSync(PROSPERITY_PDF_PATH);
  } catch (err) {
    console.error("[prosperity-hoja] PDF no disponible", err?.message || err);
    return res.status(500).json({ ok: false, error: "pdf_no_disponible" });
  }

  try {
    const transport = createTransport();
    const { subject, text, html } = buildHojaReclamosEmail(nombre);
    const info = await transport.sendMail({
      from: PROSPERITY_FROM,
      to: correo,
      subject,
      text,
      html,
      attachments: [{ filename: PROSPERITY_PDF_FILENAME, content: pdf, contentType: "application/pdf" }],
    });
    console.log(`[prosperity-hoja] enviado id=${info.messageId}`);
    // Aviso de copia a Daniel: si falla no afecta la respuesta al agente
    if (PROSPERITY_COPY_EMAIL && PROSPERITY_COPY_EMAIL.toLowerCase() !== correo) {
      try {
        const c = buildHojaReclamosCopyEmail({ nombre, correo, telefono });
        await transport.sendMail({ from: GENIO_NOTIFICACIONES_FROM, to: PROSPERITY_COPY_EMAIL, subject: c.subject, text: c.text, html: c.html });
      } catch (e) {
        console.error("[prosperity-hoja] copia falló", e?.message || e);
      }
    }
    return res.json({ ok: true, mensaje: `Hoja enviada a ${correo}` });
  } catch (err) {
    console.error("[prosperity-hoja] SMTP", err?.message || err);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
  }
});

/* ---------- Wangs: enviar menú por correo ----------
 * POST /webhooks/wangs/enviar-menu  (header X-Lead-Secret)
 * Body: correo (requerido; admite forma hablada), nombre (opcional).
 * Envía el enlace al menú en línea (sin adjunto) + aviso de copia a WANGS_MENU_COPY_EMAIL.
 */
const WANGS_MENU_COPY_EMAIL = (process.env.WANGS_MENU_COPY_EMAIL || "").trim();
const WANGS_MENU_FROM = `"Wangs" <${DEMO_FROM_EMAIL}>`;
const WANGS_MENU_URL = "https://wangs.menu.yalocobro.com/";
const WANGS_MENU_SUBJECT = "Menú de Wangs";

function buildWangsMenuEmail(nombre) {
  const { card, shell } = EMAIL_UI;
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const p = (t) => `<div style="${F}font-size:14px;color:#111827;line-height:1.6;padding:6px 0">${t}</div>`;
  const saludo = nombre ? `Hola ${nombre}` : "Hola";
  const body = [
    p(`${escHtml(saludo)},`),
    p("Gracias por comunicarte con <b>Wangs</b>. Aquí tienes el enlace a nuestro menú:"),
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:10px 0 14px"><tr><td align="center" bgcolor="#166534" style="background:#166534;border-radius:6px"><a href="${WANGS_MENU_URL}" target="_blank" style="${F}display:inline-block;padding:13px 28px;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:6px">Ver menú de Wangs</a></td></tr></table>`,
    p(`Si el botón no funciona, copia y pega este enlace en tu navegador:<br><a href="${WANGS_MENU_URL}" target="_blank" style="color:#166534;word-break:break-all">${WANGS_MENU_URL}</a>`),
    p("Cuando quieras hacer tu pedido, solo llámanos de nuevo y con gusto te atendemos."),
    p("¡Que lo disfrutes!<br><b>Wangs</b>"),
  ].join("");
  const html = shell("Menú de Wangs", "", [card("Tu menú", body)]);
  const text = [
    `${saludo},`,
    "",
    "Gracias por comunicarte con Wangs. Aquí tienes el enlace a nuestro menú:",
    WANGS_MENU_URL,
    "",
    "Cuando quieras hacer tu pedido, solo llámanos de nuevo y con gusto te atendemos.",
    "",
    "¡Que lo disfrutes!",
    "Wangs",
  ].join("\n");
  return { subject: WANGS_MENU_SUBJECT, text, html };
}

function buildWangsMenuCopyEmail({ nombre, correo }) {
  const ts = guatemalaTimestamp();
  const { kvTable, card, shell } = EMAIL_UI;
  const rows = [["Nombre", nombre || "(no indicado)"], ["Correo", correo], ["Enlace del menú", WANGS_MENU_URL]];
  const html = shell(ts, "", [card("Menú enviado — Wangs", kvTable(rows))]);
  const text = ["Menú enviado — Wangs", "", `Fecha (America/Guatemala): ${ts}`, ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n");
  return { subject: `Copia: menú de Wangs enviado a ${nombre || correo}`, text, html };
}

app.post("/webhooks/wangs/enviar-menu", async (req, res) => {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const merged = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  delete merged.secret;
  const nombre = pick(merged, ["nombre", "name"]).replace(/\s+/g, " ").replace(/[<>]/g, "").slice(0, 80).trim();
  const correoRaw = pick(merged, ["correo", "email", "correo_electronico"]);
  console.log("[wangs-menu] inbound", { bodyKeys: Object.keys(req.body || {}), nombreLen: nombre.length, tieneCorreo: Boolean(correoRaw) });

  const norm = normalizeCorreoHablado(correoRaw);
  if (!norm.ok) {
    return res.status(400).json({ ok: false, error: "correo_invalido", mensaje: "El correo no es válido; pídele a la persona que lo repita letra por letra (un solo correo)." });
  }
  const correo = norm.correo;

  try {
    const transport = createTransport();
    const { subject, text, html } = buildWangsMenuEmail(nombre);
    const info = await transport.sendMail({
      from: WANGS_MENU_FROM,
      to: correo,
      subject,
      text,
      html,
    });
    console.log(`[wangs-menu] enviado id=${info.messageId}`);
    if (WANGS_MENU_COPY_EMAIL && WANGS_MENU_COPY_EMAIL.toLowerCase() !== correo) {
      try {
        const c = buildWangsMenuCopyEmail({ nombre, correo });
        await transport.sendMail({ from: GENIO_NOTIFICACIONES_FROM, to: WANGS_MENU_COPY_EMAIL, subject: c.subject, text: c.text, html: c.html });
      } catch (e) {
        console.error("[wangs-menu] copia falló", e?.message || e);
      }
    }
    return res.json({ ok: true, mensaje: `Menú enviado a ${correo}` });
  } catch (err) {
    console.error("[wangs-menu] SMTP", err?.message || err);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
  }
});

/* ---------- Izakaya Sushi Bar: enviar menú por correo ----------
 * POST /webhooks/izakaya/enviar-menu  (header X-Lead-Secret)
 * Body: correo (requerido; admite forma hablada), nombre (opcional).
 * Envía el enlace al menú en línea (sin adjunto) + aviso de copia a IZAKAYA_MENU_COPY_EMAIL.
 */
const IZAKAYA_MENU_COPY_EMAIL = (process.env.IZAKAYA_MENU_COPY_EMAIL || "sarmientod6@gmail.com").trim();
const IZAKAYA_MENU_FROM = `"Izakaya Sushi Bar" <${DEMO_FROM_EMAIL}>`;
const IZAKAYA_MENU_URL = "https://tr.ee/bd_8JknhnM";
const IZAKAYA_MENU_SUBJECT = "Menú de Izakaya Sushi Bar";

function buildIzakayaMenuEmail(nombre) {
  const { card, shell } = EMAIL_UI;
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const p = (t) => `<div style="${F}font-size:14px;color:#111827;line-height:1.6;padding:6px 0">${t}</div>`;
  const saludo = nombre ? `Hola ${nombre}` : "Hola";
  const body = [
    p(`${escHtml(saludo)},`),
    p("Gracias por comunicarte con <b>Izakaya Sushi Bar</b>. Aquí tienes el enlace a nuestro menú:"),
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:10px 0 14px"><tr><td align="center" bgcolor="#166534" style="background:#166534;border-radius:6px"><a href="${IZAKAYA_MENU_URL}" target="_blank" style="${F}display:inline-block;padding:13px 28px;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:6px">Ver menú de Izakaya Sushi Bar</a></td></tr></table>`,
    p(`Si el botón no funciona, copia y pega este enlace en tu navegador:<br><a href="${IZAKAYA_MENU_URL}" target="_blank" style="color:#166534;word-break:break-all">${IZAKAYA_MENU_URL}</a>`),
    p("Cuando quieras hacer tu pedido, solo llámanos de nuevo y con gusto te atendemos."),
    p("¡Que lo disfrutes!<br><b>Izakaya Sushi Bar</b>"),
  ].join("");
  const html = shell("Menú de Izakaya Sushi Bar", "", [card("Tu menú", body)]);
  const text = [
    `${saludo},`,
    "",
    "Gracias por comunicarte con Izakaya Sushi Bar. Aquí tienes el enlace a nuestro menú:",
    IZAKAYA_MENU_URL,
    "",
    "Cuando quieras hacer tu pedido, solo llámanos de nuevo y con gusto te atendemos.",
    "",
    "¡Que lo disfrutes!",
    "Izakaya Sushi Bar",
  ].join("\n");
  return { subject: IZAKAYA_MENU_SUBJECT, text, html };
}

function buildIzakayaMenuCopyEmail({ nombre, correo }) {
  const ts = guatemalaTimestamp();
  const { kvTable, card, shell } = EMAIL_UI;
  const rows = [["Nombre", nombre || "(no indicado)"], ["Correo", correo], ["Enlace del menú", IZAKAYA_MENU_URL]];
  const html = shell(ts, "", [card("Menú enviado — Izakaya Sushi Bar", kvTable(rows))]);
  const text = ["Menú enviado — Izakaya Sushi Bar", "", `Fecha (America/Guatemala): ${ts}`, ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n");
  return { subject: `Copia: menú de Izakaya Sushi Bar enviado a ${nombre || correo}`, text, html };
}

app.post("/webhooks/izakaya/enviar-menu", async (req, res) => {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const merged = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  delete merged.secret;
  const nombre = pick(merged, ["nombre", "name"]).replace(/\s+/g, " ").replace(/[<>]/g, "").slice(0, 80).trim();
  const correoRaw = pick(merged, ["correo", "email", "correo_electronico"]);
  console.log("[izakaya-menu] inbound", { bodyKeys: Object.keys(req.body || {}), nombreLen: nombre.length, tieneCorreo: Boolean(correoRaw) });

  const norm = normalizeCorreoHablado(correoRaw);
  if (!norm.ok) {
    return res.status(400).json({ ok: false, error: "correo_invalido", mensaje: "El correo no es válido; pídele a la persona que lo repita letra por letra (un solo correo)." });
  }
  const correo = norm.correo;

  try {
    const transport = createTransport();
    const { subject, text, html } = buildIzakayaMenuEmail(nombre);
    const info = await transport.sendMail({
      from: IZAKAYA_MENU_FROM,
      to: correo,
      subject,
      text,
      html,
    });
    console.log(`[izakaya-menu] enviado id=${info.messageId}`);
    if (IZAKAYA_MENU_COPY_EMAIL && IZAKAYA_MENU_COPY_EMAIL.toLowerCase() !== correo) {
      try {
        const c = buildIzakayaMenuCopyEmail({ nombre, correo });
        await transport.sendMail({ from: GENIO_NOTIFICACIONES_FROM, to: IZAKAYA_MENU_COPY_EMAIL, subject: c.subject, text: c.text, html: c.html });
      } catch (e) {
        console.error("[izakaya-menu] copia falló", e?.message || e);
      }
    }
    return res.json({ ok: true, mensaje: `Menú enviado a ${correo}` });
  } catch (err) {
    console.error("[izakaya-menu] SMTP", err?.message || err);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
  }
});

/* ---------- El Manzano: enviar menú por correo ----------
 * POST /webhooks/manzano/enviar-menu  (header X-Lead-Secret)
 * Body: correo (requerido; admite forma hablada), nombre (opcional).
 * Envía el PDF del menú adjunto + aviso de copia a MANZANO_MENU_COPY_EMAIL.
 */
const MANZANO_MENU_COPY_EMAIL = (process.env.MANZANO_MENU_COPY_EMAIL || "").trim();
const MANZANO_MENU_FROM = `"El Manzano Steak House" <${DEMO_FROM_EMAIL}>`;
const MANZANO_MENU_PDF_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "assets", "manzano", "menu-manzano.pdf");
const MANZANO_MENU_PDF_FILENAME = "Menu-El-Manzano.pdf";
const MANZANO_MENU_SUBJECT = "Menú El Manzano Steak House";

function buildManzanoMenuEmail(nombre) {
  const { card, shell } = EMAIL_UI;
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const p = (t) => `<div style="${F}font-size:14px;color:#111827;line-height:1.6;padding:6px 0">${t}</div>`;
  const saludo = nombre ? `Hola ${nombre}` : "Hola";
  const body = [
    p(`${escHtml(saludo)},`),
    p("Gracias por comunicarte con <b>El Manzano Steak House</b>. Aquí tienes nuestro menú, adjunto en este correo."),
    p("Cuando quieras hacer tu pedido o reservar tu mesa, solo llámanos de nuevo y con gusto te atendemos."),
    p("¡Que lo disfrutes!<br><b>El Manzano Steak House</b>"),
  ].join("");
  const html = shell("Menú El Manzano Steak House", "", [card("Tu menú", body)]);
  const text = [
    `${saludo},`,
    "",
    "Gracias por comunicarte con El Manzano Steak House. Aquí tienes nuestro menú, adjunto en este correo.",
    "Cuando quieras hacer tu pedido o reservar tu mesa, solo llámanos de nuevo y con gusto te atendemos.",
    "",
    "¡Que lo disfrutes!",
    "El Manzano Steak House",
  ].join("\n");
  return { subject: MANZANO_MENU_SUBJECT, text, html };
}

function buildManzanoMenuCopyEmail({ nombre, correo }) {
  const ts = guatemalaTimestamp();
  const { kvTable, card, shell } = EMAIL_UI;
  const rows = [["Nombre", nombre || "(no indicado)"], ["Correo", correo], ["Documento", MANZANO_MENU_PDF_FILENAME]];
  const html = shell(ts, "", [card("Menú enviado — El Manzano", kvTable(rows))]);
  const text = ["Menú enviado — El Manzano", "", `Fecha (America/Guatemala): ${ts}`, ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n");
  return { subject: `Copia: menú de El Manzano enviado a ${nombre || correo}`, text, html };
}

app.post("/webhooks/manzano/enviar-menu", async (req, res) => {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const merged = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  delete merged.secret;
  const nombre = pick(merged, ["nombre", "name"]).replace(/\s+/g, " ").replace(/[<>]/g, "").slice(0, 80).trim();
  const correoRaw = pick(merged, ["correo", "email", "correo_electronico"]);
  console.log("[manzano-menu] inbound", { bodyKeys: Object.keys(req.body || {}), nombreLen: nombre.length, tieneCorreo: Boolean(correoRaw) });

  const norm = normalizeCorreoHablado(correoRaw);
  if (!norm.ok) {
    return res.status(400).json({ ok: false, error: "correo_invalido", mensaje: "El correo no es válido; pídele a la persona que lo repita letra por letra (un solo correo)." });
  }
  const correo = norm.correo;

  let pdf;
  try {
    pdf = fs.readFileSync(MANZANO_MENU_PDF_PATH);
  } catch (err) {
    console.error("[manzano-menu] PDF no disponible", err?.message || err);
    return res.status(500).json({ ok: false, error: "pdf_no_disponible" });
  }

  try {
    const transport = createTransport();
    const { subject, text, html } = buildManzanoMenuEmail(nombre);
    const info = await transport.sendMail({
      from: MANZANO_MENU_FROM,
      to: correo,
      subject,
      text,
      html,
      attachments: [{ filename: MANZANO_MENU_PDF_FILENAME, content: pdf, contentType: "application/pdf" }],
    });
    console.log(`[manzano-menu] enviado id=${info.messageId}`);
    if (MANZANO_MENU_COPY_EMAIL && MANZANO_MENU_COPY_EMAIL.toLowerCase() !== correo) {
      try {
        const c = buildManzanoMenuCopyEmail({ nombre, correo });
        await transport.sendMail({ from: GENIO_NOTIFICACIONES_FROM, to: MANZANO_MENU_COPY_EMAIL, subject: c.subject, text: c.text, html: c.html });
      } catch (e) {
        console.error("[manzano-menu] copia falló", e?.message || e);
      }
    }
    return res.json({ ok: true, mensaje: `Menú enviado a ${correo}` });
  } catch (err) {
    console.error("[manzano-menu] SMTP", err?.message || err);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
  }
});

/* ---------- El Chanchito: enviar menú por correo ----------
 * POST /webhooks/chanchito/enviar-menu  (header X-Lead-Secret)
 * Body: correo (requerido; admite forma hablada), nombre (opcional), dry_run (opcional: valida sin enviar).
 * Envía assets/chanchito/menu-el-chanchito.pdf adjunto. Copia opcional a CHANCHITO_MENU_COPY_EMAIL.
 */
const CHANCHITO_MENU_COPY_EMAIL = (process.env.CHANCHITO_MENU_COPY_EMAIL || "").trim();
const CHANCHITO_MENU_FROM = `"El Chanchito" <${DEMO_FROM_EMAIL}>`;
const CHANCHITO_MENU_PDF_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "assets", "chanchito", "menu-el-chanchito.pdf");
const CHANCHITO_MENU_PDF_FILENAME = "Menu-El-Chanchito.pdf";
const CHANCHITO_MENU_SUBJECT = "Menú El Chanchito";

function isTruthyFlag(v) {
  if (v === true || v === 1) return true;
  return /^(?:1|true|s[ií]|yes|on)$/i.test(String(v ?? "").trim());
}

function buildChanchitoMenuEmail(nombre) {
  const { card, shell } = EMAIL_UI;
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const p = (t) => `<div style="${F}font-size:14px;color:#111827;line-height:1.6;padding:6px 0">${t}</div>`;
  const saludo = nombre ? `Hola ${nombre}` : "Hola";
  const body = [
    p(`${escHtml(saludo)},`),
    p("Gracias por llamar a <b>El Chanchito</b>. Aquí tienes nuestro menú, adjunto en este correo."),
    p("Cuando quieras hacer tu pedido o reservar tu mesa, solo llámanos de nuevo y con gusto te atendemos."),
    p("¡Buen provecho!<br><b>El Chanchito</b>"),
  ].join("");
  const html = shell("Menú El Chanchito", "", [card("Tu menú", body)]);
  const text = [
    `${saludo},`,
    "",
    "Gracias por llamar a El Chanchito. Aquí tienes nuestro menú, adjunto en este correo.",
    "Cuando quieras hacer tu pedido o reservar tu mesa, solo llámanos de nuevo y con gusto te atendemos.",
    "",
    "¡Buen provecho!",
    "El Chanchito",
  ].join("\n");
  return { subject: CHANCHITO_MENU_SUBJECT, text, html };
}

function buildChanchitoMenuCopyEmail({ nombre, correo }) {
  const ts = guatemalaTimestamp();
  const { kvTable, card, shell } = EMAIL_UI;
  const rows = [["Nombre", nombre || "(no indicado)"], ["Correo", correo], ["Documento", CHANCHITO_MENU_PDF_FILENAME]];
  const html = shell(ts, "", [card("Menú enviado — El Chanchito", kvTable(rows))]);
  const text = ["Menú enviado — El Chanchito", "", `Fecha (America/Guatemala): ${ts}`, ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n");
  return { subject: `Copia: menú de El Chanchito enviado a ${nombre || correo}`, text, html };
}

app.post("/webhooks/chanchito/enviar-menu", async (req, res) => {
  const auth = checkSecret(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, error: auth.error });

  const merged = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
  delete merged.secret;
  const dryRun = isTruthyFlag(merged.dry_run ?? merged.dryRun);
  const nombre = pick(merged, ["nombre", "name"]).replace(/\s+/g, " ").replace(/[<>]/g, "").slice(0, 80).trim();
  const correoRaw = pick(merged, ["correo", "email", "correo_electronico"]);
  console.log("[chanchito-menu] inbound", { bodyKeys: Object.keys(req.body || {}), nombreLen: nombre.length, tieneCorreo: Boolean(correoRaw), dryRun });

  const norm = normalizeCorreoHablado(correoRaw);
  if (!norm.ok) {
    return res.status(400).json({ ok: false, error: "correo_invalido", mensaje: "El correo no es válido; pídele a la persona que lo repita despacio (un solo correo)." });
  }
  const correo = norm.correo;

  let pdf;
  try {
    pdf = fs.readFileSync(CHANCHITO_MENU_PDF_PATH);
  } catch (err) {
    console.error("[chanchito-menu] PDF no disponible", err?.message || err);
    return res.status(500).json({ ok: false, error: "pdf_no_disponible" });
  }

  if (dryRun) {
    return res.json({ ok: true, dry_run: true, enviado: false, correo, pdf: CHANCHITO_MENU_PDF_FILENAME, pdf_bytes: pdf.length, mensaje: `Prueba: el menú se enviaría a ${correo}` });
  }

  try {
    const transport = createTransport();
    const { subject, text, html } = buildChanchitoMenuEmail(nombre);
    const info = await transport.sendMail({
      from: CHANCHITO_MENU_FROM,
      to: correo,
      subject,
      text,
      html,
      attachments: [{ filename: CHANCHITO_MENU_PDF_FILENAME, content: pdf, contentType: "application/pdf" }],
    });
    console.log(`[chanchito-menu] enviado id=${info.messageId}`);
    if (CHANCHITO_MENU_COPY_EMAIL && CHANCHITO_MENU_COPY_EMAIL.toLowerCase() !== correo) {
      try {
        const c = buildChanchitoMenuCopyEmail({ nombre, correo });
        await transport.sendMail({ from: GENIO_NOTIFICACIONES_FROM, to: CHANCHITO_MENU_COPY_EMAIL, subject: c.subject, text: c.text, html: c.html });
      } catch (e) {
        console.error("[chanchito-menu] copia falló", e?.message || e);
      }
    }
    return res.json({ ok: true, mensaje: `Menú enviado a ${correo}` });
  } catch (err) {
    console.error("[chanchito-menu] SMTP", err?.message || err);
    return res.status(502).json({ ok: false, error: "No se pudo enviar el email", detail: err?.message || String(err) });
  }
});

// Power FM / Regina — registro de oyentes (ver powerfm.js). Antes del 404.
registerPowerFmRoutes(app, { checkSecret });

app.use((_req, res) => res.status(404).json({ ok: false, error: "No encontrado" }));


// Evita abrir el puerto al importar server.js desde tests
const isDirectRun = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isDirectRun) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`genio-lead-webhook on :${PORT}`);
  });
}

export {
  app,
  arniesExpressHorario,
  buildFincaZunaInfoEmail,
  buildTransmundoEmail,
  extractTransmundo,
  resolveTransmundoAgente,
  transmundoRouting,
  applyChanchitoPedidoFields,
  buildChanchitoMenuEmail,
  normalizeCorreoHablado,
  looksFake,
  looksFakePedido,
  validateRosso,
  applyRossoTipoRoute,
  buildRossoEmail,
  chanchitoTipoPedido,
  extractRosso,
  parseChanchitoPedido,
  parseManzanoPedido,
  parseArniesPedido,
  buildArniesPedidoEmail,
  buildArniesExpressPedidoEmail,
  arniesExpressFormatItems,
  rossoSucursal,
  buildArniesReservaEmail,
  applyDishPedidoFields,
  buildDishPedidoEmail,
  buildDishReservaEmail,
  applyArniesReservaFields,
  validateArniesReserva,
  arniesNormTipoServicio,
  arniesNormFormaPago,
  rossoTipoPedido,
};
