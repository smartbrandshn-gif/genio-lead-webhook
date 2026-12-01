process.env.GENIO_NO_LISTEN = "1";
import assert from "node:assert/strict";
import { buildRossoEmail, extractRosso, validateRosso, rossoSucursal, parseArniesPedido, arniesExpressFormatItems } from "../server.js";

let failed = 0;
const check = (name, fn) => { try { fn(); console.log(`ok  ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}`); console.error(e?.stack || e); } };
const req = (body) => ({ body, query: {}, get: () => "", params: {} });

check("rossoSucursal: Express va antes que Arnie's y Arnie's sigue igual", () => {
  for (const v of ["ArniesExpress", "Arnies Express", "arnies-express", "Arnie's Express", "arnies_express"]) assert.equal(rossoSucursal(v), "ArniesExpress", v);
  for (const v of ["Arnies", "Arnie's", "arnies", "ARNIES"]) assert.equal(rossoSucursal(v), "Arnies", v);
  assert.equal(rossoSucursal("Dish"), "Dish");
});

const base = { sucursal: "ArniesExpress", tipo: "pedido", nombre: "Ana López", telefono: "99998888", telefono_confirmado: true, tipo_servicio: "Recoger", forma_pago: "efectivo", hora_estimada: "1:30 P.M.", pedido: "Recoger: 1 Plato de prueba — 100 lempiras\n- Comentario de cocina: sin cebolla", total: 100 };

check("pedido Express valido sin tipo_pedido", () => {
  const p = extractRosso(req(base));
  assert.equal(validateRosso(p), "");
  assert.equal(p.tipo_pedido, "Para recoger");
});

check("reserva Express se rechaza", () => {
  const p = extractRosso(req({ ...base, tipo: "reserva", reserva_personas: 4, reserva_fecha: "x", reserva_hora: "y", tipo_evento: "z" }));
  assert.match(validateRosso(p), /solo toma pedidos para recoger/);
  const q = extractRosso(req({ ...base, tipo: "ambos" }));
  assert.match(validateRosso(q), /solo toma pedidos/);
});

check("correo Express: asunto, RTN, total; sin Tipo, Forma de pago ni Hora del pedido", () => {
  const p = extractRosso(req({ ...base, tipo_servicio: "comer en el restaurante", rtn_numero: "08011999123456", rtn_nombre: "Empresa X" }));
  validateRosso(p);
  const email = buildRossoEmail(p);
  assert.equal(email.subject, "Nuevo pedido - Ana López");
  assert.doesNotMatch(email.text, /Comer en el restaurante/);
  assert.doesNotMatch(email.text, /^Tipo:/m);
  assert.doesNotMatch(email.text, /Forma de pago/);
  assert.doesNotMatch(email.text, /Hora del pedido/);
  assert.doesNotMatch(email.html, /Forma de pago/);
  assert.doesNotMatch(email.html, /Hora del pedido/);
  assert.doesNotMatch(email.html, />Tipo</);
  assert.match(email.text, /Total: 100 lempiras/);
  assert.match(email.text, /Teléfono: 9999-8888/);
  assert.match(email.text, /Nombre del RTN: Empresa X/);
  assert.match(email.text, /Número de RTN: 08011999123456/);
  assert.match(email.text, /Comentario de cocina: sin cebolla/);
  assert.match(email.text, /Fecha \(America\/Guatemala\)/);
});

check("correo Express: sin RTN y modificacion (sin hora en el correo)", () => {
  const e1 = buildRossoEmail(extractRosso(req({ ...base, hora_estimada: "" })));
  assert.match(e1.text, /RTN: No solicitó RTN/);
  assert.doesNotMatch(e1.text, /Hora del pedido/);
  assert.doesNotMatch(e1.html, /Hora del pedido/);
  const e2 = buildRossoEmail(extractRosso(req({ ...base, comentario_cliente: "MODIFICACIÓN DE PEDIDO: quitar la bebida", pedido: "MODIFICACIÓN", total: 0 })));
  assert.equal(e2.subject, "MODIFICACIÓN DE PEDIDO: Ana López");
});

check("Arnie's sigue con su propio correo (sin Express, sin Hora del pedido)", () => {
  const p = extractRosso(req({ ...base, sucursal: "Arnies" }));
  assert.equal(p.sucursal, "Arnies");
  const email = buildRossoEmail(p);
  assert.equal(email.subject, "Nuevo pedido - Ana López");
  assert.doesNotMatch(email.text, /Express/);
  assert.doesNotMatch(email.text, /Hora del pedido/);
});

check("correo Express: plato en su línea y modificadores como viñetas (término, salsa, extra huevo, refresco)", () => {
  const pedido = "Recoger:\nLomito Arnie's, término tres cuartos\nrefresco 7 Up agrandado\nBuffalo Wings, salsa búfalo\nrefresco Pepsi\nMollete con Chorizo\nExtra huevo\n- Comentario de cocina: Sin cebolla";
  const e = buildRossoEmail(extractRosso(req({ ...base, pedido, total: 400 })));
  const detalle = e.text.split("Detalle:\n")[1].split("\nTotal:")[0].split("\n");
  assert.deepEqual(detalle, ["Lomito Arnie's", "• término tres cuartos", "refresco", "• 7 Up agrandado", "Buffalo Wings", "• salsa búfalo", "refresco", "• Pepsi", "Mollete con Chorizo", "• extra huevo", "• Comentario de cocina: Sin cebolla"]);
  assert.doesNotMatch(e.html, /Lomito Arnie&#39;s, término|Lomito Arnie's, término/);
  assert.match(e.html, /• término tres cuartos/);
});

check("Arnie's (no Express) no cambia: sigue con el texto en línea", () => {
  const e = buildRossoEmail(extractRosso(req({ ...base, sucursal: "Arnies", pedido: "Para llevar:\nLomito, término tres cuartos\nrefresco 7 Up" })));
  assert.match(e.text, /Lomito, término tres cuartos/);
  assert.match(e.text, /refresco 7 Up/);
});

check("correo Express: variantes de salsa (en/con/raya/línea siguiente/nombre solo) quedan como viñeta", () => {
  const fmt = (pedido) => arniesExpressFormatItems(parseArniesPedido(pedido).items);
  const wings = (pedido) => {
    const items = fmt(pedido);
    assert.equal(items[0].replace(/^\d+\s+/, ""), "Buffalo Wings");
    assert.equal(items[1], "• salsa búfalo");
  };
  wings("Recoger:\nBuffalo Wings, salsa búfalo");
  wings("Recoger:\nBuffalo Wings, salsa bufalo");
  wings("Recoger:\nBuffalo Wings, búfalo");
  wings("Recoger:\nBuffalo Wings, salsa: búfalo");
  wings("Recoger:\nBuffalo Wings (salsa búfalo)");
  wings("Recoger:\nBuffalo Wings salsa búfalo");
  wings("Recoger:\nBuffalo Wings\nsalsa búfalo");
  wings("Recoger:\nBuffalo Wings\nbúfalo");
  wings("Recoger:\nBuffalo Wings\n• salsa búfalo");
  wings("Recoger:\nBuffalo Wings bañadas en búfalo");
  assert.deepEqual(fmt("Recoger:\nBuffalo Wings en barbacoa"), ["Buffalo Wings", "• salsa barbacoa"]);
  assert.deepEqual(fmt("Recoger:\nBuffalo Wings en salsa barbacoa"), ["Buffalo Wings", "• salsa barbacoa"]);
  assert.deepEqual(fmt("Recoger:\nBuffalo Wings\nbarbacoa"), ["Buffalo Wings", "• salsa barbacoa"]);
  for (const pedido of [
    "Recoger:\nBoneless Buffalo - salsa honey mustard",
    "Recoger:\nBoneless Buffalo — salsa honey mustard",
    "Recoger:\nBoneless Buffalo – salsa honey mustard",
    "Recoger:\nBoneless Buffalo con honey mustard",
    "Recoger:\nBoneless Buffalo con salsa honey mustard",
    "Recoger:\nBoneless Buffalo salsa honey mustard",
    "Recoger:\nBoneless Buffalo en salsa honey mustard",
    "Recoger:\nBoneless Buffalo\nhoney mustard",
    "Recoger:\nBoneless Buffalo\nsalsa honey mustard",
  ]) {
    const items = fmt(pedido);
    assert.equal(items[0], "Boneless Buffalo", pedido);
    assert.equal(items[1], "• salsa honey mustard", pedido);
    assert.equal(items.length, 2, pedido);
  }
  // «Boneless Buffalo» no se parte: Buffalo del nombre no es la salsa
  assert.deepEqual(fmt("Recoger:\nBoneless Buffalo"), ["Boneless Buffalo"]);
  assert.deepEqual(fmt("Recoger:\n1 Boneless Buffalo — 185 lempiras"), ["1 Boneless Buffalo — 185 lempiras"]);
  assert.deepEqual(fmt("Recoger:\nBoneless Buffalo en salsa honey mustard — 185 lempiras"), ["Boneless Buffalo — 185 lempiras", "• salsa honey mustard"]);
  assert.deepEqual(fmt("Recoger:\n2 Buffalo Wings en honey mustard\nrefresco Pepsi"), ["2 Buffalo Wings", "• salsa honey mustard", "refresco", "• Pepsi"]);
  const e = buildRossoEmail(extractRosso(req({
    ...base,
    pedido: "Recoger:\nBuffalo Wings, salsa búfalo\nrefresco Pepsi\nBoneless Buffalo - salsa honey mustard\nrefresco 7 Up",
    total: 415,
  })));
  const detalle = e.text.split("Detalle:\n")[1].split("\nTotal:")[0].split("\n");
  assert.deepEqual(detalle, ["Buffalo Wings", "• salsa búfalo", "refresco", "• Pepsi", "Boneless Buffalo", "• salsa honey mustard", "refresco", "• 7 Up"]);
  assert.match(e.html, /• salsa búfalo/);
  assert.match(e.html, /• salsa honey mustard/);
  assert.doesNotMatch(e.html, /Buffalo Wings, salsa|Boneless Buffalo - salsa|Boneless Buffalo — salsa/);
});


if (failed) { console.error(`${failed} test(s) fallaron`); process.exit(1); }
console.log("arnies-express: todo ok");
