// ============================================================
// mcp.js — capa MCP sobre la API REST existente
// ============================================================
//
// Las herramientas NO reimplementan logica: llaman a los mismos
// endpoints que ya usas. Si manana cambias /admitidos, la
// herramienta sigue el cambio sola.
//
// Se monta desde server.js con montarMcp(app, auth).
// ============================================================

import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

// ------------------------------------------------------------
// Cliente interno
// ------------------------------------------------------------
// Llama al propio servidor por loopback. El token va en el
// header porque auth() lo acepta de las dos formas.
// ------------------------------------------------------------

async function llamar(ruta, params = {}, metodo = "GET", cuerpo = null) {
  const puerto = process.env.PORT || 3000;

  const url = new URL(
    ruta,
    `http://127.0.0.1:${puerto}`
  );

  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, String(v));
  }

  const res = await fetch(url, {
    method: metodo,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.MCP_TOKEN}`,
    },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });

  const texto = await res.text();

  try {
    return JSON.parse(texto);
  } catch {
    return {
      error: `Respuesta no-JSON de ${ruta}`,
      status: res.status,
      cuerpo: texto.slice(0, 500),
    };
  }
}

const salida = (obj) => ({
  content: [
    {
      type: "text",
      text: JSON.stringify(obj, null, 2),
    },
  ],
});

// Booleano tolerante: acepta true/false o el texto "true"/"1",
// porque algunos clientes MCP mandan los booleanos como string.
const bool = z
  .union([z.boolean(), z.string()])
  .nullable()
  .optional()
  .transform((v) => v === true || v === "true" || v === "1");

// Filtros de cohorte compartidos
const filtroCohorte = {
  termino: z
    .string()
    .nullish()
    .describe(
      "Cohorte: '2027S1', '2027SEM1' o '2026S2'. Es el filtro preferido."
    ),

  ano: z
    .string()
    .nullish()
    .describe(
      "Año de ingreso, ej. '2027'. Menos preciso que termino: incluye ambos semestres."
    ),
};

// Filtros de atribucion compartidos por agregados y buscar_leads
const filtrosAtribucion = {
  utmSource: z.string().nullish().describe("UTM Source del formulario o parte, ej. 'facebook', 'google'."),
  utmMedium: z.string().nullish().describe("UTM Medium o parte, ej. 'cpc'."),
  utmCampaign: z.string().nullish().describe("UTM Campaign o parte."),
  utmContent: z.string().nullish().describe("UTM Content o parte."),
  nombreEvento: z.string().nullish().describe("Nombre del evento o parte, ej. 'Open House'."),
  colegio: z
    .string()
    .nullish()
    .describe("Colegio o parte del nombre, sin importar tildes."),

  admitido: z
    .enum(["si", "no", "cualquiera"])
    .nullish()
    .describe(
      "'si' = admitido EN EL TERMINO del formulario (comparable con los admitidos directos de Salesforce). 'cualquiera' = admitido en cualquier termino. 'no' = no admitido."
    ),

  feriaComprada: z
    .enum(["si", "no", "no_aplica"])
    .nullish()
    .describe(
      "Formulario de feria/evento donde UCEMA no estuvo (feria comprada). 'no_aplica' = no es formulario de feria/evento."
    ),

  tipoFormularios: z
    .string()
    .nullish()
    .describe(
      "Recorrido de la persona en TODOS sus formularios: solo_evento, primero_evento, evento_posterior, sin_evento. Acepta varios separados por coma."
    ),

  soloFeriaComprada: z
    .enum(["si", "no"])
    .nullish()
    .describe(
      "'si' = la persona solo tiene formularios de feria/evento y todos son de ferias compradas."
    ),

  primerOrigen: z
    .string()
    .nullish()
    .describe("Origen del primer formulario de la persona."),

  calidad: z
    .string()
    .nullish()
    .describe(
      "Nivel de calidad: alta, media, media_baja, mala. Acepta varios separados por coma. Se mide contra terminoObjetivo o el termino filtrado (default 2027S1)."
    ),

  contactabilidad: z
    .string()
    .nullish()
    .describe(
      "con_respuesta, sin_respuesta o nuevo. Acepta varios separados por coma."
    ),

  campana: z
    .string()
    .nullish()
    .describe(
      "Campaña de Salesforce o parte del nombre, sin importar tildes. Ej. 'I - Ciencias Politicas', 'Ferias compradas'."
    ),

  porPersona: z
    .boolean()
    .nullish()
    .describe(
      "true = un registro por persona (DNI o candidato), el formulario mas antiguo que pase los filtros. Usar para contar personas y no formularios."
    ),
};

// ------------------------------------------------------------
// Servidor MCP
// ------------------------------------------------------------

function crearServidor() {
  const server = new McpServer({
    name: "ucema-funnel",
    version: "4.0.0",
  });

  // ── estado_sesion ─────────────────────────────────────────
  server.registerTool(
    "estado_sesion",
    {
      title: "Estado de la sesión",
      description:
        "Indica si hay datos de Salesforce cargados en memoria, cuántos leads y admitidos hay, y cuándo se cargaron. Usar SIEMPRE primero si no se sabe si hay datos disponibles.",
      inputSchema: {},
    },
    async () => salida(await llamar("/estado"))
  );

  // ── cohortes ──────────────────────────────────────────────
  server.registerTool(
    "cohortes",
    {
      title: "Cohortes disponibles",
      description:
        "Lista las cohortes (año + semestre) presentes en los datos cargados, con sus volúmenes. Usar para saber qué períodos se pueden consultar antes de filtrar por uno.",
      inputSchema: {},
    },
    async () => salida(await llamar("/cohortes"))
  );

  // ── admitidos ─────────────────────────────────────────────
  server.registerTool(
    "admitidos",
    {
      title: "Admitidos y cápitas",
      description:
        "Cantidad de admitidos y suma de cápitas, filtrable por cohorte. La cápita es fraccionaria: refleja el arancel neto tras la beca (0,70 = beca del 30%). Usar para preguntas de volumen de admisiones.",
      inputSchema: {
        ...filtroCohorte,

        capita_min: z
          .string()
          .nullish()
          .describe("Cápita mínima, ej. '0.5'"),

        capita_max: z
          .string()
          .nullish()
          .describe("Cápita máxima, ej. '1'"),

        nombre: z
          .string()
          .nullish()
          .describe("Filtra por nombre o parte del nombre del alumno"),

        incluirDetalle: z
          .boolean()
          .nullish()
          .describe(
            "true devuelve también los registros individuales. Default false."
          ),
      },
    },
    async (a) =>
      salida(
        await llamar("/admitidos", {
          ...a,
          incluirDetalle: a.incluirDetalle ? "true" : "false",
        })
      )
  );

  // ── admitidos_lista ───────────────────────────────────────
  server.registerTool(
    "admitidos_lista",
    {
      title: "Listado de admitidos",
      description:
        "Devuelve los admitidos individuales de una cohorte, con nombre, estado, cápita y beca. Usar para casos concretos, no para totales — para eso está 'admitidos'.",
      inputSchema: {
        ...filtroCohorte,
        datosContacto: bool.describe("true = agrega nombre, apellido, carrera de la solicitud, DNI, mail y telefono completos del contacto de la solicitud. Solo funciona si el servidor tiene PERMITIR_TELEFONO_COMPLETO=true; si no, responde 403."),
      },
    },
    async (a) => salida(await llamar("/admitidos/lista", a))
  );

  // ── admitidos_por_mes ─────────────────────────────────────
  server.registerTool(
    "admitidos_por_mes",
    {
      title: "Admitidos por mes",
      description:
        "Admitidos de una cohorte contados por mes (fecha de decisión, de solicitud o de creación de la Application, la mejor disponible), con acumulado. Sin datos personales. Usar para comparar campañas al mismo punto del año y para proyectar.",
      inputSchema: {
        ...filtroCohorte,

        campoFecha: z
          .enum(["fechaDecision", "fechaSolicitud", "fechaCreacion"])
          .nullish()
          .describe("Forzar qué fecha usar. Por defecto se elige sola."),
      },
    },
    async (a) => salida(await llamar("/admitidos/por-mes", a))
  );

  // ── admitidos_salesforce ──────────────────────────────────
  server.registerTool(
    "admitidos_salesforce",
    {
      title: "Admitidos en vivo desde Salesforce",
      description:
        "Consulta admitidos directamente contra Salesforce, sin usar la sesión en memoria. Más lento, pero refleja el estado actual. Usar cuando importa que el dato esté al minuto o cuando no hay sesión cargada.",
      inputSchema: {
        ...filtroCohorte,

        nombre: z.string().nullish(),
        capita_min: z.string().nullish(),
        capita_max: z.string().nullish(),

        limite: z
          .number()
          .min(1)
          .max(500)
          .nullish()
          .describe("Máximo de registros. Default 200."),

        offset: z.number().min(0).nullish(),
      },
    },
    async (a) => salida(await llamar("/admitidos/salesforce", a))
  );

  // ── embudo ────────────────────────────────────────────────
  server.registerTool(
    "embudo",
    {
      title: "Embudo de conversión",
      description:
        "Embudo completo de una cohorte: leads, contactados, convertidos y admitidos, con tasas de conversión entre etapas. Usar para preguntas sobre rendimiento del proceso, no sobre volúmenes sueltos.",
      inputSchema: filtroCohorte,
    },
    async (a) => salida(await llamar("/funnel", a))
  );

  // ── resumen ───────────────────────────────────────────────
  server.registerTool(
    "resumen",
    {
      title: "Resumen general",
      description:
        "Panorama agregado de los datos cargados. Usar como punto de partida cuando la pregunta es amplia y todavía no se sabe qué cortar.",
      inputSchema: {},
    },
    async () => salida(await llamar("/resumen"))
  );

  // ── buscar_leads ──────────────────────────────────────────
  server.registerTool(
    "buscar_leads",
    {
      title: "Buscar leads",
      description:
        "Leads filtrados por cohorte, programa, estado, origen, colegio o admision. Usar para casos concretos; para volumenes usar 'agregados'.",
      inputSchema: {
        ...filtroCohorte,

        programa: z
          .string()
          .nullish()
          .describe("Sigla o nombre del programa, ej. INIA, LIEM"),

        estado: z
          .string()
          .nullish()
          .describe(
            "Estado exacto. Valores reales: 'Nuevo', 'Contactado', 'Contactado Sin respuesta', 'Contactado Interesado', 'Negociando', 'Qualified', 'Unqualified', 'Desiste'. Buscar 'Contactado' tambien trae sus variantes; 'Qualified' NO trae 'Unqualified'."
          ),

        motivoDesiste: z
          .string()
          .nullish()
          .describe(
            "Motivo de desiste exacto: Precio, Modalidad, Horarios, Distancia, Plan de estudios, Eligio otra carrera, Eligio otra Universidad, Sin respuesta, No quiso informacion, Datos incorrectos, Otros."
          ),

        origen: z
          .string()
          .nullish()
          .describe("Origen del formulario o parte, ej. 'Ferias', 'Evento'."),

        asesor: z
          .string()
          .nullish()
          .describe("Asesor o parte del nombre, sin importar tildes. Ej. 'Julieta', 'Belerenian'."),

        compacto: bool.describe("true = devuelve solo los campos para armar bases de contacto (nombre, dni, telefono, email, colegio, programa, semestre, estado, origen, asesor)."),

        telefonoCompleto: bool.describe("true = devuelve telefono y mail sin enmascarar. Solo funciona si el servidor tiene PERMITIR_TELEFONO_COMPLETO=true; si no, responde 403."),

        ...filtrosAtribucion,

        limite: z
          .number()
          .min(1)
          .max(1000)
          .nullish()
          .describe("Registros por pagina. Default 200, tope 1000."),

        offset: z
          .number()
          .min(0)
          .nullish()
          .describe(
            "Desde que registro arrancar. La respuesta trae 'siguienteOffset' para pedir la pagina siguiente."
          ),
      },
    },
    async (a) => salida(await llamar("/leads", a))
  );

  // ── agregados ─────────────────────────────────────────────
  server.registerTool(
    "agregados",
    {
      title: "Conteos agregados",
      description:
        "Devuelve conteos de leads agrupados por una o dos dimensiones, calculados en el servidor. USAR ESTA en lugar de 'buscar_leads' para cualquier panel, grafico o pregunta de volumen: devuelve unos pocos KB en vez de traerse decenas de miles de registros individuales. 'buscar_leads' es solo para inspeccionar casos concretos. Para motivos de desiste combinar por='motivoDesiste' con estado='Desiste'; sin ese filtro la categoria 'sin_motivo' domina y no dice nada. La dimension 'tipoDesiste' separa los motivos reales (Precio, Modalidad, Horarios) de las fallas de contactabilidad (Sin respuesta, No quiso informacion, Datos incorrectos), que no explican por que alguien no eligio la universidad. Para ferias y eventos: 'tipoFormularios' dice si la persona entro solo por feria, primero por feria o despues; 'feriaComprada' marca ferias donde UCEMA no estuvo; 'admitido' separa admitidos en el termino de los de otro termino. Con metricas=true cada fila trae admitidos, capitas y beca. Calidad de lead (reglas de admisiones): 'calidad' da alta/media/media_baja/mala; 'motivoCalidad' dice por que no llego a alta; 'tipoColegio', 'rangoDni' y 'cantCarreras' son los criterios sueltos; 'contactabilidad' separa con_respuesta de sin_respuesta. Para una campaña usar el filtro 'campana'.",
      inputSchema: {
        por: z
          .enum([
            "mes",
            "cohorte",
            "estado",
            "canal",
            "origen",
            "asesor",
            "colegio",
            "semestre",
            "beca",
            "gestionado",
            "utmSource",
            "utmMedium",
            "utmCampaign",
            "utmContent",
            "nombreEvento",
            "programa",
            "motivoDesiste",
            "tipoDesiste",
            "admitido",
            "feriaComprada",
            "tipoFormularios",
            "soloFeriaComprada",
            "primerOrigen",
            "colegioNorm",
            "campana",
            "comentarioFeria",
            "formularioInscripcion",
            "soloInscripcion",
            "dniOrigen",
            "calidad",
            "motivoCalidad",
            "tipoColegio",
            "rangoDni",
            "cantCarreras",
            "contactabilidad",
          ])
          .describe("Dimension principal de agrupacion."),

        sub: z
          .enum([
            "mes",
            "cohorte",
            "estado",
            "canal",
            "origen",
            "asesor",
            "colegio",
            "semestre",
            "beca",
            "gestionado",
            "utmSource",
            "utmMedium",
            "utmCampaign",
            "utmContent",
            "nombreEvento",
            "programa",
            "motivoDesiste",
            "tipoDesiste",
            "admitido",
            "feriaComprada",
            "tipoFormularios",
            "soloFeriaComprada",
            "primerOrigen",
            "colegioNorm",
            "campana",
            "comentarioFeria",
            "formularioInscripcion",
            "soloInscripcion",
            "dniOrigen",
            "calidad",
            "motivoCalidad",
            "tipoColegio",
            "rangoDni",
            "cantCarreras",
            "contactabilidad",
          ])
          .nullish()
          .describe(
            "Segunda dimension. Con esto sale una matriz (ej. por='mes', sub='canal') lista para barras apiladas o lineas multiples."
          ),

        topN: z
          .number()
          .min(1)
          .max(50)
          .nullish()
          .describe(
            "Deja las N categorias mas grandes y agrupa el resto en 'otros', sin perder el total."
          ),

        ...filtroCohorte,

        estado: z.string().nullish(),
        programa: z.string().nullish(),
        asesor: z.string().nullish(),
        canal: z.string().nullish(),
        origen: z.string().nullish(),
        motivoDesiste: z.string().nullish(),

        ...filtrosAtribucion,

        metricas: z
          .boolean()
          .nullish()
          .describe(
            "true agrega por fila: personas, admitidos en el termino, tasaAdmision, capitas, admitidosConBeca, becaPromedioPct y capitasBecadas. Cuenta personas, no formularios."
          ),

        terminoObjetivo: z
          .string()
          .nullish()
          .describe(
            "Termino contra el que se mide la calidad (dimension 'calidad'/'motivoCalidad'). Default: el termino filtrado, o 2027S1. Ingreso un año o mas posterior = mala."
          ),
      },
    },
    async (a) => salida(await llamar("/agregados", a))
  );

  // ── admitidos_sin_match ───────────────────────────────────
  server.registerTool(
    "admitidos_sin_match",
    {
      title: "Admitidos sin formulario: por que",
      description:
        "Toma los admitidos de una cohorte que no se pudieron unir con ningun formulario de la sesion y los busca en vivo en Salesforce (por DNI y por nombre). Clasifica cada uno: 'formulario_fuera_de_la_carga' (hay formulario con su DNI pero /cargar no lo trajo), 'formulario_sin_dni' (hay formulario con su nombre, sin DNI) o 'sin_formulario' (solicitud directa). Devuelve conteos, capitas, origen y propietario del formulario encontrado, y cuantos solo tienen el formulario cargado al inscribir. detalle=true agrega una fila por admitido, sin nombre ni DNI. Es mas lento que las demas herramientas.",
      inputSchema: {
        ...filtroCohorte,
        detalle: z
          .boolean()
          .nullish()
          .describe("true agrega una fila por admitido (sin nombre ni DNI)."),
      },
    },
    async (a) => salida(await llamar("/admitidos/sin-match", a))
  );

  // ── conciliacion_planilla ─────────────────────────────────
  server.registerTool(
    "conciliacion_planilla",
    {
      title: "Leads de la planilla que no entraron a Salesforce",
      description:
        "Compara EN VIVO los leads de la planilla de Google 'carreras_grado' (pestaña Landing General Grado) contra los formularios de Salesforce y devuelve los que no entraron. Cruza por DNI, mail y telefono. Antes recarga solo los datos de Salesforce y devuelve tambien los leads del periodo por asesor (leadsPorAsesor). Usar para 'entraron todos los leads de la landing', 'que leads de octubre faltan en Salesforce'.",
      inputSchema: {
        desde: z.string().describe("Fecha inicial AAAA-MM-DD (hora Argentina)."),
        hasta: z.string().nullish().describe("Fecha final AAAA-MM-DD, incluida. Default: ahora."),
        recargar: z.union([z.boolean(), z.string()]).nullish().describe("Default true: recarga antes los datos de Salesforce (leads por asesor al dia). false = usa la sesion cargada."),
        incluirDetalle: z.union([z.boolean(), z.string()]).nullish().describe("false = solo conteos, sin el listado de faltantes."),
      },
    },
    async (a) => salida(await llamar("/conciliacion/planilla", a))
  );

  // ── buscar_persona ────────────────────────────────────────
  server.registerTool(
    "buscar_persona",
    {
      title: "Ficha completa de una persona",
      description:
        "Busca a una persona en TODOS sus registros de Salesforce en vivo, sin los filtros de la sesion en memoria: incluye posgrado (maestrias, especializaciones, doctorados) y formularios sin semestre, que no forman parte del dataset de las demas herramientas. Devuelve sus formularios y solicitudes clasificados en grado/posgrado, y marca si cruza ambos. Usar para preguntas sobre una persona concreta; NUNCA para volumenes.",
      inputSchema: {
        apellido: z
          .string()
          .nullish()
          .describe(
            "Apellido o parte. Es el criterio mas confiable: los nombres suelen tener variantes de tipeo."
          ),

        nombre: z.string().nullish().describe("Nombre o parte."),

        dni: z
          .string()
          .nullish()
          .describe("Numero de documento, solo digitos. El criterio mas preciso."),
      },
    },
    async (a) => salida(await llamar("/persona", a))
  );

  // ══════════════════════════════════════════════════════════
  // PANELES
  // ══════════════════════════════════════════════════════════
  //
  // El HTML se renderiza en un iframe sandbox de la extension,
  // asi que puede traer estilos y JS propios (Chart.js ya esta
  // cargado ahi). Es lo que hace que los paneles sean editables
  // sin tocar la extension.
  // ══════════════════════════════════════════════════════════

  server.registerTool(
    "enviar_panel",
    {
      title: "Enviar panel al dashboard",
      description:
        "Publica un panel en el dashboard embebido en Salesforce Lightning. Si ya existe un panel con esa clave lo REEMPLAZA; si no, lo crea. ANTES de usar esta herramienta llamar a \'listar_paneles\': muestra las claves ya existentes, incluidas las que solo estan guardadas en el navegador del usuario. Si el pedido es modificar o fusionar algo que ya existe, hay que reusar esa clave. El html se renderiza en un iframe aislado que ya tiene Chart.js cargado y clases de estilo tipo Salesforce (tarjeta, tarjeta__titulo, encabezado, grilla grilla--3, metrica, metrica__valor, metrica__label, tabla). Usar SOLO cuando el usuario pide explicitamente enviar o actualizar un panel. El contenido debe ser exclusivamente metricas agregadas: el servidor rechaza cualquier panel con nombres, mails, telefonos o documentos.",
      inputSchema: {
        clave: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{1,48}$/i)
          .describe(
            "Identificador estable del panel. Para MODIFICAR, ACTUALIZAR o FUSIONAR un panel existente hay que reenviar SU MISMA CLAVE: eso lo reemplaza en el dashboard. Usar una clave nueva crea un panel adicional, que casi nunca es lo que se pide. Llamar primero a 'listar_paneles' para ver las claves que ya existen."
          ),

        titulo: z
          .string()
          .nullish()
          .describe("Titulo que se ve en la solapa, ej. '2027 Semestre 1 | General'"),

        html: z
          .string()
          .describe(
            "HTML completo del panel. Puede incluir <style> y <script>. Para graficos usar <canvas> y Chart.js."
          ),

        orden: z
          .number()
          .nullish()
          .describe("Posicion entre las solapas. Menor va primero."),
      },
    },
    async (a) =>
      salida(await llamar("/paneles", {}, "POST", a))
  );

  server.registerTool(
    "listar_paneles",
    {
      title: "Listar paneles publicados",
      description:
        "Devuelve las claves, titulos y fechas de TODOS los paneles conocidos, sin el HTML: los que estan en el servidor y tambien los que solo quedaron guardados en el navegador del usuario de una sesion anterior (origen: \'addon\'). USAR SIEMPRE antes de enviar un panel: es la unica forma de saber que claves ya existen y evitar crear un duplicado cuando lo que se pide es modificar.",
      inputSchema: {},
    },
    async () => salida(await llamar("/paneles/indice"))
  );

  server.registerTool(
    "ver_panel",
    {
      title: "Ver el contenido de un panel",
      description:
        "Devuelve el HTML completo de un panel publicado. Usar antes de modificarlo o fusionarlo, para partir de lo que ya tiene en vez de rehacerlo de cero. Si el servidor se reinicio, el HTML puede no estar disponible aunque el panel siga visible en el navegador del usuario.",
      inputSchema: {
        clave: z.string().describe("Clave del panel"),
      },
    },
    async (a) =>
      salida(
        await llamar(`/paneles/${encodeURIComponent(a.clave)}`)
      )
  );

  server.registerTool(
    "borrar_panel",
    {
      title: "Borrar un panel",
      description:
        "Elimina un panel del dashboard, tanto del servidor como de la copia guardada en el navegador del usuario. El borrado local se aplica cuando la extension sincroniza (al abrir el panel o tocar Actualizar). SOLO usar cuando el usuario lo pide de forma explicita e inequivoca.",
      inputSchema: {
        clave: z.string().describe("Clave del panel a borrar"),

        confirmar: z
          .literal("BORRAR")
          .describe(
            "Debe ser exactamente 'BORRAR'. Enviarlo solo si el usuario pidio explicitamente eliminar el panel."
          ),
      },
    },
    async (a) =>
      salida(
        await llamar(
          `/paneles/${encodeURIComponent(a.clave)}`,
          {},
          "DELETE"
        )
      )
  );

  return server;
}

// ------------------------------------------------------------
// Montaje
// ------------------------------------------------------------
// Modo stateless: un servidor y un transporte por request.
// Evita estado de sesión MCP, que en un servicio que Render
// apaga solo sería una fuente de errores.
// ------------------------------------------------------------

export function montarMcp(app, auth) {
  app.post("/mcp", auth, async (req, res) => {
    try {
      const server = crearServidor();

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.on("close", () => {
        transport.close();
        server.close();
      });

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("Error MCP:", err);

      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Error interno" },
          id: null,
        });
      }
    }
  });

  // GET y DELETE no aplican en modo stateless
  app.get("/mcp", auth, (req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Servidor stateless: solo POST",
      },
      id: null,
    });
  });
}
