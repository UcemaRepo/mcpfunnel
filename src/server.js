// ============================================================
// server.js
// Backend principal — Salesforce + Gemini + Funnel
// ============================================================

import "dotenv/config";
import express from "express";
import cors from "cors";

import {
  cargarLeads,
  buscarAdmitidos,
  resumirAdmitidosCapitas,
  normalizarTermino,
  terminosCompatibles,
  traerFormulariosSalesforce,
} from "./salesforce.js";

import {
  contarEmbudo,
  tasas,
  coincideEstado,
  normalizar,
  maskTel,
} from "./transform.js";

import { montarMcp } from "./mcp.js";
import { montarPaneles } from "./paneles.js";
import { montarAgregados } from "./agregados.js";
import { aplicarFiltrosExtra } from "./atribucion.js";
import { montarPersona } from "./persona.js";
import { montarSinMatch } from "./sin-match.js";
import { montarErroresMensajeria } from "./errores-mensajeria.js";
import { admitidosPorMes } from "./admitidos-por-mes.js";
import { iniciarKeepAlive } from "./keepalive.js";
import { montarPlanilla, iniciarInformePlanilla } from "./planilla.js";
import { iniciarCargaAuto, configCargaAuto } from "./carga-auto.js";
import { montarConciliacion } from "./conciliacion.js";

const app = express();

// ============================================================
// SEGURIDAD
// ============================================================
//
// Este servicio expone datos personales de aspirantes, muchos
// de ellos menores de edad. Sin autenticacion, cualquiera con
// la URL de Render puede descargarlos enteros.
//
// Dos capas:
//
//   1. CORS restringido a origenes conocidos (ORIGENES_PERMITIDOS).
//      origin:true reflejaba CUALQUIER origen, lo que permitia
//      que cualquier web llamara a esta API desde el navegador.
//
//   2. Token obligatorio en TODA ruta salvo /health.
// ============================================================

const ORIGENES_PERMITIDOS =
  (process.env.ORIGENES_PERMITIDOS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

app.use(
  cors({
    origin(origin, cb) {
      // Sin header Origin (curl, server-to-server, MCP): se permite.
      // La proteccion real la da el token, no el CORS.
      if (!origin) return cb(null, true);

      if (
        ORIGENES_PERMITIDOS.length === 0 ||
        ORIGENES_PERMITIDOS.includes(origin)
      ) {
        return cb(null, true);
      }

      return cb(
        new Error("Origen no permitido: " + origin)
      );
    },
    credentials: true,
  })
);


// ------------------------------------------------------------
// auth — token obligatorio
// ------------------------------------------------------------
//
// Acepta el token de dos formas:
//
//   Authorization: Bearer <token>   (curl, scripts)
//   ?k=<token>                      (conectores de Claude, que
//                                    no permiten headers propios)
//
// Responde 404 y no 401 a proposito: un 401 hace que los
// clientes MCP intenten un flujo OAuth que este servidor no
// implementa. Un 404 simplemente no revela que la ruta existe.
//
// Si MCP_TOKEN no esta definido, NADA pasa el filtro. Es
// deliberado: preferimos que el servicio no funcione a que
// quede abierto por una variable de entorno faltante.
// ------------------------------------------------------------

function auth(req, res, next) {
  const esperado = process.env.MCP_TOKEN;

  if (!esperado) {
    console.error(
      "MCP_TOKEN no esta definido: se rechazan todos los requests."
    );
    return res.status(404).end();
  }

  const recibido =
    req.query.k ||
    (req.headers.authorization || "")
      .replace(/^Bearer\s+/i, "");

  if (recibido !== esperado) {
    return res.status(404).end();
  }

  next();
}

app.use(
  express.json({
    limit: "10mb",
  })
);

// ============================================================
// Estado en memoria
// ============================================================

let sesion = null;

let ultimaCarga = null;

let cargaEnProceso = false;

// ============================================================
// Helpers
// ============================================================

function ok(res, data) {
  return res.json({
    ok: true,
    ...data,
  });
}

function errorResponse(
  res,
  error,
  status = 500
) {
  console.error(error);

  return res.status(status).json({
    ok: false,
    error:
      error?.message ||
      String(error),
  });
}

const siNoQuery = (v) =>
  v === true || v === "true" || v === "si" || v === "1";

const telefonoCompletoPermitido = () =>
  ["true", "1"].includes(process.env.PERMITIR_TELEFONO_COMPLETO);

// Arma cada lead de /leads: con telefonoCompleto reemplaza el
// telefono y el mail enmascarados por los completos; con
// compacto deja solo los campos para armar bases de contacto.
function salidaLead(l, { compacto, conTelefono }) {
  const telefono = conTelefono
    ? l.telefonoSinMascara ?? l.telefono
    : l.telefono;
  const email = conTelefono ? l.emailSinMascara ?? l.email : l.email;

  if (!compacto) return { ...l, telefono, email };

  return {
    idCandidato: l.idCandidato ?? null,
    nombre: `${l.nombre || ""} ${l.apellido || ""}`.trim(),
    dni: l.dni ?? null,
    telefono,
    email,
    colegio: l.colegio,
    programa: l.programa,
    semestre: l.semestre,
    estado: l.estado,
    origen: l.origen,
    asesor: l.asesor,
    formulariosPersona: l.formulariosPersona ?? null,
  };
}

// Recarga Salesforce con los mismos valores que POST /cargar. Si
// ya hay una carga en curso, espera esa en lugar de lanzar otra.
let cargaActual = null;
const estadoCargaAuto = {};
function recargarSesion() {
  if (cargaActual) return cargaActual;
  // Hay un POST /cargar en curso: no se lanza otra carga.
  if (cargaEnProceso) return Promise.resolve(sesion);
  cargaEnProceso = true;
  cargaActual = cargarLeads({ desde: "2025-01-01T00:00:00Z", todosLosAsesores: false })
    .then((r) => {
      sesion = r;
      ultimaCarga = new Date().toISOString();
      return r;
    })
    .finally(() => {
      cargaEnProceso = false;
      cargaActual = null;
    });
  return cargaActual;
}

// Agrega nombre, apellido, DNI, mail y telefono completos del
// Contact de la solicitud. Esos datos viajan como propiedades no
// enumerables en sesion.admitidosSalesforce (no se serializan solos).
function conDatosContacto(admitidos, data) {
  const porId = new Map(
    (data.admitidosSalesforce || []).map((a) => [a.idApplication, a])
  );
  return admitidos.map((a) => {
    const o = porId.get(a.idApplication) || {};
    const tels = o.telefonosContacto || [];
    return {
      ...a,
      nombre: o.nombreContacto ?? null,
      apellido: o.apellidoContacto ?? null,
      carrera: o.carreraSolicitud ?? null,
      dni: a.dni ?? null,
      email: o.emailContacto ?? null,
      telefono: tels[0] ? maskTel(tels[0], false) || tels[0] : null,
      telefonoAlternativo: tels[1] ? maskTel(tels[1], false) || tels[1] : null,
    };
  });
}

function getSesion() {
  if (!sesion) {
    throw new Error(
      "No hay datos cargados de Salesforce. Ejecutá /cargar primero."
    );
  }

  return sesion;
}

// ============================================================
// Health
// ============================================================

montarConciliacion(app, auth, getSesion, traerFormulariosSalesforce);

app.get(
  "/",
  (req, res) => {
    // Health check publico (Render lo necesita sin token).
    //
    // NO devuelve conteos ni fechas de carga: eso ya es
    // informacion sobre los datos. Para el estado real
    // esta /estado, que si pide token.
    res.json({
      ok: true,
      servicio:
        "UCEMA Funnel API",

      timestamp:
        new Date().toISOString(),
    });
  }
);

// ============================================================
// CARGAR SALESFORCE
// ============================================================

app.post(
  "/cargar",
  auth,
  async (req, res) => {
    if (cargaEnProceso) {
      return res.status(409).json({
        ok: false,
        error:
          "Ya hay una carga de Salesforce en proceso.",
      });
    }

    cargaEnProceso = true;

    try {
      const {
        desde,
        todosLosAsesores = false,
      } = req.body || {};

      console.log(
        "=========================================="
      );

      console.log(
        "INICIANDO CARGA SALESFORCE"
      );

      console.log(
        "=========================================="
      );

      const resultado =
        await cargarLeads({
          desde:
            desde ||
            "2025-01-01T00:00:00Z",

          todosLosAsesores:
            !!todosLosAsesores,
        });

      sesion =
        resultado;

      ultimaCarga =
        new Date().toISOString();

      console.log(
        "------------------------------------------"
      );

      console.log(
        "CARGA FINALIZADA"
      );

      console.log(
        `Leads: ${
          resultado.leads?.length ||
          0
        }`
      );

      console.log(
        `Applications admitidas: ${
          resultado
            .admitidosSalesforce
            ?.length ||
          0
        }`
      );

      console.log(
        `Cápitas admitidos: ${
          resultado
            .diagnostico
            ?.capitasAdmitidosSalesforce ||
          0
        }`
      );

      console.log(
        `Admitidos con lead: ${
          resultado
            .diagnostico
            ?.admitidosConLead ||
          0
        }`
      );

      console.log(
        `Admitidos sin lead: ${
          resultado
            .diagnostico
            ?.admitidosSinLead ||
          0
        }`
      );

      console.log(
        "------------------------------------------"
      );

      return ok(res, {
        cargadoEn:
          resultado.cargadoEn,

        duracionMs:
          resultado.duracionMs,

        leads:
          resultado.leads?.length ||
          0,

        admitidos:
          resultado
            .admitidosSalesforce
            ?.length ||
          0,

        capitasAdmitidos:
          resultado
            .diagnostico
            ?.capitasAdmitidosSalesforce ||
          0,

        diagnostico:
          resultado.diagnostico,
      });
    } catch (error) {
      return errorResponse(
        res,
        error
      );
    } finally {
      cargaEnProceso =
        false;
    }
  }
);

// ============================================================
// RESUMEN GENERAL
// ============================================================

app.get(
  "/resumen",
  auth,
  (req, res) => {
    try {
      const data =
        getSesion();

      return ok(res, {
        fechaCarga:
          data.cargadoEn,

        duracionMs:
          data.duracionMs,

        totalLeads:
          data.leads?.length ||
          0,

        embudo:
          data.embudoGlobal,

        tasas:
          data.tasasGlobales,

        diagnostico:
          data.diagnostico,

        totalAdmitidos:
          data
            .admitidosSalesforce
            ?.length ||
          0,

        totalCapitas:
          data
            .admitidosSalesforce
            ?.reduce(
              (sum, a) =>
                sum +
                (
                  Number(
                    a.capita
                  ) || 0
                ),
              0
            ) ||
          0,
      });
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// ADMITIDOS
// ============================================================
//
// Esta ruta es especialmente importante.
//
// Permite consultar:
//
// /admitidos?termino=2027S1
//
// /admitidos?termino=2027 SEM 1
//
// /admitidos?termino=2027SEM1
//
// /admitidos?termino=2027
//
// Todas las variantes se normalizan.
// ============================================================

app.get(
  "/admitidos",
  auth,
  (req, res) => {
    try {
      const data =
        getSesion();

      const {
        termino,
        term,
        ano,
        year,
        capita_min,
        capita_max,
        nombre,
        incluirDetalle = "false",
      } = req.query;

      const resultado =
        resumirAdmitidosCapitas(
          {
            termino:
              termino ||
              term,

            ano:
              ano ||
              year,

            capita_min:
              capita_min !==
              undefined
                ? Number(
                    capita_min
                  )
                : undefined,

            capita_max:
              capita_max !==
              undefined
                ? Number(
                    capita_max
                  )
                : undefined,

            nombre,
          },

          data
        );

      // Por defecto devolvemos
      // un resumen compacto.
      //
      // Si Gemini necesita auditar
      // personas individuales:
      //
      // ?incluirDetalle=true

      if (
        String(
          incluirDetalle
        ).toLowerCase() !==
        "true"
      ) {
        delete resultado.admitidos;
      }

      return ok(res, resultado);
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// ADMITIDOS POR MES
// ============================================================
//
// /admitidos/por-mes?termino=2027S1
//
// Cuenta los admitidos de la cohorte por mes (decisión,
// solicitud o creación de la Application, la mejor que haya).
// Sólo conteos, sin datos personales. La usa Tech&Grow para
// comparar campañas al mismo punto y proyectar.
// ============================================================

app.get(
  "/admitidos/por-mes",
  auth,
  (req, res) => {
    try {
      const { termino, term, ano, year, campoFecha } = req.query;
      return ok(
        res,
        admitidosPorMes(getSesion(), {
          termino: termino || term,
          ano: ano || year,
          campoFecha,
        })
      );
    } catch (error) {
      return errorResponse(res, error, 400);
    }
  }
);

// ============================================================
// ADMITIDOS — DIAGNÓSTICO
// ============================================================
//
// Ruta pensada para detectar por qué faltan personas.
//
// Ejemplo:
//
// /admitidos/diagnostico?termino=2027S1
//
// Devuelve:
//
// - total Salesforce
// - con lead
// - sin lead
// - cápitas
// - método de match
// - compatibilidad de término
// - lista de personas sin lead
// ============================================================

app.get(
  "/admitidos/diagnostico",
  auth,
  (req, res) => {
    try {
      const data =
        getSesion();

      const {
        termino,
        term,
        ano,
        year,
      } = req.query;

      const resultado =
        resumirAdmitidosCapitas(
          {
            termino:
              termino ||
              term,

            ano:
              ano ||
              year,
          },

          data
        );

      const admitidos =
        resultado.admitidos ||
        [];

      const sinLead =
        admitidos.filter(
          (a) =>
            !a.tieneLead
        );

      const conLead =
        admitidos.filter(
          (a) =>
            a.tieneLead
        );

      const bajaConfianza =
        admitidos.filter(
          (a) =>
            a.confianza ===
              "baja"
        );

      return ok(res, {
        filtroAplicado:
          resultado.filtroAplicado,

        totalAdmitidos:
          resultado.totalAdmitidos,

        totalCapitas:
          resultado.totalCapitas,

        matching:
          resultado.matching,

        desglosePorTermino:
          resultado
            .desglosePorTermino,

        diagnostico: {
          total:
            admitidos.length,

          conLead:
            conLead.length,

          sinLead:
            sinLead.length,

          bajaConfianza:
            bajaConfianza.length,
        },

        // Esta parte es deliberadamente
        // detallada para poder investigar.
        admitidosSinLead:
          sinLead.map(
            (a) => ({
              idApplication:
                a.idApplication,

              numeroSolicitud:
                a.numeroSolicitud,

              idContacto:
                a.idContacto,

              dni:
                a.dni,

              nombre:
                a.nombreAlumno,

              termino:
                a.termino,

              terminoOriginal:
                a.terminoOriginal,

              capita:
                a.capita,
            })
          ),

        matchesBajaConfianza:
          bajaConfianza.map(
            (a) => ({
              idApplication:
                a.idApplication,

              nombre:
                a.nombreAlumno,

              dni:
                a.dni,

              termino:
                a.termino,

              leadNombre:
                a.leadNombre,

              leadCohorte:
                a.leadCohorteOriginal,

              metodoMatch:
                a.metodoMatch,

              matchTermino:
                a.matchTermino,

              confianza:
                a.confianza,
            })
          ),
      });
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// ADMITIDOS — LISTA COMPLETA
// ============================================================

app.get(
  "/admitidos/lista",
  auth,
  (req, res) => {
    try {
      const data =
        getSesion();

      const {
        termino,
        term,
        ano,
        year,
      } = req.query;

      const resultado =
        resumirAdmitidosCapitas(
          {
            termino:
              termino ||
              term,

            ano:
              ano ||
              year,
          },

          data
        );

      if (
        siNoQuery(req.query.datosContacto) &&
        !telefonoCompletoPermitido()
      ) {
        return res.status(403).json({
          ok: false,
          error:
            "datosContacto no esta habilitado. Hay que cargar PERMITIR_TELEFONO_COMPLETO=true en Render.",
        });
      }

      return ok(res, {
        filtroAplicado:
          resultado.filtroAplicado,

        totalAdmitidos:
          resultado.totalAdmitidos,

        totalCapitas:
          resultado.totalCapitas,

        admitidos: siNoQuery(req.query.datosContacto)
          ? conDatosContacto(resultado.admitidos, data)
          : resultado.admitidos,
      });
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// ADMITIDOS — BUSQUEDA DIRECTA SALESFORCE
// ============================================================
//
// Esta ruta consulta Salesforce directamente.
//
// Sirve para verificar si el problema está en:
//
// 1. Salesforce
// 2. nuestra carga
// 3. el matching
// 4. Gemini
//
// Ejemplo:
//
// /admitidos/salesforce?termino=2027S1
// ============================================================

app.get(
  "/admitidos/salesforce",
  auth,
  async (req, res) => {
    try {
      const {
        termino,
        term,
        ano,
        year,
        nombre,
        capita_min,
        capita_max,
        limite,
        offset,
      } = req.query;

      const resultado =
        await buscarAdmitidos({
          termino:
            termino ||
            term,

          ano:
            ano ||
            year,

          nombre,

          capita_min:
            capita_min !==
            undefined
              ? Number(
                  capita_min
                )
              : undefined,

          capita_max:
            capita_max !==
            undefined
              ? Number(
                  capita_max
                )
              : undefined,

          limite:
            limite
              ? Number(
                  limite
                )
              : undefined,

          offset:
            offset
              ? Number(
                  offset
                )
              : undefined,
        });

      return ok(res, resultado);
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// COHORTES
// ============================================================

app.get(
  "/cohortes",
  auth,
  (req, res) => {
    try {
      const data =
        getSesion();

      const porCohorte =
        data.porCohorte ||
        {};

      return ok(res, {
        cohortes:
          porCohorte,
      });
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// LEADS
// ============================================================

app.get(
  "/leads",
  auth,
  (req, res) => {
    try {
      const data =
        getSesion();

      const {
        termino,
        term,
        ano,
        year,
        programa,
        estado,
        motivoDesiste,
      } = req.query;

      let leads =
        Array.isArray(
          data.leads
        )
          ? data.leads
          : [];

      if (
        termino ||
        term
      ) {
        const buscado =
          normalizarTermino(
            termino ||
            term
          );

        leads =
          leads.filter(
            (l) =>
              normalizarTermino(
                l.cohorte ||
                l.cuandoIngresaria ||
                l.termino
              ) ===
              buscado
          );
      } else if (
        ano ||
        year
      ) {
        const buscado =
          String(
            ano ||
            year
          );

        leads =
          leads.filter(
            (l) =>
              String(
                l.cohorte ||
                l.cuandoIngresaria ||
                l.termino ||
                ""
              ).startsWith(
                buscado
              )
          );
      }

      if (
        programa
      ) {
        const p =
          String(
            programa
          ).toLowerCase();

        leads =
          leads.filter(
            (l) =>
              String(
                l.programa ||
                ""
              )
                .toLowerCase()
                .includes(p)
          );
      }

      if (
        estado
      ) {
        // Comparacion exacta o por prefijo de palabra.
        // Con .includes(), buscar "Qualified" tambien traia
        // "Unqualified", que es el estado opuesto.
        leads =
          leads.filter(
            (l) =>
              coincideEstado(
                l.estado,
                estado
              )
          );
      }

      if (
        motivoDesiste
      ) {
        const m =
          String(motivoDesiste)
            .toLowerCase();

        leads =
          leads.filter(
            (l) =>
              String(
                l.motivoDesiste ||
                ""
              )
                .toLowerCase()
                .includes(m)
          );
      }

      // Origen y filtros de atribucion (mismos que /agregados).
      if (req.query.origen) {
        const o =
          String(req.query.origen).toLowerCase();

        leads =
          leads.filter(
            (l) =>
              String(l.origen || "")
                .toLowerCase()
                .includes(o)
          );
      }

      // Asesor (o parte del nombre), sin importar tildes. Va
      // antes de porPersona y del paginado, asi total y
      // siguienteOffset cuentan solo los leads del asesor.
      for (const campo of ["utmSource", "utmMedium", "utmCampaign", "utmContent", "utmTerm", "nombreEvento"]) {
        if (req.query[campo]) {
          const q = normalizar(req.query[campo]);
          leads = leads.filter((l) => normalizar(l[campo]).includes(q));
        }
      }

      if (req.query.asesor) {
        const a = normalizar(req.query.asesor);
        leads = leads.filter((l) =>
          normalizar(l.asesor).includes(a)
        );
      }

      leads =
        aplicarFiltrosExtra(
          leads,
          req.query
        );

      // Telefono y mail completos: solo si en Render esta
      // PERMITIR_TELEFONO_COMPLETO (hay menores en la base).
      const conTelefono = siNoQuery(req.query.telefonoCompleto);
      if (conTelefono && !telefonoCompletoPermitido()) {
        return res.status(403).json({
          ok: false,
          error:
            "telefonoCompleto no esta habilitado. Hay que cargar PERMITIR_TELEFONO_COMPLETO=true en Render.",
        });
      }
      const compacto = siNoQuery(req.query.compacto);

      // ------------------------------------------------------
      // Paginado
      // ------------------------------------------------------
      //
      // Sin tope, una cohorte cerrada de decenas de miles de
      // leads generaba una respuesta de varias decenas de MB.
      // Serializar eso agota la memoria del free tier de Render
      // y el proceso se reinicia.
      //
      // Para conteos NO usar esta ruta: /agregados devuelve lo
      // mismo ya calculado, en unos pocos KB.
      // ------------------------------------------------------

      const total =
        leads.length;

      const limite =
        Math.min(
          Math.max(
            parseInt(
              req.query.limite,
              10
            ) || 200,
            1
          ),
          1000
        );

      const offset =
        Math.max(
          parseInt(
            req.query.offset,
            10
          ) || 0,
          0
        );

      const pagina =
        leads
          .slice(offset, offset + limite)
          .map((l) => salidaLead(l, { compacto, conTelefono }));

      return ok(res, {
        total,
        offset,
        limite,
        mostrando:
          pagina.length,

        hayMas:
          offset +
            pagina.length <
          total,

        siguienteOffset:
          offset +
            pagina.length <
          total
            ? offset + pagina.length
            : null,

        leads: pagina,
      });
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// FUNNEL
// ============================================================

app.get(
  "/funnel",
  auth,
  (req, res) => {
    try {
      const data =
        getSesion();

      let leads =
        data.leads || [];

      const {
        termino,
        term,
        ano,
        year,
      } = req.query;

      if (
        termino ||
        term
      ) {
        const buscado =
          normalizarTermino(
            termino ||
            term
          );

        leads =
          leads.filter(
            (l) =>
              normalizarTermino(
                l.cohorte ||
                l.cuandoIngresaria ||
                l.termino
              ) ===
              buscado
          );
      } else if (
        ano ||
        year
      ) {
        const buscado =
          String(
            ano ||
            year
          );

        leads =
          leads.filter(
            (l) =>
              terminoInfoSeguro(
                l.cohorte ||
                l.cuandoIngresaria ||
                l.termino
              ).ano ===
              buscado
          );
      }

      const embudo =
        contarEmbudo(
          leads
        );

      return ok(res, {
        totalLeads:
          leads.length,

        embudo,

        tasas:
          tasas(
            embudo
          ),
      });
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// DEBUG — TERMINOS
// ============================================================
//
// Esta ruta sirve para que podamos ver exactamente
// qué interpreta el sistema:
//
// /debug/termino?valor=2027%20SEM%201
//
// ============================================================

app.get(
  "/debug/termino",
  auth,
  (req, res) => {
    const valor =
      req.query.valor ||
      "";

    return ok(res, {
      original:
        valor,

      normalizado:
        normalizarTermino(
          valor
        ),
    });
  }
);

// ============================================================
// DEBUG — TODOS LOS TÉRMINOS DE APPLICATIONS
// ============================================================
//
// Muy útil para detectar casos inesperados:
//
// 2027
// 2027S1
// 2027 SEM 1
// etc.
//
// ============================================================

app.get(
  "/debug/terminos-admitidos",
  auth,
  (req, res) => {
    try {
      const data =
        getSesion();

      const mapa =
        {};

      for (
        const app
        of
          data
            .admitidosSalesforce ||
          []
      ) {
        const original =
          app
            .terminoOriginal ||
          "SIN_TERMINO";

        const normalizado =
          normalizarTermino(
            original
          );

        if (
          !mapa[original]
        ) {
          mapa[original] = {
            original,

            normalizado,

            cantidad:
              0,

            capitas:
              0,
          };
        }

        mapa[original]
          .cantidad++;

        mapa[original]
          .capitas +=
            Number(
              app.capita
            ) || 0;
      }

      const terminos =
        Object.values(
          mapa
        ).sort(
          (a, b) =>
            a.original.localeCompare(
              b.original
            )
        );

      return ok(res, {
        totalTerminos:
          terminos.length,

        terminos,
      });
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// DEBUG — MATCH 2027S1
// ============================================================
//
// Atajo para revisar el caso que estamos investigando.
// ============================================================

app.get(
  "/debug/match-2027s1",
  auth,
  (req, res) => {
    try {
      const data =
        getSesion();

      const resultado =
        resumirAdmitidosCapitas(
          {
            termino:
              "2027S1",
          },

          data
        );

      return ok(res, {
        filtroAplicado:
          resultado.filtroAplicado,

        totalAdmitidos:
          resultado.totalAdmitidos,

        totalCapitas:
          resultado.totalCapitas,

        matching:
          resultado.matching,

        desglosePorTermino:
          resultado
            .desglosePorTermino,

        sinLead:
          resultado.admitidos
            .filter(
              (a) =>
                !a.tieneLead
            )
            .map(
              (a) => ({
                nombre:
                  a.nombreAlumno,

                dni:
                  a.dni,

                termino:
                  a.termino,

                terminoOriginal:
                  a.terminoOriginal,

                capita:
                  a.capita,
              })
            ),
      });
    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);

// ============================================================
// ESTADO
// ============================================================

app.get(
  "/estado",
  auth,
  (req, res) => {
    return ok(res, {
      sesionCargada:
        !!sesion,

      cargaEnProceso:
        cargaEnProceso,

      ultimaCarga,

      cargaAutomatica: {
        ...configCargaAuto(),
        ...estadoCargaAuto,
      },

      totalLeads:
        sesion?.leads?.length ||
        0,

      totalAdmitidos:
        sesion
          ?.admitidosSalesforce
          ?.length ||
        0,

      diagnostico:
        sesion?.diagnostico ||
        null,
    });
  }
);

// ============================================================
// RESET
// ============================================================

app.post(
  "/reset",
  auth,
  (req, res) => {
    sesion = null;

    ultimaCarga =
      null;

    return ok(res, {
      mensaje:
        "Sesión eliminada.",
    });
  }
);

// ============================================================
// Helper seguro
// ============================================================

function terminoInfoSeguro(
  valor
) {
  const normalizado =
    normalizarTermino(
      valor
    );

  if (
    /^\d{4}S[12]$/.test(
      normalizado
    )
  ) {
    return {
      ano:
        normalizado.slice(
          0,
          4
        ),

      semestre:
        normalizado.slice(
          5
        ),
    };
  }

  if (
    /^\d{4}$/.test(
      normalizado
    )
  ) {
    return {
      ano:
        normalizado,

      semestre:
        null,
    };
  }

  return {
    ano:
      null,

    semestre:
      null,
  };
}

app.get(
  "/debug/apps-2027",
  auth,
  async (req, res) => {
    try {
      const creds = await autenticar();
      const sf = crearCliente(creds);

      const apps = await sf.queryAll(`
        SELECT
          Id,
          Name,
          hed__Applicant__c,
          hed__Applicant__r.Name,
          hed__Applicant__r.Numero_de_documento__c,
          hed__Application_Status__c,
          AnoLectivo__c,
          Capita__c,
          hed__Term__r.Name,
          hed__Applying_To__c,
          hed__Applying_To__r.Name,
          OwnerId,
          Owner.Name,
          CreatedDate

        FROM hed__Application__c

        WHERE
          (
            hed__Application_Status__c LIKE '%Admi%'
            OR
            hed__Application_Status__c LIKE '%Admit%'
          )

          AND
          (
            AnoLectivo__c = 2027
            OR
            hed__Term__r.Name LIKE '2027%'
          )

        ORDER BY CreatedDate DESC
      `);

      return res.json({
        ok: true,
        totalApplications: apps.length,

        applications: apps.map(
          (a) => ({
            idApplication: a.Id,
            numeroSolicitud: a.Name,

            idContacto:
              a.hed__Applicant__c,

            nombre:
              a.hed__Applicant__r?.Name,

            dni:
              a.hed__Applicant__r
                ?.Numero_de_documento__c,

            termino:
              a.hed__Term__r?.Name,

            anoLectivo:
              a.AnoLectivo__c,

            capita:
              Number(a.Capita__c ?? 0),

            carrera:
              a.hed__Applying_To__r?.Name ||
              null,

            asesor:
              a.Owner?.Name ||
              null,

            ownerId:
              a.OwnerId,

            createdDate:
              a.CreatedDate,
          })
        ),
      });

    } catch (error) {
      return errorResponse(
        res,
        error,
        400
      );
    }
  }
);
// ============================================================
// 404
// ============================================================


// ============================================================
// MCP
// ============================================================
// Expone las herramientas para el conector de claude.ai.
// La URL a cargar en Claude es:
//     https://<tu-app>.onrender.com/mcp?k=<MCP_TOKEN>
// ============================================================

// ------------------------------------------------------------
// Filtro de leads compartido por /agregados
// ------------------------------------------------------------
// Misma semantica que /leads, en un solo lugar para que no se
// desincronicen los dos caminos.
// ------------------------------------------------------------

function filtrarLeads(leads, f = {}) {
  let out = leads;

  const cohorte = f.termino || f.term;
  const anio = f.ano || f.year;

  if (cohorte) {
    const buscado = normalizarTermino(cohorte);
    out = out.filter(
      (l) =>
        normalizarTermino(
          l.cohorte || l.cuandoIngresaria || l.termino
        ) === buscado
    );
  } else if (anio) {
    const buscado = String(anio);
    out = out.filter((l) =>
      String(
        l.cohorte || l.cuandoIngresaria || l.termino || ""
      ).startsWith(buscado)
    );
  }

  if (f.programa) {
    const p = String(f.programa).toLowerCase();
    out = out.filter((l) =>
      String(l.programa || "").toLowerCase().includes(p)
    );
  }

  if (f.estado) {
    out = out.filter((l) => coincideEstado(l.estado, f.estado));
  }

  if (f.asesor) {
    const a = String(f.asesor).toLowerCase();
    out = out.filter((l) =>
      String(l.asesor || "").toLowerCase().includes(a)
    );
  }

  // UTM y evento: texto parcial, sin importar mayusculas ni tildes.
  for (const campo of ["utmSource", "utmMedium", "utmCampaign", "utmContent", "utmTerm", "nombreEvento"]) {
    if (f[campo]) {
      const q = normalizar(f[campo]);
      out = out.filter((l) => normalizar(l[campo]).includes(q));
    }
  }

  if (f.canal) {
    const c = String(f.canal).toLowerCase();
    out = out.filter((l) =>
      String(l.canal || "").toLowerCase().includes(c)
    );
  }

  if (f.origen) {
    const o = String(f.origen).toLowerCase();
    out = out.filter((l) =>
      String(l.origen || "").toLowerCase().includes(o)
    );
  }

  if (f.motivoDesiste) {
    const m = String(f.motivoDesiste).toLowerCase();
    out = out.filter((l) =>
      String(l.motivoDesiste || "").toLowerCase().includes(m)
    );
  }

  // colegio, admitido, feriaComprada, tipoFormularios,
  // soloFeriaComprada, primerOrigen y porPersona.
  return aplicarFiltrosExtra(out, f);
}

montarAgregados(app, auth, getSesion, filtrarLeads);
montarPlanilla(app, auth, { recargarSesion, getSesionActual: () => sesion });
montarPersona(app, auth, getSesion);
montarSinMatch(app, auth, getSesion, resumirAdmitidosCapitas);
montarErroresMensajeria(app, auth);
montarPaneles(app, auth);
montarMcp(app, auth);

app.use(
  (req, res) => {
    res.status(404).json({
      ok: false,

      error:
        `Ruta no encontrada: ${req.method} ${req.originalUrl}`,
    });
  }
);

// ============================================================
// Error global
// ============================================================

app.use(
  (
    error,
    req,
    res,
    next
  ) => {
    console.error(
      "ERROR GLOBAL:",
      error
    );

    if (
      res.headersSent
    ) {
      return next(
        error
      );
    }

    res.status(500).json({
      ok: false,

      error:
        error?.message ||
        "Error interno del servidor.",
    });
  }
);

// ============================================================
// PORT
// ============================================================

const PORT =
  Number(
    process.env.PORT
  ) || 3000;

app.listen(
  PORT,
  "0.0.0.0",
  () => {
    console.log(
      "=========================================="
    );

    console.log(
      `UCEMA Funnel API escuchando en puerto ${PORT}`
    );

    console.log(
      "=========================================="
    );

    iniciarKeepAlive();

    iniciarInformePlanilla();

    iniciarCargaAuto(recargarSesion, estadoCargaAuto);
  }
);
