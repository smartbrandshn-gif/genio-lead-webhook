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

check("correo Express: viñetas — plato en negrita y modificadores debajo en gris (término, salsa, extra huevo, refresco)", () => {
  const pedido = "Recoger:\nLomito Arnie's, término tres cuartos\nrefresco 7 Up agrandado\nBuffalo Wings, salsa búfalo\nrefresco Pepsi\nMollete con Chorizo\nExtra huevo\n- Comentario de cocina: Sin cebolla";
  const e = buildRossoEmail(extractRosso(req({ ...base, pedido, total: 400 })));
  const detalle = e.text.split("Detalle:\n")[1].split("\nTotal:")[0].split("\n");
  assert.deepEqual(detalle, ["• Lomito Arnie's", "   Término: tres cuartos · Refresco: 7 Up agrandado", "• Buffalo Wings", "   Salsa búfalo · Refresco: Pepsi", "• Mollete con Chorizo", "   Extra huevo · Comentario de cocina: Sin cebolla"]);
  assert.doesNotMatch(e.html, /Lomito Arnie&#39;s, término|Lomito Arnie's, término/);
  assert.match(e.html, /Término: tres cuartos · Refresco: 7 Up agrandado/);
});

check("Arnie's (no Express) no cambia: sigue con el texto en línea", () => {
  const e = buildRossoEmail(extractRosso(req({ ...base, sucursal: "Arnies", pedido: "Para llevar:\nLomito, término tres cuartos\nrefresco 7 Up" })));
  assert.match(e.text, /Lomito, término tres cuartos/);
  assert.match(e.text, /refresco 7 Up/);
});

check("correo Express: variantes de salsa (en/con/raya/línea siguiente/nombre solo) quedan como detalle gris bajo el plato", () => {
  const fmt = (pedido) => buildRossoEmail(extractRosso(req({ ...base, pedido }))).text.split("Detalle:\n")[1].split("\nTotal:")[0].split("\n");
  const wings = (pedido) => {
    const items = fmt(pedido);
    assert.equal(items[0].replace(/^• (?:\d+\s+)?/, ""), "Buffalo Wings");
    assert.equal(items[1], "   Salsa búfalo");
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
  assert.deepEqual(fmt("Recoger:\nBuffalo Wings en barbacoa"), ["• Buffalo Wings", "   Salsa barbacoa"]);
  assert.deepEqual(fmt("Recoger:\nBuffalo Wings en salsa barbacoa"), ["• Buffalo Wings", "   Salsa barbacoa"]);
  assert.deepEqual(fmt("Recoger:\nBuffalo Wings\nbarbacoa"), ["• Buffalo Wings", "   Salsa barbacoa"]);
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
    assert.equal(items[0], "• Boneless Buffalo", pedido);
    assert.equal(items[1], "   Salsa honey mustard", pedido);
    assert.equal(items.length, 2, pedido);
  }
  // «Boneless Buffalo» no se parte: Buffalo del nombre no es la salsa
  assert.deepEqual(fmt("Recoger:\nBoneless Buffalo"), ["• Boneless Buffalo"]);
  assert.deepEqual(fmt("Recoger:\n1 Boneless Buffalo — 185 lempiras"), ["• 1 Boneless Buffalo — 185 lempiras"]);
  assert.deepEqual(fmt("Recoger:\nBoneless Buffalo en salsa honey mustard — 185 lempiras"), ["• Boneless Buffalo — 185 lempiras", "   Salsa honey mustard"]);
  assert.deepEqual(fmt("Recoger:\n2 Buffalo Wings en honey mustard\nrefresco Pepsi"), ["• 2 Buffalo Wings", "   Salsa honey mustard · Refresco: Pepsi"]);
  const e = buildRossoEmail(extractRosso(req({
    ...base,
    pedido: "Recoger:\nBuffalo Wings, salsa búfalo\nrefresco Pepsi\nBoneless Buffalo - salsa honey mustard\nrefresco 7 Up",
    total: 415,
  })));
  const detalle = e.text.split("Detalle:\n")[1].split("\nTotal:")[0].split("\n");
  assert.deepEqual(detalle, ["• Buffalo Wings", "   Salsa búfalo · Refresco: Pepsi", "• Boneless Buffalo", "   Salsa honey mustard · Refresco: 7 Up"]);
  assert.match(e.html, /Salsa búfalo · Refresco: Pepsi/);
  assert.match(e.html, /Salsa honey mustard · Refresco: 7 Up/);
  assert.doesNotMatch(e.html, /Buffalo Wings, salsa|Boneless Buffalo - salsa|Boneless Buffalo — salsa/);
});


check("correo Express: pedido real del 9 dic (modificadores en la misma línea con «con refresco» / «en salsa») en viñetas", () => {
  const pedido = "Recoger: Chicken Fingers con refresco 7 Up.\nBoneless Buffalo en salsa honey mustard con refresco Pepsi.";
  const e = buildRossoEmail(extractRosso(req({ ...base, nombre: "Daniel Sarmiento", telefono: "95660886", pedido, total: 385 })));
  const detalle = e.text.split("Detalle:\n")[1].split("\nTotal:")[0].split("\n");
  assert.deepEqual(detalle, ["• Chicken Fingers", "   Refresco: 7 Up", "• Boneless Buffalo", "   Salsa honey mustard · Refresco: Pepsi"]);
  assert.match(e.html, /&#8226;<\/td>/);
  assert.match(e.html, /font-size:12px;line-height:17px;color:#6b7280;[^"]*">Refresco: 7 Up<\/div>/);
  assert.match(e.html, /Salsa honey mustard · Refresco: Pepsi/);
  assert.doesNotMatch(e.html, /Chicken Fingers con refresco|honey mustard con refresco/);
  // resto del correo igual
  assert.match(e.html, /Detalle del pedido/);
  assert.match(e.html, />Total<\/td>/);
  assert.match(e.html, /385 lempiras/);
  assert.match(e.html, /No solicitó RTN/);
  assert.match(e.html, /Notificación automática · Genio/);
});

check("correo Express: pedido como lista (array) o separado por comas / «y»", () => {
  const det = (pedido) => buildRossoEmail(extractRosso(req({ ...base, pedido }))).text.split("Detalle:\n")[1].split("\nTotal:")[0].split("\n");
  assert.deepEqual(det(["1 Chicken Fingers con refresco 7 Up", "1 Boneless Buffalo, salsa honey mustard, refresco Pepsi"]), ["• 1 Chicken Fingers", "   Refresco: 7 Up", "• 1 Boneless Buffalo", "   Salsa honey mustard · Refresco: Pepsi"]);
  assert.deepEqual(det("Recoger: 1 Desayuno Típico, 1 Burritas Arnie's"), ["• 1 Desayuno Típico", "• 1 Burritas Arnie's"]);
  assert.deepEqual(det("Recoger: 2 Chicken Fingers con refresco 7 Up y 1 Boneless Buffalo en salsa honey mustard con refresco Pepsi"), ["• 2 Chicken Fingers", "   Refresco: 7 Up", "• 1 Boneless Buffalo", "   Salsa honey mustard · Refresco: Pepsi"]);
  // nombres con «con» no se parten
  assert.deepEqual(det("Recoger:\nHamburguesa con Queso con refresco Té frío\nMollete con Chorizo con extra huevo"), ["• Hamburguesa con Queso", "   Refresco: Té frío", "• Mollete con Chorizo", "   Extra huevo"]);
  // bebidas solas
  assert.deepEqual(det("Recoger:\nrefresco Jamaica\nrefresco Pepsi normal agrandado\nAgua embotellada Zen 500 ml"), ["• Refresco Jamaica", "• Refresco Pepsi normal agrandado", "• Agua embotellada Zen 500 ml"]);
});

check("correo Express: «Hora para recoger» NO aparece si es «Lo antes posible», vacía o sin hora", () => {
  for (const hora_estimada of [undefined, "", "Lo antes posible", "lo antes posible.", "ASAP", "No indicada", "N/A", "Ninguna", "No"]) {
    const e = buildRossoEmail(extractRosso(req({ ...base, hora_estimada })));
    assert.doesNotMatch(e.text, /Hora para recoger/, String(hora_estimada));
    assert.doesNotMatch(e.html, /Hora para recoger/, String(hora_estimada));
    // sin hora específica el detalle en viñetas sigue igual
    assert.match(e.text, /1 Plato de prueba/);
  }
});

check("correo Express: «Hora para recoger» aparece con hora específica (texto y HTML, arriba del detalle)", () => {
  for (const hora_estimada of ["6:00 P.M.", "1:30 P.M."]) {
    const e = buildRossoEmail(extractRosso(req({ ...base, hora_estimada })));
    assert.match(e.text, new RegExp(`PEDIDO\\nHora para recoger: ${hora_estimada.replace(/\./g, "\\.")}\\nDetalle:`), hora_estimada);
    assert.ok(e.html.includes(`>Hora para recoger</td>`), hora_estimada);
    assert.ok(e.html.includes(`>${hora_estimada}</td>`), hora_estimada);
    assert.ok(e.html.indexOf("Hora para recoger") < e.html.indexOf("Detalle del pedido"), hora_estimada);
  }
  // hora_recogida como respaldo
  const e2 = buildRossoEmail(extractRosso(req({ ...base, hora_estimada: "", hora_recogida: "7:15 P.M." })));
  assert.match(e2.text, /Hora para recoger: 7:15 P\.M\./);
  assert.match(e2.html, /Hora para recoger/);
});

check("otros restaurantes no muestran «Hora para recoger» de Express", () => {
  for (const sucursal of ["Arnies", "Dish"]) {
    const e = buildRossoEmail(extractRosso(req({ ...base, sucursal, hora_estimada: "6:00 P.M.", tipo_pedido: "recoger" })));
    assert.doesNotMatch(e.text, /Hora para recoger/, sucursal);
    assert.doesNotMatch(e.html, /Hora para recoger/, sucursal);
  }
});

if (failed) { console.error(`${failed} test(s) fallaron`); process.exit(1); }
console.log("arnies-express: todo ok");
