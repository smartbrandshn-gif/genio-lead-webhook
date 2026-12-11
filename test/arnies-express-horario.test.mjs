import assert from "node:assert/strict";
process.env.LEAD_WEBHOOK_SECRET = "test-secret";
process.env.SMTP_USER = "";
const { app, arniesExpressHorario } = await import("../server.js");

// Honduras = UTC-6 todo el año. 2026-12-07 lunes … 2026-12-13 domingo.
const hn = (ymd, hhmm) => new Date(`${ymd}T${hhmm}:00-06:00`);
const LUN = "2026-12-07", VIE = "2026-12-11", SAB = "2026-12-12", DOM = "2026-12-13";

assert.equal(arniesExpressHorario(hn(LUN, "09:00")).dia_semana, "lunes");
assert.equal(arniesExpressHorario(hn(VIE, "09:00")).dia_semana, "viernes");
assert.equal(arniesExpressHorario(hn(SAB, "09:00")).dia_semana, "sábado");
assert.equal(arniesExpressHorario(hn(DOM, "09:00")).dia_semana, "domingo");

// Desayunos L–V
for (const d of [LUN, "2026-12-08", "2026-12-09", "2026-12-10", VIE]) {
  assert.equal(arniesExpressHorario(hn(d, "07:59")).desayunos_disponibles, false, `${d} 07:59`);
  assert.equal(arniesExpressHorario(hn(d, "08:00")).desayunos_disponibles, true, `${d} 08:00`);
  assert.equal(arniesExpressHorario(hn(d, "10:30")).desayunos_disponibles, true, `${d} 10:30`);
  assert.equal(arniesExpressHorario(hn(d, "10:31")).desayunos_disponibles, false, `${d} 10:31`);
  assert.equal(arniesExpressHorario(hn(d, "16:34")).desayunos_disponibles, false, `${d} 16:34`);
}
for (const d of [SAB, DOM]) {
  assert.equal(arniesExpressHorario(hn(d, "09:00")).desayunos_disponibles, false, `${d} 09:00`);
  assert.equal(arniesExpressHorario(hn(d, "11:30")).desayunos_disponibles, false, `${d} 11:30`);
}

// Mensajes y formato de hora
const tarde = arniesExpressHorario(hn(VIE, "16:35"));
assert.equal(tarde.hora_actual_honduras, "4:35 P.M.");
assert.equal(tarde.desayunos_disponibles, false);
assert.equal(tarde.mensaje_desayunos, "NO disponibles ahora. El desayuno es solo de lunes a viernes, de ocho a diez y media de la mañana; después de las diez y media ya no se vende desayuno.");
assert.equal(tarde.horario_desayunos, "Lunes a viernes de 8:00 A.M. a 10:30 A.M.");
assert.equal(tarde.horario_general, "Lunes a viernes de 8:00 A.M. a 8:00 P.M.; sábado y domingo de 11:00 A.M. a 7:30 P.M.");
assert.equal(tarde.ok, true);
assert.equal(arniesExpressHorario(hn(VIE, "09:05")).mensaje_desayunos, "Desayunos disponibles ahora.");
assert.equal(arniesExpressHorario(hn(VIE, "00:00")).hora_actual_honduras, "12:00 A.M.");
assert.equal(arniesExpressHorario(hn(VIE, "12:00")).hora_actual_honduras, "12:00 P.M.");
// Medianoche UTC = 6:00 P.M. del día anterior en Honduras
assert.equal(arniesExpressHorario(new Date("2026-12-12T00:00:00Z")).dia_semana, "viernes");
assert.equal(arniesExpressHorario(new Date("2026-12-12T06:00:00Z")).hora_actual_honduras, "12:00 A.M.");
assert.equal(arniesExpressHorario(new Date("2026-12-12T06:00:00Z")).dia_semana, "sábado");

// restaurante_abierto bordes L–V 8:00–20:00
assert.equal(arniesExpressHorario(hn(LUN, "07:59")).restaurante_abierto, false);
assert.equal(arniesExpressHorario(hn(LUN, "08:00")).restaurante_abierto, true);
assert.equal(arniesExpressHorario(hn(VIE, "20:00")).restaurante_abierto, true);
assert.equal(arniesExpressHorario(hn(VIE, "20:01")).restaurante_abierto, false);
// S–D 11:00–19:30
for (const d of [SAB, DOM]) {
  assert.equal(arniesExpressHorario(hn(d, "10:59")).restaurante_abierto, false, `${d} 10:59`);
  assert.equal(arniesExpressHorario(hn(d, "11:00")).restaurante_abierto, true, `${d} 11:00`);
  assert.equal(arniesExpressHorario(hn(d, "19:30")).restaurante_abierto, true, `${d} 19:30`);
  assert.equal(arniesExpressHorario(hn(d, "19:31")).restaurante_abierto, false, `${d} 19:31`);
  assert.equal(arniesExpressHorario(hn(d, "20:00")).restaurante_abierto, false, `${d} 20:00`);
}

// HTTP: misma autenticación que /webhooks/calcular-total
const srv = app.listen(0);
const base = `http://127.0.0.1:${srv.address().port}/webhooks/horario-arnies-express`;
const post = (body, secret, raw) => fetch(base, { method: "POST", headers: { "content-type": "application/json", ...(secret ? { "X-Lead-Secret": secret } : {}) }, body: raw ? body : JSON.stringify(body) });
try {
  assert.equal((await post({})).status, 401);
  assert.equal((await post({}, "malo")).status, 401);
  let r = await post({}, "test-secret");
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.ok, true);
  for (const k of ["dia_semana", "hora_actual_honduras", "restaurante_abierto", "desayunos_disponibles", "mensaje_desayunos", "horario_desayunos", "horario_general"]) assert.ok(k in j, k);
  r = await post(undefined, "test-secret", true); assert.equal(r.status, 200);
  r = await post({ cualquiera: "x" }, "test-secret"); assert.equal(r.status, 200); assert.equal((await r.json()).ok, true);
  console.log("arnies-express-horario OK");
} finally { srv.close(); }
