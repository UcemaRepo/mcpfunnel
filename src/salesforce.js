// ============================================================
// salesforce.js — extracción, normalización y match Lead ↔ Admitido
// ============================================================

import {
  transformar,
  agregarPorCohorte,
  estadoPri,
  normalizeStatus,
  extractProg,
  extractNota,
  esProgramaValido,
  contarEmbudo,
  tasas,
  canonSemestre,
  maskTel,
} from "./transform.js";
import { datosFeria, enriquecerPersonas } from "./atribucion.js";
import {
  indexarAppsPorNombre,
  inferirDniPorNombre,
  indexarAppsPorContacto,
  inferirDniPorContacto,
  compartenNombre,
  esFormularioInscripcion,
} from "./match.js";

const API = "v59.0";

const ASESOR_IDS = [
  "005VJ000002riJVYAY",
  "005VJ0000031rVBYAY",
  "005VJ000003eZbdYAE",
  "005VJ000000tba1YAA",
  "005VJ0000027bmTYAQ",
  "005VJ000000taFmYAI",
];

// Se mantiene como respaldo para no romper instalaciones actuales.
// La extracción de leads ya NO depende de esta lista para encontrar admitidos.
const SEMESTRES = [
  "2026SEM 1",
  "2026SEM1",
  "2026 SEM 1",
  "2026SEM 2",
  "2026SEM2",
  "2026 SEM 2",

  "2027SEM 1",
  "2027SEM1",
  "2027 SEM 1",
  "2027SEM 2",
  "2027SEM2",
  "2027 SEM 2",

  "2028SEM 1",
  "2028SEM1",
  "2028 SEM 1",
  "2028SEM 2",
  "2028SEM2",
  "2028 SEM 2",
];

// ------------------------------------------------------------
// Cohortes
// ------------------------------------------------------------
// Convierte variantes como:
//
// 2027S1
// 2027 S1
// 2027SEM1
// 2027 SEM 1
// 2027-SEM-1
//
// en:
//
// 2027S1
//
// "2027" queda como "2027": NO inventamos un semestre.
// Luego terminosCompatibles() decide si ese año genérico puede
// matchear contra S1/S2 según el contexto.
// ------------------------------------------------------------

export function normalizarTermino(valor) {
  if (valor === null || valor === undefined) {
    return "";
  }

  const raw = String(valor)
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (!raw) {
    return "";
  }

  const compact = raw.replace(/[^A-Z0-9]/g, "");

  let m = compact.match(
    /^(\d{4})(?:SEM|SEMESTRE|S)([12])$/
  );

  if (m) {
    return `${m[1]}S${m[2]}`;
  }

  m = compact.match(/^(\d{4})([12])$/);

  if (m && !compact.includes("SEM")) {
    // No interpretar "20271" como semestre:
    // es demasiado ambiguo.
    return raw.replace(/[^0-9]/g, "");
  }

  m = compact.match(/^(\d{4})$/);

  if (m) {
    return m[1];
  }

  // Último intento usando la función existente del proyecto.
  try {
    const c = canonSemestre(valor);

    if (c) {
      const cc = String(c)
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");

      const mm = cc.match(
        /^(\d{4})(?:SEM|S)([12])$/
      );

      if (mm) {
        return `${mm[1]}S${mm[2]}`;
      }

      if (/^\d{4}$/.test(cc)) {
        return cc;
      }
    }
  } catch (_) {}

  return raw.replace(/\s+/g, " ").trim();
}

export function terminoInfo(valor) {
  const normalizado = normalizarTermino(valor);

  if (/^\d{4}S[12]$/.test(normalizado)) {
    return {
      original: valor ?? null,
      normalizado,
      ano: normalizado.slice(0, 4),
      semestre: normalizado.slice(5),
      esAnoGenerico: false,
    };
  }

  if (/^\d{4}$/.test(normalizado)) {
    return {
      original: valor ?? null,
      normalizado,
      ano: normalizado,
      semestre: null,
      esAnoGenerico: true,
    };
  }

  return {
    original: valor ?? null,
    normalizado,
    ano: null,
    semestre: null,
    esAnoGenerico: false,
  };
}

// ------------------------------------------------------------
// CRITERIO DE ADMITIDO
// ------------------------------------------------------------
//
// Estados que cuentan como admitido. Lista EXPLICITA a proposito.
//
// Antes se usaba LIKE '%Admi%' OR LIKE '%Admit%', que ademas de
// los estados validos arrastraba:
//
//   - "Admit"                  -> vocabulario legacy (4.835 en
//                                 2024, 80 en 2025). Ya no se usa.
//   - "Admitido Revertido"     -> se le revirtio la admision
//   - "Baja antes de admitido" -> nunca llego a ser admitido
//
// Si manana alguien crea un estado nuevo con la raiz "admi",
// esta lista NO lo va a incluir sola: hay que agregarlo a mano.
// Eso es intencional.
//
// El dashboard de Lightning cuenta solo "Admision". Si necesitas
// que los numeros coincidan exactamente con el panel, deja
// unicamente ese valor en la lista.
// ------------------------------------------------------------

export const ESTADOS_ADMITIDO = [
  "Admision",
  "Admision Condicional",
  "Admitido",
];

export const ESTADOS_ADMITIDO_SOQL =
  ESTADOS_ADMITIDO
    .map((e) => `'${e}'`)
    .join(", ");

export async function traerFormulariosSalesforce({ desde, todosLosAsesores } = {}) {
  const sf = crearCliente(await autenticar());

  const ownerIn = ASESOR_IDS.map((i) => `'${i}'`).join(",");
  const filtroOwner = todosLosAsesores ? "" : `AND OwnerId IN (${ownerIn})`;

  return sf.queryAll(`
    SELECT Id, Nombres__c, Apellidos__c, CreatedDate, LastModifiedDate
    FROM Formulario_web__c
    WHERE CreatedDate >= ${desde || "2025-01-01T00:00:00Z"}
    ${filtroOwner}
    ORDER BY CreatedDate DESC
  `);
}

// ------------------------------------------------------------
// COHORTE DE UNA APPLICATION
// ------------------------------------------------------------
//
// Fuente de verdad: A_o_de_ingreso__c + Semestre__c.
//
// Por que NO se usan los otros campos de ano:
//
//   AnoLectivo__c  -> se desalinea. Hubo al menos un registro
//                     con AnoLectivo 2026 mientras el resto de
//                     sus campos decia 2027. Filtrar por aca
//                     hacia perder registros reales.
//
//   hed__Term__c   -> vacio en el 100% de los registros.
//
//   Campana__c     -> es el ano de campana, no el de ingreso.
//                     No siempre coincide.
//
// Devuelve el formato canonico del proyecto: "2027S1".
// ------------------------------------------------------------

export function cohorteDeApplication(app) {
  if (!app) {
    return "";
  }

  const ano =
    app.A_o_de_ingreso__c ??
    app.AnoLectivo__c;

  if (ano === null || ano === undefined) {
    return "";
  }

  const anoNum = Number(ano);

  if (!Number.isFinite(anoNum)) {
    return "";
  }

  const anoStr = String(Math.trunc(anoNum));

  const sem = semestreNumero(app.Semestre__c);

  return sem
    ? `${anoStr}S${sem}`
    : anoStr;
}

// "1er Semestre" -> "1"   |   "2do Semestre" -> "2"
export function semestreNumero(valor) {
  if (!valor) {
    return null;
  }

  const t = String(valor)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (/(^|\D)1|1er|primer/.test(t)) {
    return "1";
  }

  if (/(^|\D)2|2do|segund/.test(t)) {
    return "2";
  }

  return null;
}

// "1" -> "1er Semestre"  (valor tal cual esta en Salesforce)
export function semestreSoql(semestre) {
  return String(semestre) === "2"
    ? "2do Semestre"
    : "1er Semestre";
}

export function terminosCompatibles(a, b) {
  const A = terminoInfo(a);
  const B = terminoInfo(b);

  if (!A.normalizado || !B.normalizado) {
    return false;
  }

  if (A.normalizado === B.normalizado) {
    return true;
  }

  // Un registro "2027" puede representar el año y,
  // por contexto, ser compatible con 2027S1/2027S2.
  if (
    A.esAnoGenerico &&
    A.ano === B.ano
  ) {
    return true;
  }

  if (
    B.esAnoGenerico &&
    A.ano === B.ano
  ) {
    return true;
  }

  return false;
}

export function tipoMatchTermino(a, b) {
  const A = terminoInfo(a);
  const B = terminoInfo(b);

  if (!terminosCompatibles(a, b)) {
    return "sin_match";
  }

  if (A.normalizado === B.normalizado) {
    return "termino_normalizado";
  }

  return "anio_generico";
}

const limpiarDni = (d) =>
  (d ?? "")
    .toString()
    .replace(/[.\s-]/g, "")
    .replace(/\D/g, "");

const esDniValido = (d) =>
  /^\d{6,9}$/.test(d);

// ------------------------------------------------------------
// Auth
// ------------------------------------------------------------

async function autenticar() {
  const domain = process.env.SF_DOMAIN;

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: process.env.SF_CLIENT_ID,
    client_secret: process.env.SF_CLIENT_SECRET,
  });

  const res = await fetch(
    `https://${domain}/services/oauth2/token`,
    {
      method: "POST",
      headers: {
        "Content-Type":
          "application/x-www-form-urlencoded",
      },
      body,
    }
  );

  const data = await res.json();

  if (!res.ok || !data.access_token) {
    throw new Error(
      `Auth Salesforce ${res.status}: ${JSON.stringify(data)}`
    );
  }

  return {
    token: data.access_token,
    inst: data.instance_url,
  };
}

// ------------------------------------------------------------
// Cliente
// ------------------------------------------------------------

function crearCliente({ token, inst }) {
  const get = async (url) => {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    const data = await res.json();

    if (
      data.errorCode ||
      data[0]?.errorCode
    ) {
      throw new Error(
        `SOQL Error: ${JSON.stringify(data)}`
      );
    }

    return data;
  };

  const query = (soql) =>
    get(
      `${inst}/services/data/${API}/query?q=${encodeURIComponent(
        soql
      )}`
    );

  const queryAll = async (soql) => {
    let out = [];

    let data = await query(soql);

    out = out.concat(
      data.records || []
    );

    while (data.nextRecordsUrl) {
      data = await get(
        `${inst}${data.nextRecordsUrl}`
      );

      out = out.concat(
        data.records || []
      );
    }

    return out;
  };

  const queryBatched = async (
    ids,
    soqlFn,
    opts = {}
  ) => {
    const {
      concurrencia = 5,
      quote = true,
    } = opts;

    const lotes = [];

    for (
      let i = 0;
      i < ids.length;
      i += 200
    ) {
      lotes.push(
        ids.slice(i, i + 200)
      );
    }

    const out = [];

    for (
      let i = 0;
      i < lotes.length;
      i += concurrencia
    ) {
      const grupo =
        lotes.slice(
          i,
          i + concurrencia
        );

      const resultados =
        await Promise.all(
          grupo.map(
            (lote) =>
              query(
                soqlFn(
                  lote
                    .map((x) =>
                      quote
                        ? `'${x}'`
                        : x
                    )
                    .join(",")
                )
              )
          )
        );

      resultados.forEach(
        (r) =>
          out.push(
            ...(r.records || [])
          )
      );
    }

    return out;
  };

  const describe = (objeto) =>
    get(
      `${inst}/services/data/${API}/sobjects/${objeto}/describe`
    );

  return {
    query,
    queryAll,
    queryBatched,
    describe,
  };
}

// ------------------------------------------------------------
// Applications admitidas
// ------------------------------------------------------------
//
// IMPORTANTE:
//
// Esta consulta es independiente de Formulario_web__c.
//
// Por eso un admitido que no tenga formulario web
// NO desaparece.
//
// ------------------------------------------------------------

// Mail y telefonos del Contact de la Application, para el cruce
// con formularios sin DNI (match.js). Van como propiedades NO
// enumerables: JSON.stringify las ignora, asi que nunca salen en
// una respuesta de la API ni del MCP.
function conContacto(app, carrera, entrada) {
  const c = app.hed__Applicant__r || {};
  Object.defineProperties(entrada, {
    carreraSolicitud: { value: carrera ?? null, enumerable: false },
    emailContacto: { value: c.Email || null, enumerable: false },
    nombreContacto: { value: c.FirstName || null, enumerable: false },
    apellidoContacto: { value: c.LastName || null, enumerable: false },
    telefonosContacto: {
      value: [c.MobilePhone, c.Phone].filter(Boolean),
      enumerable: false,
    },
  });
  return entrada;
}

// API name del campo "Tipo de ingreso" de hed__Application__c.
// Se busca por etiqueta con el describe, para no adivinar el
// nombre: si se pidiera un campo inexistente, la consulta de
// admitidos fallaria entera. Se puede forzar con la variable
// CAMPO_TIPO_INGRESO. Si no se encuentra, se sigue sin el dato.
async function campoTipoDeIngreso(sf) {
  if (process.env.CAMPO_TIPO_INGRESO) {
    return process.env.CAMPO_TIPO_INGRESO;
  }

  try {
    const d = await sf.describe("hed__Application__c");
    const campo = (d.fields || []).find((f) =>
      /tipo\s+de\s+ingreso/i.test(f.label || "")
    );
    if (!campo) {
      console.warn("No se encontro el campo 'Tipo de ingreso' en hed__Application__c");
    }
    return campo?.name || null;
  } catch (err) {
    console.warn(`No se pudo leer el describe de hed__Application__c: ${err.message}`);
    return null;
  }
}

// Carrera de la Application. Igual que con "Tipo de ingreso",
// se busca con el describe para no pedir un campo inexistente:
// 1) CAMPO_CARRERA (variable de entorno), 2) un campo cuya
// etiqueta diga "carrera" o "programa" (si es lookup, se lee el
// Name del registro relacionado), 3) hed__Applying_To__c de EDA.
// Devuelve la expresion SOQL a pedir, o null si no hay campo.
async function campoCarrera(sf) {
  const aSoql = (f) =>
    f.type === "reference" && f.relationshipName
      ? `${f.relationshipName}.Name`
      : f.name;

  try {
    const d = await sf.describe("hed__Application__c");
    const campos = d.fields || [];

    if (process.env.CAMPO_CARRERA) {
      const f = campos.find((c) => c.name === process.env.CAMPO_CARRERA);
      return f ? aSoql(f) : process.env.CAMPO_CARRERA;
    }

    // Campos que hablan de la carrera de ANTES (ej. "Carrera que
    // cursó") o del tipo de programa no sirven: se descartan.
    const descartar = (c) =>
      /curs|anterior|previ|origen|tipo/i.test(c.label || "");

    const candidatos = campos.filter(
      (c) =>
        /carrera|programa|applying/i.test(`${c.label} ${c.name}`)
    );
    console.log(
      "Campos candidatos a carrera: " +
        candidatos.map((c) => `${c.name} (${c.label})`).join(", ")
    );

    const f =
      campos.find(
        (c) => /carrera/i.test(c.label || "") && !descartar(c)
      ) ||
      campos.find(
        (c) => /programa/i.test(c.label || "") && !descartar(c)
      ) ||
      campos.find((c) => c.name === "hed__Applying_To__c");

    if (!f) {
      console.warn("No se encontro el campo de carrera en hed__Application__c");
      return null;
    }
    console.log(`Carrera de la Application: ${f.name} (${f.label})`);
    return aSoql(f);
  } catch (err) {
    console.warn(`No se pudo leer el describe de hed__Application__c: ${err.message}`);
    return null;
  }
}

function leerCampo(obj, ruta) {
  return ruta
    .split(".")
    .reduce((o, k) => (o == null ? o : o[k]), obj);
}

async function cargarApplicationsAdmitidas(sf) {
  const campoTipoIngreso =
    await campoTipoDeIngreso(sf);

  const soqlCarrera =
    await campoCarrera(sf);

  const apps =
    await sf.queryAll(`
      SELECT
        Id,
        Name,
        hed__Applicant__c,
        hed__Applicant__r.Name,
        hed__Applicant__r.Numero_de_documento__c,
        hed__Applicant__r.Email,
        hed__Applicant__r.MobilePhone,
        hed__Applicant__r.Phone,
        hed__Applicant__r.FirstName,
        hed__Applicant__r.LastName,
        hed__Application_Status__c,
        hed__Application_Date__c,
        AnoLectivo__c,
        A_o_de_ingreso__c,
        Semestre__c,
        Tipo_de_Programa__c,
        Capita__c,
        Beca_aplicada__c,
        hed__Term__r.Name,
        OwnerId,
        ${campoTipoIngreso ? `${campoTipoIngreso},` : ""}
        ${soqlCarrera ? `${soqlCarrera},` : ""}
        CreatedDate

      FROM hed__Application__c

      WHERE
        hed__Application_Status__c IN (${ESTADOS_ADMITIDO_SOQL})

        AND Tipo_de_Programa__c = 'Grado'

      ORDER BY CreatedDate DESC
    `);

  // Una persona puede tener más de una Application.
  //
  // Para el conteo de admitidos usamos una persona
  // por término.

  const unique = new Map();

  for (const app of apps) {
    const dni =
      limpiarDni(
        app
          .hed__Applicant__r
          ?.Numero_de_documento__c
      );

    const contactId =
      app.hed__Applicant__c ||
      "";

    // Cohorte a partir de A_o_de_ingreso__c + Semestre__c.
    //
    // NO se usa AnoLectivo__c: es el campo que se desalinea
    // (hubo al menos un caso con AnoLectivo 2026 y el resto
    // de los campos en 2027). hed__Term__c está vacío en
    // todos los registros, así que tampoco sirve.
    const termino =
      cohorteDeApplication(app);

    const personaKey =
      contactId ||
      (
        esDniValido(dni)
          ? `DNI:${dni}`
          : `APP:${app.Id}`
      );

    const key =
      `${personaKey}|${
        termino || "SIN_TERMINO"
      }`;

    const capita =
      Number(
        app.Capita__c ?? 1
      ) || 0;

    const actual =
      unique.get(key);

    // Si hay duplicados,
    // conservamos el registro con mayor cápita.

    if (
      !actual ||
      capita > actual.capita
    ) {
      unique.set(key, conContacto(app, soqlCarrera ? leerCampo(app, soqlCarrera) : null, {
        idApplication: app.Id,

        numeroSolicitud:
          app.Name,

        idContacto:
          contactId || null,

        dni:
          esDniValido(dni)
            ? dni
            : null,

        nombreAlumno:
          app
            .hed__Applicant__r
            ?.Name ||
          "Sin Nombre",

        estado:
          app.hed__Application_Status__c ||
          "",

        fechaSolicitud:
          app.hed__Application_Date__c ||
          null,

        // Para admitidos-por-mes: si no hay fecha de solicitud,
        // se usa la creación de la Application.
        fechaCreacion:
          app.CreatedDate ||
          null,

        // Fecha de la decisión de admisión. Sólo tiene valor si
        // agregás hed__Application_Decision_Date__c al SELECT de
        // cargarApplicationsAdmitidas (ver README).
        fechaDecision:
          app.hed__Application_Decision_Date__c ||
          null,

        anoLectivo:
          app.AnoLectivo__c ??
          null,

        anoIngreso:
          app.A_o_de_ingreso__c ??
          null,

        semestre:
          app.Semestre__c ||
          null,

        tipoPrograma:
          app.Tipo_de_Programa__c ||
          null,

        // "Tipo de ingreso" (ej. Doble titulacion), si el campo
        // existe en la org. Ver campoTipoDeIngreso.
        tipoIngreso:
          campoTipoIngreso
            ? app[campoTipoIngreso] ?? null
            : null,

        becaAplicada:
          app.Beca_aplicada__c ??
          null,

        // Señal de datos inconsistentes: los dos años
        // deberían coincidir. Si no, el registro está mal
        // cargado en Salesforce.
        aniosDesalineados:
          app.AnoLectivo__c != null &&
          app.A_o_de_ingreso__c != null &&
          Number(app.AnoLectivo__c) !==
            Number(app.A_o_de_ingreso__c),

        capita,

        terminoOriginal:
          app.hed__Term__r?.Name ||
          null,

        termino,

        ownerId:
          app.OwnerId ||
          null,
      }));
    }
  }

  return Array.from(
    unique.values()
  );
}

// ------------------------------------------------------------
// Extracción completa
// ------------------------------------------------------------

export async function cargarLeads(
  opts = {}
) {
  const t0 = Date.now();

  const creds =
    await autenticar();

  const sf =
    crearCliente(creds);

  const ownerIn =
    ASESOR_IDS
      .map((i) => `'${i}'`)
      .join(",");

  const desde =
    opts.desde ||
    "2025-01-01T00:00:00Z";

  const filtroOwner =
    opts.todosLosAsesores
      ? ""
      : `AND OwnerId IN (${ownerIn})`;

  // ----------------------------------------------------------
  // IMPORTANTE:
  //
  // Ya NO filtramos aquí por SEMESTRES.
  //
  // Traemos los formularios y normalizamos su cohorte
  // después.
  //
  // ----------------------------------------------------------

  // UTM y evento: si la integracion no puede leer alguno de estos
  // campos, se repite la consulta sin ellos (la carga no falla).
  const camposUtm = `UTM_Source__c, UTM_Medium__c, UTM_Campaign__c,
        UTM_Content__c, UTM_Term__c, Nombre_del_Evento2__c, Id_del_evento__c,`;
  const consultaFormularios = (extra) =>
    sf.queryAll(`
      SELECT
        ${extra}
        Id,
        Nombres__c,
        Apellidos__c,
        N_mero_de_documento__c,
        Telefono__c,
        Correo_electronico__c,
        Colegio_Universidad__c,
        Origen_del_candidato__c,
        Beca_de_inter_s__c,
        Programas_de_interes__c,
        Cuando_Ingresarias__c,
        Comentario__c,
        Por_qu_quer_s_estudiar_en_la_UCEMA__c,
        Gestionado__c,
        Estado_del_Candidato2__c,
        Propietario_del_Candidato__c,
        C_mo_llegaste_a_nuestra_propuesta_educa__c,
        Area__c,
        Candidato__c,
        OwnerId,
        Owner.Name,
        CreatedDate,
        LastModifiedDate

      FROM Formulario_web__c

      WHERE CreatedDate >= ${desde}

      ${filtroOwner}

      ORDER BY CreatedDate DESC
    `);

  let records;
  try {
    records = await consultaFormularios(camposUtm);
  } catch (err) {
    if (!/INVALID_FIELD|No such column/i.test(err.message)) throw err;
    console.warn(`Campos UTM/evento no disponibles, se cargan sin ellos: ${err.message.slice(0, 200)}`);
    records = await consultaFormularios("");
  }

  // ----------------------------------------------------------
  // Applications reales de admitidos.
  // ----------------------------------------------------------

  const appsAdmitidas =
    await cargarApplicationsAdmitidas(
      sf
    );

  // ----------------------------------------------------------
  // IDs de candidatos
  // ----------------------------------------------------------

  const candidatoIds = [
    ...new Set(
      records
        .map(
          (r) =>
            r.Candidato__c
        )
        .filter(Boolean)
    ),
  ];

  const [
    leadRecs,
    cmRecs,
  ] = await Promise.all([
    sf.queryBatched(
      candidatoIds,
      (ids) =>
        `
          SELECT
            Id,
            Status

          FROM Lead

          WHERE Id IN (${ids})
        `
    ),

    sf.queryBatched(
      candidatoIds,
      (ids) =>
        `
          SELECT
            LeadId,
            Status,
            Campaign.Name,
            Motivo_desiste__c,
            Otros_motivos__c,
            Eligio_otra_Universidad_descripcion__c,
            Codigo_programa__c

          FROM CampaignMember

          WHERE
            LeadId IN (${ids})

          AND CampaignId NOT IN (
            SELECT Id
            FROM Campaign
            WHERE
              Name LIKE 'I - Posgrado%'
              OR Name LIKE 'I - Maestría%'
          )

          ORDER BY CreatedDate DESC
        `
    ),
  ]);

  const leadStatus = {};

  leadRecs.forEach(
    (r) => {
      leadStatus[r.Id] =
        r.Status || "";
    }
  );

  const cmMap = {};

  cmRecs.forEach(
    (r) => {
      const lid =
        r.LeadId;

      if (!cmMap[lid]) {
        cmMap[lid] = {
          best: "",
          camps: new Set(),

          // El motivo de desiste vive en CampaignMember, no en
          // Formulario_web__c ni en Lead.Status. Es por campaña:
          // alguien puede desistir de una carrera y seguir en
          // otra, cada una con su motivo.
          motivos: new Map(),
        };
      }

      // Solo se guarda el motivo de las membresías que
      // efectivamente desistieron. En las demás el campo suele
      // venir cargado de arrastre y no significa nada.
      if (
        (r.Status || "").toLowerCase() === "desiste" &&
        r.Motivo_desiste__c
      ) {
        cmMap[lid].motivos.set(
          r.Codigo_programa__c ||
            r.Campaign?.Name ||
            "sin_programa",
          {
            motivo: r.Motivo_desiste__c,
            detalle:
              r.Eligio_otra_Universidad_descripcion__c ||
              r.Otros_motivos__c ||
              null,
          }
        );
      }

      const camp =
        r.Campaign?.Name ||
        "";

      if (camp) {
        cmMap[lid].camps.add(
          camp
        );
      }

      if (
        estadoPri(
          r.Status || ""
        ) >
        estadoPri(
          cmMap[lid].best
        )
      ) {
        cmMap[lid].best =
          r.Status || "";
      }
    }
  );

  // ----------------------------------------------------------
  // Contactos asociados a los leads
  // ----------------------------------------------------------

  const dnis = [
    ...new Set(
      records
        .map(
          (r) =>
            limpiarDni(
              r.N_mero_de_documento__c
            )
        )
        .filter(
          esDniValido
        )
    ),
  ];

  const contactRecs =
    dnis.length
      ? await sf.queryBatched(
          dnis,

          (ids) =>
            `
              SELECT
                Id,
                Numero_de_documento__c,
                Admitido__c

              FROM Contact

              WHERE
                Numero_de_documento__c
                IN (${ids})
            `,

          {
            quote: false,
          }
        )
      : [];

  const contactByDni = {};
  const dniByContact = {};

  contactRecs.forEach(
    (c) => {
      const dni =
        limpiarDni(
          c.Numero_de_documento__c
        );

      if (!dni) {
        return;
      }

      contactByDni[dni] = {
        id: c.Id,
        admitido:
          c.Admitido__c === true,
      };

      dniByContact[c.Id] =
        dni;
    }
  );

  // ----------------------------------------------------------
  // Índices de Applications admitidas
  // ----------------------------------------------------------

  const appsByContactId =
    new Map();

  const appsByDni =
    new Map();

  for (
    const app
    of appsAdmitidas
  ) {
    if (app.idContacto) {
      if (
        !appsByContactId.has(
          app.idContacto
        )
      ) {
        appsByContactId.set(
          app.idContacto,
          []
        );
      }

      appsByContactId
        .get(app.idContacto)
        .push(app);
    }

    if (app.dni) {
      if (
        !appsByDni.has(
          app.dni
        )
      ) {
        appsByDni.set(
          app.dni,
          []
        );
      }

      appsByDni
        .get(app.dni)
        .push(app);
    }
  }

  // ----------------------------------------------------------
  // Feedback
  // ----------------------------------------------------------

  const contactIdsSet =
    new Set();

  for (
    const r
    of records
  ) {
    const dni =
      limpiarDni(
        r.N_mero_de_documento__c
      );

    const c =
      contactByDni[dni];

    if (!c) {
      continue;
    }

    const conv =
      estadoPri(
        cmMap[
          r.Candidato__c
        ]?.best || ""
      ) === 7 ||

      (
        r.Estado_del_Candidato2__c ||
        ""
      ).toLowerCase() ===
        "qualified";

    const esAdmitidoReal =
      c.admitido ||
      appsByDni.has(dni) ||
      appsByContactId.has(c.id);

    if (
      esAdmitidoReal ||
      conv
    ) {
      contactIdsSet.add(
        c.id
      );
    }
  }

  const contactIds =
    [...contactIdsSet];

  const notaByDni = {};

  if (
    contactIds.length
  ) {
    const fbRecs =
      await sf.queryBatched(
        contactIds,

        (ids) =>
          `
            SELECT
              Contacto__c,
              Feedback__c,
              CreatedDate

            FROM Feedback__c

            WHERE
              Contacto__c
              IN (${ids})

            ORDER BY CreatedDate DESC
          `
      );

    fbRecs.forEach(
      (f) => {
        const dni =
          dniByContact[
            f.Contacto__c
          ];

        if (
          !dni ||
          notaByDni[dni] != null
        ) {
          return;
        }

        const n =
          extractNota(
            f.Feedback__c
          );

        if (
          n != null
        ) {
          notaByDni[dni] =
            n;
        }
      }
    );
  }

  // ----------------------------------------------------------
  // Transformación de leads
  // ----------------------------------------------------------

  const enmascarar =
    process.env.ENMASCARAR_PII !==
    "false";

  const campanasDescartadas =
    new Set();

  // Indice por nombre de los admitidos, para recuperar el
  // formulario que se cargo sin DNI (ver match.js).
  const indiceNombres =
    indexarAppsPorNombre(
      appsAdmitidas
    );

  const indiceContacto =
    indexarAppsPorContacto(
      appsAdmitidas
    );

  let dnisInferidos = 0;
  const dnisInferidosPor = {
    nombre: 0,
    email: 0,
    telefono: 0,
  };

  const leads =
    records.map(
      (r) => {
        const cm =
          cmMap[
            r.Candidato__c
          ] || {
            best: "",
            camps: new Set(),
          };

        const camps =
          Array.from(
            cm.camps
          );

        let estado =
          r.Estado_del_Candidato2__c ||
          "";

        const ls =
          normalizeStatus(
            leadStatus[
              r.Candidato__c
            ] || ""
          );

        if (
          estadoPri(ls) >
          estadoPri(estado)
        ) {
          estado = ls;
        }

        if (
          estadoPri(cm.best) >
          estadoPri(estado)
        ) {
          estado =
            cm.best;
        }

        const progs =
          new Set();

        (
          r.Programas_de_interes__c ||
          ""
        )
          .split(/[,;]/)
          .map(
            (p) => p.trim()
          )
          .filter(
            esProgramaValido
          )
          .forEach(
            (p) =>
              progs.add(p)
          );

        camps
          .map(extractProg)
          .forEach(
            (p) => {
              if (!p) {
                return;
              }

              if (
                esProgramaValido(p)
              ) {
                progs.add(p);
              } else {
                campanasDescartadas.add(
                  p
                );
              }
            }
          );

        let dni =
          limpiarDni(
            r.N_mero_de_documento__c
          );

        // Sin DNI valido: se intenta por nombre contra los
        // admitidos. Solo si coincide con UNA persona.
        let dniInferido =
          false;

        if (
          !esDniValido(dni)
        ) {
          const inf =
            inferirDniPorNombre(
              r,
              indiceNombres
            );

          if (inf) {
            dni =
              inf.dni;
            dniInferido =
              "nombre";
          }
        }

        // Despues del nombre: mail y, por ultimo, telefono.
        if (
          !esDniValido(dni)
        ) {
          const inf =
            inferirDniPorContacto(
              r,
              indiceContacto
            );

          if (inf) {
            dni =
              inf.dni;
            dniInferido =
              inf.metodo;
          }
        } else if (
          !dniInferido &&
          !appsByDni.has(dni)
        ) {
          // DNI valido pero de nadie admitido (puede estar mal
          // tipeado): mail/telefono solo si tambien comparten
          // parte del nombre.
          const inf =
            inferirDniPorContacto(
              r,
              indiceContacto
            );

          if (
            inf &&
            compartenNombre(r, inf.app)
          ) {
            dni =
              inf.dni;
            dniInferido =
              inf.metodo;
          }
        }

        if (dniInferido) {
          dnisInferidos++;
          dnisInferidosPor[dniInferido]++;
        }

        const contactInfo =
          contactByDni[dni];

        const aplicaciones =
          appsByDni.get(dni) ||
          (
            contactInfo?.id
              ? appsByContactId.get(
                  contactInfo.id
                )
              : []
          ) ||
          [];

        const esAdmitido =
          contactInfo?.admitido === true ||
          aplicaciones.length > 0;

        // Para el registro del lead
        // tomamos la application compatible
        // con su cohorte, si existe.
        //
        // Si no, la primera disponible.

        const cohorteLead =
          normalizarTermino(
            r.Cuando_Ingresarias__c
          );

        const appCompatible =
          aplicaciones.find(
            (app) =>
              terminosCompatibles(
                cohorteLead,
                app.termino
              )
          ) ||
          aplicaciones[0];

        const capita =
          esAdmitido
            ? Number(
                appCompatible?.capita ??
                1
              ) || 0
            : 0;

        const item =
          transformar(
            r,
            {
              programa:
                Array.from(
                  progs
                ).join(", "),

              estado,

              campanas:
                camps,

              nota:
                notaByDni[dni] ??
                null,

              admitido:
                esAdmitido,

              motivos:
                cm.motivos,
            },

            {
              enmascarar,
            }
          );

        item.dni =
          dni || null;

        // Telefono y mail sin enmascarar, como propiedades NO
        // enumerables: no se serializan en ninguna respuesta. Solo
        // los usa buscar_leads con telefonoCompleto=true, si
        // PERMITIR_TELEFONO_COMPLETO lo habilita.
        Object.defineProperties(item, {
          telefonoSinMascara: {
            value: maskTel(r.Telefono__c, false) || null,
            enumerable: false,
          },
          emailSinMascara: {
            value: (r.Correo_electronico__c || "").trim() || null,
            enumerable: false,
          },
        });

        item.idCandidato =
          r.Candidato__c ||
          null;

        item.cohorteOriginal =
          r.Cuando_Ingresarias__c ||
          null;

        item.cohorte =
          cohorteLead ||
          item.cohorte ||
          null;

        item.dniInferido =
          dniInferido;

        item.formularioInscripcion =
          esFormularioInscripcion(
            r.CreatedDate,
            aplicaciones
          );

        // Formulario sin semestre valido de alguien admitido:
        // toma la cohorte de su admision. Antes quedaba en
        // "sin_semestre" y no entraba en ningun cruce.
        const cohorteValida =
          !!terminoInfo(
            cohorteLead
          ).ano;

        item.cohorteInferida =
          false;

        if (
          !cohorteValida &&
          appCompatible?.termino
        ) {
          item.cohorte =
            appCompatible.termino;

          item.cohorteInferida =
            true;
        }

        item.idContacto =
          contactInfo?.id ||
          null;

        item.capita =
          capita;

        // Beca de la Application compatible (null si no hay).
        item.becaAplicada =
          appCompatible?.becaAplicada ??
          null;

        // Feria comprada: se decide aca porque el comentario
        // no se guarda en el lead.
        Object.assign(
          item,
          datosFeria(r, camps)
        );

        if (
          appCompatible
        ) {
          item.idApplication =
            appCompatible.idApplication;

          item.terminoAdmitido =
            appCompatible.termino;

          item.terminoAdmitidoOriginal =
            appCompatible.terminoOriginal;

          item.matchTermino =
            tipoMatchTermino(
              item.cohorteInferida
                ? item.cohorte
                : cohorteLead,
              appCompatible.termino
            );
        } else {
          item.idApplication =
            null;

          item.terminoAdmitido =
            null;

          item.terminoAdmitidoOriginal =
            null;

          item.matchTermino =
            "sin_application";
        }

        return item;
      }
    );

  // Origen por persona (solo feria, primero feria, etc.).
  // Usa todos los formularios cargados, de cualquier cohorte.
  enriquecerPersonas(
    leads
  );

  const embudoGlobal =
    contarEmbudo(
      leads
    );

  // ----------------------------------------------------------
  // Diagnóstico del match
  // ----------------------------------------------------------

  // Incluye los DNI inferidos por nombre (match.js).
  const leadDniSet =
    new Set(
      leads
        .map(
          (l) =>
            limpiarDni(
              l.dni
            )
        )
        .filter(
          esDniValido
        )
    );

  const admitidosConLead =
    appsAdmitidas.filter(
      (app) =>
        (
          app.dni &&
          leadDniSet.has(
            app.dni
          )
        ) ||

        (
          app.idContacto &&
          contactRecs.some(
            (c) =>
              c.Id ===
              app.idContacto
          )
        )
    );

  const admitidosSinLead =
    appsAdmitidas.filter(
      (app) =>
        !admitidosConLead.some(
          (x) =>
            x.idApplication ===
            app.idApplication
        )
    );

  const capitasAdmitidos =
    appsAdmitidas.reduce(
      (sum, a) =>
        sum +
        (
          Number(
            a.capita
          ) || 0
        ),
      0
    );

  const capitasConLead =
    admitidosConLead.reduce(
      (sum, a) =>
        sum +
        (
          Number(
            a.capita
          ) || 0
        ),
      0
    );

  return {
    cargadoEn:
      new Date().toISOString(),

    duracionMs:
      Date.now() - t0,

    desde,

    todosLosAsesores:
      !!opts.todosLosAsesores,

    piiEnmascarada:
      enmascarar,

    leads,

    // NUEVO:
    // universo independiente de
    // Applications admitidas.

    admitidosSalesforce:
      appsAdmitidas,

    embudoGlobal,

    tasasGlobales:
      tasas(
        embudoGlobal
      ),

    porCohorte:
      agregarPorCohorte(
        leads
      ),

    diagnostico: {
      totalRegistros:
        records.length,

      conDniValido:
        dnis.length,

      sinDniValido:
        records.length -
        dnis.length,

      contactosEncontrados:
        contactRecs.length,

      admitidosSalesforce:
        appsAdmitidas.length,

      capitasAdmitidosSalesforce:
        +capitasAdmitidos.toFixed(2),

      admitidosConLead:
        admitidosConLead.length,

      capitasAdmitidosConLead:
        +capitasConLead.toFixed(2),

      admitidosSinLead:
        admitidosSinLead.length,

      capitasAdmitidosSinLead:
        +(
          capitasAdmitidos -
          capitasConLead
        ).toFixed(2),

      admitidosDetectadosEnLeads:
        leads.filter(
          (l) =>
            l.admitido
        ).length,

      feedbacksConNota:
        Object.keys(
          notaByDni
        ).length,

      // Formularios sin DNI recuperados por nombre (match.js).
      dnisInferidos,
      dnisInferidosPor,
    },

    campanasDescartadas:
      Array.from(
        campanasDescartadas
      ).sort(),
  };
}

// ------------------------------------------------------------
// Consulta estructurada de Applications admitidas
// ------------------------------------------------------------

export async function buscarAdmitidos(
  opts = {}
) {
  const creds =
    await autenticar();

  const sf =
    crearCliente(creds);

  // Estados explicitos, no comodines.
  //
  // LIKE '%Admi%' arrastraba 'Admit' (vocabulario legacy),
  // 'Admitido Revertido' y 'Baja antes de admitido'.
  let whereClauses = [
    `hed__Application_Status__c IN (${ESTADOS_ADMITIDO_SOQL})`,

    // hed__Term__c está vacío en todos los registros, así que
    // los filtros NOT hed__Term__r.Name LIKE '%Posgrado%' no
    // filtraban nada. Este campo sí tiene datos.
    `Tipo_de_Programa__c = 'Grado'`,
  ];

  if (
    opts.termino ||
    opts.term
  ) {
    const input =
      opts.termino ||
      opts.term;

    const info =
      terminoInfo(input);

    if (
      info.ano &&
      info.semestre
    ) {
      // Buscamos por las representaciones
      // conocidas:
      //
      // AnoLectivo + variantes del Term.

      whereClauses.push(
        `A_o_de_ingreso__c = ${Number(
          info.ano
        )}`
      );

      whereClauses.push(
        `Semestre__c = '${semestreSoql(
          info.semestre
        )}'`
      );
    } else if (
      info.ano
    ) {
      whereClauses.push(
        `A_o_de_ingreso__c = ${Number(
          info.ano
        )}`
      );
    }
  } else if (
    opts.ano
  ) {
    const anoNum =
      Number(opts.ano);

    if (
      Number.isFinite(
        anoNum
      )
    ) {
      whereClauses.push(
        `A_o_de_ingreso__c = ${anoNum}`
      );
    }
  }

  if (
    opts.nombre
  ) {
    const nombreLimpio =
      String(
        opts.nombre
      ).replace(
        /'/g,
        "\\'"
      );

    whereClauses.push(
      `
        hed__Applicant__r.Name
        LIKE '%${nombreLimpio}%'
      `
    );
  }

  if (
    opts.capita_min !==
    undefined &&
    opts.capita_min !==
    null
  ) {
    whereClauses.push(
      `Capita__c >= ${Number(
        opts.capita_min
      )}`
    );
  }

  if (
    opts.capita_max !==
    undefined &&
    opts.capita_max !==
    null
  ) {
    whereClauses.push(
      `Capita__c <= ${Number(
        opts.capita_max
      )}`
    );
  }

  // Los cuatro filtros NOT hed__Term__r.Name que había acá
  // se eliminaron: el campo está vacío en el 100% de los
  // registros, así que no excluían nada. La exclusión de
  // posgrado ahora se hace arriba con Tipo_de_Programa__c.

  const limite =
    Math.min(
      opts.limite || 200,
      500
    );

  const offset =
    Math.max(
      opts.offset || 0,
      0
    );

  const query = `
    SELECT
      Id,
      Name,
      hed__Applicant__c,
      hed__Applicant__r.Name,
      hed__Applicant__r.Numero_de_documento__c,
      hed__Application_Status__c,
      hed__Application_Date__c,
      AnoLectivo__c,
      A_o_de_ingreso__c,
      Semestre__c,
      Tipo_de_Programa__c,
      Capita__c,
      Beca_aplicada__c,
      hed__Term__r.Name,
      OwnerId

    FROM hed__Application__c

    WHERE
      ${whereClauses.join(
        " AND "
      )}

    ORDER BY CreatedDate DESC

    LIMIT ${limite}

    OFFSET ${offset}
  `;

  const data =
    await sf.query(
      query
    );

  const records =
    data.records || [];

  const admitidos =
    records.map(
      (r) => ({
        idApplication:
          r.Id,

        numeroSolicitud:
          r.Name,

        idContacto:
          r.hed__Applicant__c,

        dni:
          limpiarDni(
            r
              .hed__Applicant__r
              ?.Numero_de_documento__c
          ) || null,

        nombreAlumno:
          r
            .hed__Applicant__r
            ?.
              Name ||
          "Sin Nombre",

        estado:
          r.hed__Application_Status__c,

        fechaSolicitud:
          r.hed__Application_Date__c,

        anoLectivo:
          r.AnoLectivo__c ??
          null,

        anoIngreso:
          r.A_o_de_ingreso__c ??
          null,

        semestre:
          r.Semestre__c ||
          null,

        tipoPrograma:
          r.Tipo_de_Programa__c ||
          null,

        becaAplicada:
          r.Beca_aplicada__c ??
          null,

        aniosDesalineados:
          r.AnoLectivo__c != null &&
          r.A_o_de_ingreso__c != null &&
          Number(r.AnoLectivo__c) !==
            Number(r.A_o_de_ingreso__c),

        capita:
          Number(
            r.Capita__c ?? 0
          ) || 0,

        terminoOriginal:
          r.hed__Term__r
            ?.Name ||
          null,

        termino:
          cohorteDeApplication(r),
      })
    );

  const totalCapitas =
    admitidos.reduce(
      (acc, r) =>
        acc +
        (
          Number(
            r.capita
          ) || 0
        ),
      0
    );

  return {
    totalAdmitidos:
      admitidos.length,

    totalCapitas:
      +totalCapitas.toFixed(2),

    offset,

    limite,

    admitidos,
  };
}

// ------------------------------------------------------------
// Resumen REAL de admitidos + match contra leads
// ------------------------------------------------------------

export function resumirAdmitidosCapitas(
  opts = {},
  sesionActiva = null
) {
  if (!sesionActiva) {
    throw new Error(
      "No hay una sesión activa del funnel cargada en memoria."
    );
  }

  const termInput =
    opts.termino ||
    opts.term ||
    null;

  const anoInput =
    opts.ano ||
    opts.year ||
    null;

  const terminoBuscado =
    termInput
      ? normalizarTermino(
          termInput
        )
      : null;

  const anoBuscado =
    anoInput
      ? String(
          anoInput
        ).trim()
      : null;

  const apps =
    Array.isArray(
      sesionActiva
        .admitidosSalesforce
    )
      ? sesionActiva
          .admitidosSalesforce
      : [];

  let admitidos =
    apps;

  // ----------------------------------------------------------
  // Filtrado correcto sobre Applications,
  // no sobre leads.
  // ----------------------------------------------------------

  if (
    terminoBuscado
  ) {
    admitidos =
      admitidos.filter(
        (a) =>
          terminosCompatibles(
            terminoBuscado,
            a.termino
          )
      );
  } else if (
    anoBuscado
  ) {
    admitidos =
      admitidos.filter(
        (a) =>
          terminoInfo(
            a.termino
          ).ano ===
          anoBuscado
      );
  }

  // ----------------------------------------------------------
  // Leads que se usarán para el matching
  // ----------------------------------------------------------

  // Se cruza contra TODOS los leads, de cualquier cohorte.
  //
  // Antes se filtraban por la cohorte pedida ANTES de buscar el
  // DNI: un admitido 2027S1 cuyo formulario decia 2026S2, 2028 o
  // no tenia semestre quedaba "sin lead". El match de abajo ya
  // prefiere el formulario de termino compatible y, si no hay,
  // usa otro y lo marca con matchTermino "sin_match" y confianza
  // "baja".
  const leads =
    Array.isArray(
      sesionActiva.leads
    )
      ? sesionActiva.leads
      : [];

  // ----------------------------------------------------------
  // Índices de leads
  // ----------------------------------------------------------

  const leadsByDni =
    new Map();

  const leadsByContact =
    new Map();

  for (
    const lead
    of leads
  ) {
    const dni =
      limpiarDni(
        lead.dni
      );

    if (dni) {
      if (
        !leadsByDni.has(
          dni
        )
      ) {
        leadsByDni.set(
          dni,
          []
        );
      }

      leadsByDni
        .get(dni)
        .push(lead);
    }

    if (
      lead.idContacto
    ) {
      if (
        !leadsByContact.has(
          lead.idContacto
        )
      ) {
        leadsByContact.set(
          lead.idContacto,
          []
        );
      }

      leadsByContact
        .get(
          lead.idContacto
        )
        .push(lead);
    }
  }

  // ----------------------------------------------------------
  // Match
  // ----------------------------------------------------------

  const resultado =
    admitidos.map(
      (app) => {
        let lead = null;

        let metodoMatch =
          "sin_match";

        let matchTermino =
          "sin_match";

        let confianza =
          "sin_match";

        const candidatos = [
          ...(app.dni
            ? leadsByDni.get(
                app.dni
              ) || []
            : []),

          ...(app.idContacto
            ? leadsByContact.get(
                app.idContacto
              ) || []
            : []),
        ];

        // Evitar duplicados.
        const candidatosUnicos =
          [
            ...new Map(
              candidatos.map(
                (l) => [
                  l.idCandidato ||
                  l.id ||
                  `${l.dni}|${l.createdDate}`,
                  l,
                ]
              )
            ).values(),
          ];

        // Primero preferimos un match
        // cuyo término sea compatible.

        const compatible =
          candidatosUnicos.find(
            (l) =>
              terminosCompatibles(
                app.termino,

                l.cohorte ||
                l.cuandoIngresaria ||
                l.termino
              )
          );

        if (
          compatible
        ) {
          lead =
            compatible;
        } else if (
          candidatosUnicos.length
        ) {
          // Hay una persona coincidente,
          // pero el término no coincide.

          lead =
            candidatosUnicos[0];
        }

        if (lead) {
          const dniLead =
            limpiarDni(
              lead.dni
            );

          if (
            app.dni &&
            dniLead &&
            app.dni ===
              dniLead &&
            lead.dniInferido
          ) {
            // El formulario no tenia DNI (o no era de un admitido):
            // se recupero por nombre, mail o telefono.
            metodoMatch =
              lead.dniInferido === true
                ? "nombre"
                : lead.dniInferido;
          } else if (
            app.dni &&
            dniLead &&
            app.dni ===
              dniLead
          ) {
            metodoMatch =
              "dni";
          } else if (
            app.idContacto &&
            lead.idContacto &&
            app.idContacto ===
              lead.idContacto
          ) {
            metodoMatch =
              "contactId";
          } else {
            metodoMatch =
              "persona";
          }

          matchTermino =
            tipoMatchTermino(
              app.termino,

              lead.cohorte ||
              lead.cuandoIngresaria ||
              lead.termino
            );

          if (
            metodoMatch ===
              "dni" &&
            matchTermino ===
              "termino_normalizado"
          ) {
            confianza =
              "alta";
          } else if (
            matchTermino !==
            "sin_match"
          ) {
            confianza =
              "media";
          } else {
            confianza =
              "baja";
          }
        }

        return {
          ...app,

          tieneLead:
            !!lead,

          idCandidato:
            lead?.idCandidato ||
            null,

          leadNombre:
            lead?.nombre ||
            null,

          leadCohorteOriginal:
            lead?.cohorteOriginal ||
            lead?.cuandoIngresaria ||
            lead?.cohorte ||
            null,

          metodoMatch,

          matchTermino,

          confianza,

          formularioInscripcion:
            lead?.formularioInscripcion ||
            false,

          // El detalle sale de /admitidos/sin-match, que consulta
          // Salesforce en vivo.
          // Doble titulacion: se inscriben sin formulario web, asi
          // que no tener formulario es lo esperable.
          motivoSinMatch:
            lead
              ? null
              : /doble/i.test(
                    String(app.tipoIngreso || "")
                  )
                ? "doble_titulacion"
                : "sin_formulario_en_sesion",
        };
      }
    );

  // ----------------------------------------------------------
  // Totales
  // ----------------------------------------------------------

  const totalAdmitidos =
    resultado.length;

  const totalCapitas =
    resultado.reduce(
      (sum, a) =>
        sum +
        (
          Number(
            a.capita
          ) || 0
        ),
      0
    );

  const conLead =
    resultado.filter(
      (a) =>
        a.tieneLead
    );

  const sinLead =
    resultado.filter(
      (a) =>
        !a.tieneLead
    );

  const capitasConLead =
    conLead.reduce(
      (sum, a) =>
        sum +
        (
          Number(
            a.capita
          ) || 0
        ),
      0
    );

  const capitasSinLead =
    sinLead.reduce(
      (sum, a) =>
        sum +
        (
          Number(
            a.capita
          ) || 0
        ),
      0
    );

  // ----------------------------------------------------------
  // Desglose por término
  // ----------------------------------------------------------

  const desgloseMap =
    {};

  for (
    const a
    of resultado
  ) {
    const coh =
      normalizarTermino(
        a.termino
      ) ||
      "SIN_TERMINO";

    if (
      !desgloseMap[coh]
    ) {
      desgloseMap[coh] = {
        totalAdmitidos:
          0,

        totalCapitas:
          0,
      };
    }

    desgloseMap[coh]
      .totalAdmitidos++;

    desgloseMap[coh]
      .totalCapitas +=
        Number(
          a.capita
        ) || 0;
  }

  const desglosePorTermino =
    Object.entries(
      desgloseMap
    )
      .sort(
        ([a], [b]) =>
          a.localeCompare(b)
      )
      .map(
        ([
          termino,
          data,
        ]) => ({
          termino,

          totalAdmitidos:
            data.totalAdmitidos,

          totalCapitas:
            +data.totalCapitas.toFixed(
              2
            ),
        })
      );

  // ----------------------------------------------------------
  // Diagnóstico de tipos de match
  // ----------------------------------------------------------

  const tiposMatch = {
    dni:
      resultado.filter(
        (a) =>
          a.metodoMatch ===
          "dni"
      ).length,

    contactId:
      resultado.filter(
        (a) =>
          a.metodoMatch ===
          "contactId"
      ).length,

    persona:
      resultado.filter(
        (a) =>
          a.metodoMatch ===
          "persona"
      ).length,

    nombre:
      resultado.filter(
        (a) =>
          a.metodoMatch ===
          "nombre"
      ).length,

    email:
      resultado.filter(
        (a) =>
          a.metodoMatch ===
          "email"
      ).length,

    telefono:
      resultado.filter(
        (a) =>
          a.metodoMatch ===
          "telefono"
      ).length,

    sinMatch:
      resultado.filter(
        (a) =>
          !a.tieneLead &&
          a.motivoSinMatch !==
            "doble_titulacion"
      ).length,

    dobleTitulacion:
      resultado.filter(
        (a) =>
          a.motivoSinMatch ===
          "doble_titulacion"
      ).length,
  };

  const terminosMatch = {
    exacto:
      resultado.filter(
        (a) =>
          a.matchTermino ===
          "termino_normalizado"
      ).length,

    anoGenerico:
      resultado.filter(
        (a) =>
          a.matchTermino ===
          "anio_generico"
      ).length,

    distinto:
      resultado.filter(
        (a) =>
          a.tieneLead &&
          a.matchTermino ===
            "sin_match"
      ).length,
  };

  return {
    filtroAplicado:
      terminoBuscado
        ? `Término ${terminoBuscado}`
        : anoBuscado
          ? `Año ${anoBuscado}`
          : "Todos",

    totalAdmitidos,

    totalCapitas:
      +totalCapitas.toFixed(
        2
      ),

    matching: {
      admitidosConLead:
        conLead.length,

      admitidosSinLead:
        sinLead.length,

      capitasConLead:
        +capitasConLead.toFixed(
          2
        ),

      capitasSinLead:
        +capitasSinLead.toFixed(
          2
        ),

      porcentajeAdmitidosConLead:
        totalAdmitidos
          ? +(
              100 *
              conLead.length /
              totalAdmitidos
            ).toFixed(1)
          : 0,

      porcentajeCapitasConLead:
        totalCapitas
          ? +(
              100 *
              capitasConLead /
              totalCapitas
            ).toFixed(1)
          : 0,

      tiposMatch,

      terminosMatch,
    },

    desglosePorTermino,

    // Los devolvemos para poder auditar
    // los casos problemáticos.

    admitidos:
      resultado,
  };
}
