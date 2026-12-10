// ============================================================
// carga-auto.js — recarga semanal de Salesforce, sin /cargar manual
// ============================================================
//
// Por defecto: lunes a las 7:00 (hora Argentina), una vez por dia,
// antes del informe de planilla de las 8:00. Usa la misma carga que
// POST /cargar (recargarSesion en server.js).
//
// Variables (opcionales):
//   CARGA_AUTO=false        la apaga
//   CARGA_AUTO_DIAS=Mon     dias en ingles abreviado, separados por
//                           coma (ej. "Mon,Thu" para probarla hoy)
//   CARGA_AUTO_HORA=7       hora de inicio, 0-23
// ============================================================

import { ahoraAR } from "./planilla.js";

const MAX_INTENTOS = 3;

export function configCargaAuto(env = process.env) {
  const dias = String(env.CARGA_AUTO_DIAS || "Mon")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  const h = Number.parseInt(env.CARGA_AUTO_HORA, 10);
  return { dias, hora: h >= 0 && h <= 23 ? h : 7 };
}

export const debeCargar = (a, ultimoDia, cfg) =>
  cfg.dias.includes(a.dia) && a.hora === cfg.hora && a.fecha !== ultimoDia;

export function iniciarCargaAuto(recargarSesion, estado = {}) {
  if (process.env.CARGA_AUTO === "false") {
    console.log("Carga automatica: desactivada (CARGA_AUTO=false)");
    return;
  }
  const cfg = configCargaAuto();
  let ultimoDia = null;
  let intentos = 0;

  const tick = async () => {
    const a = ahoraAR();
    if (!debeCargar(a, ultimoDia, cfg)) return;
    ultimoDia = a.fecha; // evita arrancar dos cargas el mismo dia
    try {
      const r = await recargarSesion();
      estado.ultimaCargaAuto = new Date().toISOString();
      estado.resultado = "ok";
      intentos = 0;
      console.log(`Carga automatica (${a.fecha}): ${r?.leads?.length ?? 0} leads`);
    } catch (err) {
      intentos++;
      estado.resultado = `fallo: ${err.message}`.slice(0, 200);
      console.error(`Carga automatica: intento ${intentos}/${MAX_INTENTOS} fallo: ${err.message}`);
      if (intentos < MAX_INTENTOS) ultimoDia = null; // reintenta el proximo minuto
      else intentos = 0;
    }
  };

  setInterval(tick, 60 * 1000).unref();
  console.log(`Carga automatica: ${cfg.dias.join(",")} a las ${cfg.hora}:00 (hora Argentina)`);
}
