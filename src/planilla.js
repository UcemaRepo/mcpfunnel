// ============================================================
// planilla.js — leads de la planilla de Google vs. Salesforce
// ============================================================
//
// GET  /conciliacion/planilla?desde=AAAA-MM-DD&hasta=AAAA-MM-DD
// POST /conciliacion/planilla/enviar[?desde=&hasta=]
//
// Compara los leads de la pestaña "Landing General Grado" de la
// planilla carreras_grado contra los Formulario_web__c de
// Salesforce (consulta en vivo, todos los asesores) y lista los
// que no entraron.
//
// Cruce por persona, en este orden: DNI, mail, telefono (ultimos
// 8 digitos). Si cualquiera coincide, el lead entro.
//
// Envio automatico: lunes a las 8:00 (hora Argentina), con los
// leads de los 7 dias anteriores. Manda "Sin fallas" o el listado.
//
// Variables:
//   PLANILLA_CSV_URL       export CSV de la pestaña (default: la
//                          de carreras_grado, compartida por link)
//   RESEND_API_KEY, MAIL_FROM   obligatorias para el mail
//   PLANILLA_MAIL_TO       destinatarios separados por coma
//                          (default nrrosendi@ucema.edu.ar)
//   PLANILLA_INFORME=false apaga el envio automatico
// ============================================================

import { clienteSoql } from "./persona.js";

const CSV_DEFAULT =
  "https://docs.google.com/spreadsheets/d/1aBdEW5eDsyrJs4rx12KYUwXbSRnxtjTQkp3-IzMQ334/export?format=csv&gid=1489957361";

const TZ = "America/Argentina/Buenos_Aires";
const OFFSET_AR = "-03:00";
const DIA = 24 * 60 * 60 * 1000;
// Los leads recien llegados pueden tardar en entrar a Salesforce:
// no se revisan los de las ultimas 2 horas.
const MARGEN_MS = 2 * 60 * 60 * 1000;

// ------------------------------------------------------------
// Normalizacion
// ------------------------------------------------------------

const soloDigitos = (v) => String(v || "").replace(/\D/g, "");
export const normDni = (v) => {
  const d = soloDigitos(v).replace(/^0+/, "");
  return d.length >= 6 && d.length <= 9 ? d : null;
};
export const normMail = (v) => {
  const m = String(v || "")
    .trim()
    .toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m) ? m : null;
};
export const normTel = (v) => {
  const d = soloDigitos(v);
  return d.length >= 8 ? d.slice(-8) : null;
};

// CSV con comillas, comas y saltos de linea dentro de campos.
export function parsearCsv(texto) {
  const filas = [];
  let fila = [];
  let campo = "";
  let comillas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (comillas) {
      if (c === '"' && texto[i + 1] === '"') {
        campo += '"';
        i++;
      } else if (c === '"') comillas = false;
      else campo += c;
    } else if (c === '"') comillas = true;
    else if (c === ",") {
      fila.push(campo);
      campo = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && texto[i + 1] === "\n") i++;
      fila.push(campo);
      filas.push(fila);
      fila = [];
      campo = "";
    } else campo += c;
  }
  if (campo || fila.length) {
    fila.push(campo);
    filas.push(fila);
  }
  return filas;
}

// "2026-12-02 8:38:43" (hora Argentina) o "8/1/2022" (M/D/A).
export function fechaFila(texto) {
  const s = String(texto || "").trim();
  let m = s.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/,
  );
  if (m) {
    const [, a, mes, d, h = "0", mi = "0", se = "0"] = m;
    return new Date(
      `${a}-${mes}-${d}T${h.padStart(2, "0")}:${mi}:${se.padStart(2, "0")}${OFFSET_AR}`,
    );
  }
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) {
    const [, mes, d, a] = m;
    return new Date(
      `${a}-${mes.padStart(2, "0")}-${d.padStart(2, "0")}T00:00:00${OFFSET_AR}`,
    );
  }
  return null;
}

export function rangoFechas({ desde, hasta } = {}) {
  const valida = (f, nombre) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f))) {
      const e = new Error(`'${nombre}' no es valida: "${f}". Usar AAAA-MM-DD.`);
      e.status = 400;
      throw e;
    }
  };
  if (!desde) {
    const e = new Error("Falta 'desde' (AAAA-MM-DD).");
    e.status = 400;
    throw e;
  }
  valida(desde, "desde");
  if (hasta) valida(hasta, "hasta");
  const inicio = new Date(`${desde}T00:00:00${OFFSET_AR}`);
  const fin = hasta ? new Date(`${hasta}T23:59:59${OFFSET_AR}`) : new Date();
  if (inicio > fin) {
    const e = new Error("'desde' es posterior a 'hasta'.");
    e.status = 400;
    throw e;
  }
  return { inicio, fin };
}

// ------------------------------------------------------------
// Fuentes
// ------------------------------------------------------------

export async function leerPlanilla(rango) {
  const url = process.env.PLANILLA_CSV_URL || CSV_DEFAULT;
  const res = await fetch(url, { redirect: "follow" });
  const texto = await res.text();
  if (!res.ok || /^\s*<!DOCTYPE html/i.test(texto)) {
    throw new Error(
      `No se pudo leer la planilla (HTTP ${res.status}). Revisar que siga compartida por link.`,
    );
  }
  const [encabezado, ...filas] = parsearCsv(texto);
  const col = (nombre) =>
    encabezado.findIndex((h) => h.trim().toLowerCase() === nombre);
  const iFecha = col("date"),
    iNombre = col("nombre"),
    iApellido = col("apellido"),
    iMail = col("email"),
    iTel = col("telefono"),
    iDni = col("dni"),
    iCarrera = col("carrera");
  if (iFecha < 0) throw new Error("La planilla no tiene la columna 'Date'.");

  const tope = Math.min(rango.fin.getTime(), Date.now() - MARGEN_MS);
  return filas
    .map((f) => ({ f, fecha: fechaFila(f[iFecha]) }))
    .filter(
      ({ fecha }) => fecha && fecha >= rango.inicio && fecha.getTime() <= tope,
    )
    .map(({ f, fecha }) => ({
      fecha: fecha.toISOString(),
      nombre: (f[iNombre] || "").trim(),
      apellido: (f[iApellido] || "").trim(),
      carrera: (f[iCarrera] || "").trim(),
      dni: normDni(f[iDni]),
      mail: normMail(f[iMail]),
      tel: normTel(f[iTel]),
    }));
}

const fechaSoql = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

// Formularios de Salesforce desde 7 dias antes del rango (un lead
// puede haber entrado antes por otra via), de todos los asesores.
export async function leerSalesforce(rango) {
  const query = await clienteSoql();
  const desde = new Date(rango.inicio.getTime() - 7 * DIA);
  return query(`SELECT Id, N_mero_de_documento__c, Correo_electronico__c, Telefono__c
    FROM Formulario_web__c WHERE CreatedDate >= ${fechaSoql(desde)}`);
}

// ------------------------------------------------------------
// Comparacion (pura)
// ------------------------------------------------------------

export function conciliarPlanilla(filas, formularios) {
  const dnis = new Set(),
    mails = new Set(),
    tels = new Set();
  for (const r of formularios) {
    const d = normDni(r.N_mero_de_documento__c);
    if (d) dnis.add(d);
    const m = normMail(r.Correo_electronico__c);
    if (m) mails.add(m);
    const t = normTel(r.Telefono__c);
    if (t) tels.add(t);
  }
  const porMetodo = { dni: 0, mail: 0, telefono: 0 };
  const faltantes = [];
  for (const f of filas) {
    if (f.dni && dnis.has(f.dni)) porMetodo.dni++;
    else if (f.mail && mails.has(f.mail)) porMetodo.mail++;
    else if (f.tel && tels.has(f.tel)) porMetodo.telefono++;
    else faltantes.push(f);
  }
  return {
    totalPlanilla: filas.length,
    encontrados: filas.length - faltantes.length,
    noEncontrados: faltantes.length,
    porMetodo,
    estado: faltantes.length ? "CON_FALTANTES" : "SIN_FALLAS",
    faltantes,
  };
}

export async function compararPlanilla(params) {
  const rango = rangoFechas(params);
  const [filas, formularios] = await Promise.all([
    leerPlanilla(rango),
    leerSalesforce(rango),
  ]);
  return {
    desde: rango.inicio.toISOString(),
    hasta: rango.fin.toISOString(),
    formulariosSalesforce: formularios.length,
    ...conciliarPlanilla(filas, formularios),
  };
}

// ------------------------------------------------------------
// Mail
// ------------------------------------------------------------

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const fechaAR = (iso) =>
  new Intl.DateTimeFormat("es-AR", {
    timeZone: TZ,
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(iso));
const diaAR = (iso) =>
  new Intl.DateTimeFormat("es-AR", { timeZone: TZ, dateStyle: "short" }).format(
    new Date(iso),
  );

export function armarMail(r) {
  const periodo = `${diaAR(r.desde)} al ${diaAR(r.hasta)}`;
  if (!r.noEncontrados) {
    return {
      asunto: `Leads planilla vs. Salesforce ${periodo}: Sin fallas`,
      texto: `Sin fallas.\n\nLos ${r.totalPlanilla} leads de la planilla (${periodo}) están en Salesforce.`,
      html: `<p><b>Sin fallas.</b></p><p>Los ${r.totalPlanilla} leads de la planilla (${esc(periodo)}) están en Salesforce.</p>`,
    };
  }
  const lineas = r.faltantes.map((f) =>
    [
      fechaAR(f.fecha),
      `${f.nombre} ${f.apellido}`.trim(),
      f.carrera,
      f.dni ? `DNI ${f.dni}` : "sin DNI",
    ].join(" | "),
  );
  const filasHtml = r.faltantes
    .map(
      (f) =>
        `<tr><td>${esc(fechaAR(f.fecha))}</td><td>${esc(`${f.nombre} ${f.apellido}`.trim())}</td><td>${esc(f.carrera)}</td><td>${esc(f.dni || "sin DNI")}</td></tr>`,
    )
    .join("");
  return {
    asunto: `Leads planilla vs. Salesforce ${periodo}: ${r.noEncontrados} sin entrar`,
    texto:
      `${r.noEncontrados} de ${r.totalPlanilla} leads de la planilla (${periodo}) no están en Salesforce ` +
      `(se buscó por DNI, mail y teléfono).\n\n${lineas.join("\n")}`,
    html:
      `<p><b>${r.noEncontrados}</b> de ${r.totalPlanilla} leads de la planilla (${esc(periodo)}) no están en Salesforce ` +
      `(se buscó por DNI, mail y teléfono).</p>` +
      `<table border="1" cellpadding="4" cellspacing="0"><tr><th>Fecha</th><th>Nombre</th><th>Carrera</th><th>DNI</th></tr>${filasHtml}</table>`,
  };
}

const destinatarios = () =>
  (process.env.PLANILLA_MAIL_TO || "nrrosendi@ucema.edu.ar")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export async function enviarMail({ asunto, texto, html }) {
  const faltan = ["RESEND_API_KEY", "MAIL_FROM"].filter((k) => !process.env[k]);
  if (faltan.length) {
    const e = new Error(`Faltan variables de entorno: ${faltan.join(", ")}`);
    e.status = 400;
    throw e;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: process.env.MAIL_FROM,
      to: destinatarios(),
      subject: asunto,
      text: texto,
      html,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(
      `Resend ${res.status}: ${data.message || JSON.stringify(data)}`.slice(
        0,
        300,
      ),
    );
  return data.id;
}

// Semana anterior: de 7 dias antes a ayer (hora Argentina).
function semanaAnterior(ahora = new Date()) {
  const hoy = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(ahora);
  const base = new Date(`${hoy}T12:00:00${OFFSET_AR}`).getTime();
  const dia = (n) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(
      new Date(base - n * DIA),
    );
  return { desde: dia(7), hasta: dia(1) };
}

export async function enviarInformePlanilla(params) {
  const r = await compararPlanilla(params?.desde ? params : semanaAnterior());
  const idMail = await enviarMail(armarMail(r));
  return {
    idMail,
    destinatarios: destinatarios().length,
    ...r,
    faltantes: undefined,
  };
}

// ------------------------------------------------------------
// Envio automatico: lunes 8:00 hora Argentina, una vez por dia
// ------------------------------------------------------------

export function ahoraAR(fecha = new Date()) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(fecha);
  const g = (t) => p.find((x) => x.type === t)?.value;
  return {
    fecha: `${g("year")}-${g("month")}-${g("day")}`,
    dia: g("weekday"),
    hora: Number(g("hour")),
  };
}

export const debeEnviar = (a, ultimoDia) =>
  a.dia === "Mon" && a.hora === 8 && a.fecha !== ultimoDia;

export function iniciarInformePlanilla() {
  if (process.env.PLANILLA_INFORME === "false") return;
  let ultimoDia = null;
  let intentos = 0;
  const tick = async () => {
    const a = ahoraAR();
    if (!debeEnviar(a, ultimoDia)) return;
    try {
      const r = await enviarInformePlanilla();
      ultimoDia = a.fecha;
      intentos = 0;
      console.log(
        `Informe planilla enviado (${a.fecha}): ${r.estado}, ${r.noEncontrados} sin entrar`,
      );
    } catch (err) {
      intentos++;
      console.error(
        `Informe planilla: intento ${intentos}/3 fallo: ${err.message}`,
      );
      if (intentos >= 3) {
        ultimoDia = a.fecha;
        intentos = 0;
      }
    }
  };
  setInterval(tick, 60 * 1000).unref();
  console.log("Informe planilla: lunes a las 8:00 (hora Argentina)");
}

// ------------------------------------------------------------
// Rutas
// ------------------------------------------------------------

// Antes de conciliar recarga la sesion de Salesforce (datos por
// asesor al dia). Espera hasta 90 s: si tarda mas, responde igual y
// la carga sigue en segundo plano.
const ESPERA_CARGA_MS = 90 * 1000;

async function recargarConTope(recargarSesion) {
  if (!recargarSesion) return { estado: "no_disponible" };
  const carga = recargarSesion().then(
    () => "completa",
    (e) => `fallo: ${e.message}`
  );
  const tope = new Promise((r) =>
    setTimeout(() => r("en_curso"), ESPERA_CARGA_MS).unref()
  );
  return { estado: await Promise.race([carga, tope]) };
}

// Leads de la sesion creados en el rango, por asesor.
export function porAsesor(sesion, desde, hasta) {
  const ini = Date.parse(desde);
  const fin = Date.parse(hasta);
  const out = {};
  for (const l of sesion?.leads || []) {
    const t = Date.parse(l.createdDate);
    if (!(t >= ini && t <= fin)) continue;
    const a = l.asesor || "sin_asesor";
    out[a] = (out[a] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
}

export function montarPlanilla(app, auth, { recargarSesion, getSesionActual } = {}) {
  const responderError = (res, err) => {
    console.error("Error /conciliacion/planilla:", err.message);
    res.status(err.status || 500).json({ ok: false, error: err.message });
  };

  app.get("/conciliacion/planilla", auth, async (req, res) => {
    try {
      const recargar = String(req.query.recargar ?? "true") !== "false";
      const [carga, r] = await Promise.all([
        recargar ? recargarConTope(recargarSesion) : { estado: "omitida" },
        compararPlanilla(req.query),
      ]);
      const detalle = String(req.query.incluirDetalle ?? "true") !== "false";
      const sesion = getSesionActual?.();
      res.json({
        ok: true,
        cargaSalesforce: carga.estado,
        leadsPorAsesor: sesion ? porAsesor(sesion, r.desde, r.hasta) : null,
        ...r,
        faltantes: detalle ? r.faltantes : undefined,
      });
    } catch (err) {
      responderError(res, err);
    }
  });

  app.post("/conciliacion/planilla/enviar", auth, async (req, res) => {
    try {
      res.json({ ok: true, ...(await enviarInformePlanilla(req.query)) });
    } catch (err) {
      responderError(res, err);
    }
  });
}
