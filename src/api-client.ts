/**
 * HTTP client for ISPKeeper API.
 * All requests are read-only (GET).
 *
 * Paths verified against official docs at docs.anatod.com and the live API (2026-09-23).
 */

const API_KEY = process.env.ISPKEEPER_API_KEY ?? "";
const BASE_URL = (process.env.ISPKEEPER_BASE_URL ?? "https://api.anatod.ar").replace(/\/+$/, "");

interface RequestParams {
  [key: string]: string | number | undefined;
}

type Paging = { page?: number; per_page?: number };

// The API ignores per_page and always serves this many rows per page (verified 2026-12-28).
const API_PAGE_SIZE = 100;
const DEFAULT_PER_PAGE = 25;
export const MAX_PER_PAGE = 100;

// Upper bound when walking a client's invoices/collections/tickets/additionals.
const MAX_CLIENT_PAGES = 40;

const REQUEST_TIMEOUT_MS = 45_000;
const MAX_ERROR_BODY = 500;

type Paginator = { data: unknown[]; per_page?: number; last_page?: number; total?: number; [key: string]: unknown };

function isPaginator(value: unknown): value is Paginator {
  return !!value && typeof value === "object"
    && Array.isArray((value as Paginator).data) && "last_page" in value;
}

export class ISPKeeperClient {
  private headers: Record<string, string>;

  constructor() {
    if (!API_KEY) {
      console.error("[ISPKeeper] WARNING: ISPKEEPER_API_KEY is not set");
    }
    this.headers = {
      "x-api-key": API_KEY,
      "X-Requested-With": "XMLHttpRequest",
      "Accept": "application/json",
    };
  }

  /**
   * Generic GET request to the ISPKeeper API.
   */
  async get(endpoint: string, params?: RequestParams): Promise<unknown> {
    const url = new URL(`${BASE_URL}/api${endpoint}`);

    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const response = await fetch(url.toString(), {
      method: "GET",
      headers: this.headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch((error: unknown) => {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Error(`ISPKeeper API did not answer within ${REQUEST_TIMEOUT_MS / 1000}s`);
      }
      throw error;
    });

    if (!response.ok) {
      const body = (await response.text().catch(() => "")).slice(0, MAX_ERROR_BODY);
      throw new Error(
        `ISPKeeper API error: ${response.status} ${response.statusText}${body ? ` - ${body}` : ""}`
      );
    }

    return response.json();
  }

  /**
   * GET a paginated list honouring page/per_page, which the API does not: it reads the fixed-size
   * API page(s) that cover the requested window and returns just that window, with the paginator
   * fields recalculated for it. Responses that are not a paginator are returned untouched.
   */
  async list(endpoint: string, params?: RequestParams & Paging): Promise<unknown> {
    const { page: rawPage, per_page: rawSize, ...query } = params ?? {};
    const page = Math.max(1, Math.trunc(rawPage ?? 1));
    const size = Math.min(MAX_PER_PAGE, Math.max(1, Math.trunc(rawSize ?? DEFAULT_PER_PAGE)));
    const offset = (page - 1) * size;

    let apiSize = API_PAGE_SIZE;
    let apiPage = Math.floor(offset / apiSize) + 1;
    let response = await this.get(endpoint, { ...query, page: apiPage });
    if (!isPaginator(response)) return response;

    // Should the API ever change its page size, re-aim using the size it reports.
    const reported = Number(response.per_page);
    if (reported > 0 && reported !== apiSize) {
      apiSize = reported;
      const target = Math.floor(offset / apiSize) + 1;
      if (target !== apiPage) {
        apiPage = target;
        response = await this.get(endpoint, { ...query, page: apiPage });
        if (!isPaginator(response)) return response;
      }
    }

    const total = Number(response.total ?? 0);
    const apiLastPage = Number(response.last_page ?? 1);
    const rows = response.data.slice(offset - (apiPage - 1) * apiSize);
    while (rows.length < size && apiPage < apiLastPage) {
      const next = await this.get(endpoint, { ...query, page: ++apiPage });
      if (!isPaginator(next) || next.data.length === 0) break;
      rows.push(...next.data);
    }
    const data = rows.slice(0, size);
    const lastPage = Math.max(1, Math.ceil(total / size));
    return {
      current_page: page,
      per_page: size,
      last_page: lastPage,
      total,
      from: data.length ? offset + 1 : null,
      to: data.length ? offset + data.length : null,
      has_more: page < lastPage,
      data,
    };
  }

  // ─── Clients ────────────────────────────────────────────

  async listClients(params?: {
    relaciones?: string;
    page?: number;
    per_page?: number;
    borrado?: "1" | "0";
    cortado?: "Y" | "N";
    altaDesde?: string;
    altaHasta?: string;
    contribuyente?: string;
    q?: string;
    ident?: string;
    cat?: number;
  }) {
    return this.list("/clientes", {
      relaciones: params?.relaciones ?? "cat,subz",
      page: params?.page,
      per_page: params?.per_page,
      borrado: params?.borrado ?? "0",
      cortado: params?.cortado,
      altaDesde: params?.altaDesde,
      altaHasta: params?.altaHasta,
      contribuyente: params?.contribuyente,
      q: params?.q,
      ident: params?.ident,
      cat: params?.cat,
    });
  }

  async getClient(clienteId: string, relaciones?: string) {
    return this.get(`/cliente/${clienteId}`, {
      relaciones: relaciones ?? "cat,subz",
    });
  }

  async getClientsSummary() {
    return this.get("/clientes/resumen");
  }

  // ─── Client Services ────────────────────────────────────

  /**
   * Client-scoped lists (facturas, cobranzas, tickets, adicionales). With `page` set, return that
   * page; without it, walk every page and return the first page's paginator with all records
   * merged into `data`, so a client's full history comes back in one call.
   */
  async getClientPaged(endpoint: string, params?: Paging) {
    if (params?.page !== undefined) {
      return this.list(endpoint, params);
    }
    const first = await this.get(endpoint, { page: 1 }) as {
      data?: unknown[]; last_page?: number; [key: string]: unknown;
    };
    const lastPage = Number(first?.last_page ?? 1);
    if (!Array.isArray(first?.data)) return first;
    const pages = Math.min(lastPage, MAX_CLIENT_PAGES);
    const records = [...first.data];
    for (let page = 2; page <= pages; page++) {
      const next = await this.get(endpoint, { page }) as { data?: unknown[] };
      if (Array.isArray(next?.data)) records.push(...next.data);
    }
    return {
      ...first,
      data: records,
      from: records.length ? 1 : null,
      to: records.length,
      next_page_url: null,
      pages_fetched: pages,
      truncated: pages < lastPage,
    };
  }

  async getClientInvoices(clienteId: string, params?: Paging) {
    return this.getClientPaged(`/cliente/${clienteId}/facturas`, params);
  }

  async getClientCollections(clienteId: string, params?: Paging) {
    return this.getClientPaged(`/cliente/${clienteId}/cobranzas`, params);
  }

  async getClientTickets(clienteId: string, params?: Paging) {
    return this.getClientPaged(`/cliente/${clienteId}/tickets`, params);
  }

  async getClientAdditionals(clienteId: string, params?: Paging) {
    return this.getClientPaged(`/cliente/${clienteId}/adicionales`, params);
  }

  async getClientConnections(
    clienteId: string,
    service: "internet" | "television" | "telefonia",
    params?: { page?: number; per_page?: number },
  ) {
    return this.list(`/cliente/${clienteId}/conexiones/${service}`, {
      page: params?.page,
      per_page: params?.per_page,
    });
  }

  async getClientFiles(clienteId: string) {
    return this.get(`/cliente/${clienteId}/archivos`);
  }

  async getClientLog(clienteId: string, params?: {
    page?: number;
    per_page?: number;
  }) {
    return this.list(`/cliente-log/${clienteId}`, {
      page: params?.page,
      per_page: params?.per_page,
    });
  }

  async listClientsLog(params?: {
    page?: number;
    per_page?: number;
    logDesde?: string;
    logHasta?: string;
  }) {
    return this.list("/clientes-log", {
      page: params?.page,
      per_page: params?.per_page,
      logDesde: params?.logDesde,
      logHasta: params?.logHasta,
    });
  }

  async checkPaymentCommitment(clienteId: string) {
    return this.get(`/cliente/${clienteId}/compromiso-pago/check`);
  }

  async listPaymentCommitments(clienteId: string) {
    return this.get(`/cliente/${clienteId}/compromiso-pago/listado`);
  }

  async listClientCategories(params?: Paging) {
    return this.list("/categorias-cliente", params);
  }

  // ─── Invoices ──────────────────────────────────────────

  async listInvoices(params?: {
    relaciones?: string;
    page?: number;
    per_page?: number;
    altaDesde?: string;
    altaHasta?: string;
    tipo?: string;
    puntoVenta?: string;
  }) {
    return this.list("/facturas", {
      relaciones: params?.relaciones ?? "cli,usu",
      page: params?.page,
      per_page: params?.per_page,
      altaDesde: params?.altaDesde,
      altaHasta: params?.altaHasta,
      tipo: params?.tipo ?? "FA,FX",
      puntoVenta: params?.puntoVenta,
    });
  }

  async getInvoice(facturaId: string) {
    return this.get(`/factura/${facturaId}`);
  }

  async getInvoiceItems(facturaId: string) {
    return this.get(`/factura/${facturaId}/items`);
  }

  async getInvoiceConsolidated(facturaId: string) {
    return this.get(`/factura/${facturaId}/consolidado`);
  }

  async getInvoicePrintLink(facturaId: string) {
    return this.get(`/factura/${facturaId}/print`);
  }

  // ─── Collections ────────────────────────────────────────

  async listCollections(params?: {
    relaciones?: string;
    page?: number;
    per_page?: number;
    altaDesde?: string;
    altaHasta?: string;
    usuario?: string;
  }) {
    return this.list("/cobranzas", {
      relaciones: params?.relaciones ?? "cli,usu",
      page: params?.page,
      per_page: params?.per_page,
      altaDesde: params?.altaDesde,
      altaHasta: params?.altaHasta,
      usuario: params?.usuario,
    });
  }

  async getCollection(cobranzaId: string) {
    return this.get(`/cobranza/${cobranzaId}`);
  }

  async getCollectionConsolidated(cobranzaId: string, params?: {
    per_page?: number;
    relaciones?: string;
  }) {
    return this.get(`/cobranza/${cobranzaId}/consolidado`, {
      per_page: params?.per_page,
      relaciones: params?.relaciones,
    });
  }

  // ─── Internet Connections ───────────────────────────────

  async listInternetConnections(params?: {
    relaciones?: string;
    page?: number;
    per_page?: number;
    tecnologia?: string;
    plan?: string;
    altaDesde?: string;
    altaHasta?: string;
    cortado?: "Y" | "N";
    cliente?: string;
    q?: string;
    suc?: number;
  }) {
    return this.list("/conexiones-internet", {
      relaciones: params?.relaciones ?? "cli,suc",
      page: params?.page,
      per_page: params?.per_page,
      tecnologia: params?.tecnologia,
      plan: params?.plan,
      altaDesde: params?.altaDesde,
      altaHasta: params?.altaHasta,
      cortado: params?.cortado,
      cliente: params?.cliente,
      q: params?.q,
      suc: params?.suc,
    });
  }

  async getInternetConnection(conexionId: string) {
    return this.get(`/conexion-internet/${conexionId}`);
  }

  async getInternetConnectionLog(conexionId: string, params?: {
    page?: number;
    per_page?: number;
  }) {
    return this.list(`/conexion-internet-log/${conexionId}`, {
      page: params?.page,
      per_page: params?.per_page,
    });
  }

  async listInternetConnectionsLog(params?: {
    page?: number;
    per_page?: number;
    logDesde?: string;
    logHasta?: string;
  }) {
    return this.list("/conexiones-internet-log", {
      page: params?.page,
      per_page: params?.per_page,
      logDesde: params?.logDesde,
      logHasta: params?.logHasta,
    });
  }

  // ─── TV Services ────────────────────────────────────────

  async listTVConnections(params?: {
    relaciones?: string;
    page?: number;
    per_page?: number;
    altaDesde?: string;
    altaHasta?: string;
    eliminada?: "Y" | "N";
    habilitada?: "Y" | "N";
    cliente?: string;
  }) {
    return this.list("/conexiones-television", {
      relaciones: params?.relaciones ?? "cli,pl",
      page: params?.page,
      per_page: params?.per_page,
      altaDesde: params?.altaDesde,
      altaHasta: params?.altaHasta,
      eliminada: params?.eliminada,
      habilitada: params?.habilitada,
      cliente: params?.cliente,
    });
  }

  async getTVConnection(id: string) {
    return this.get(`/conexion-television/${id}`);
  }

  async getTVConnectionDGO(id: string) {
    return this.get(`/conexion-television/dgo/${id}`);
  }

  // ─── Phone Services ─────────────────────────────────────

  async listPhoneConnections(params?: {
    relaciones?: string;
    page?: number;
    per_page?: number;
    altaDesde?: string;
    altaHasta?: string;
    eliminada?: "Y" | "N";
    cortada?: "Y" | "N";
    cliente?: string;
  }) {
    return this.list("/conexiones-telefonia", {
      relaciones: params?.relaciones ?? "cli,pl",
      page: params?.page,
      per_page: params?.per_page,
      altaDesde: params?.altaDesde,
      altaHasta: params?.altaHasta,
      eliminada: params?.eliminada,
      cortada: params?.cortada,
      cliente: params?.cliente,
    });
  }

  async getPhoneConnection(id: string) {
    return this.get(`/conexion-telefonia/${id}`);
  }

  /** Live line data from the Imowi mobile platform (SSMovil). */
  async getPhoneConnectionImowi(id: string) {
    return this.get(`/conexion-telefonia/${id}/imowi`);
  }

  // ─── Subscription Services ──────────────────────────────

  async listSubscriptions(params?: {
    relaciones?: string;
    page?: number;
    per_page?: number;
    altaDesde?: string;
    altaHasta?: string;
    activa?: "Y" | "N";
    cliente?: number;
    plan?: number;
    subcat?: number;
    q?: string;
  }) {
    return this.list("/conexiones-suscripcion", {
      relaciones: params?.relaciones ?? "pl,subcat,cat,cli",
      page: params?.page,
      per_page: params?.per_page,
      altaDesde: params?.altaDesde,
      altaHasta: params?.altaHasta,
      activa: params?.activa,
      cliente: params?.cliente,
      plan: params?.plan,
      subcat: params?.subcat,
      q: params?.q,
    });
  }

  async getSubscription(id: string) {
    return this.get(`/conexion-suscripcion/${id}`);
  }

  async listSubscriptionPlans(params?: {
    borrado?: "Y" | "N";
    subcat?: number;
    q?: string;
  }) {
    return this.get("/suscripciones-planes", params);
  }

  async listSubscriptionCategories(params?: { borrado?: "Y" | "N" }) {
    return this.get("/suscripciones-categorias", params);
  }

  async listSubscriptionSubcategories(params?: {
    borrado?: "Y" | "N";
    categoria?: number;
  }) {
    return this.get("/suscripciones-subcategorias", params);
  }

  // ─── Tickets ───────────────────────────────────────────

  async listTickets(params?: {
    relaciones?: string;
    page?: number;
    per_page?: number;
    altaDesde?: string;
    altaHasta?: string;
    categoria?: string;
    estado?: string;
  }) {
    return this.list("/tickets", {
      relaciones: params?.relaciones ?? "usu,cat",
      page: params?.page,
      per_page: params?.per_page,
      altaDesde: params?.altaDesde,
      altaHasta: params?.altaHasta,
      categoria: params?.categoria,
      estado: params?.estado,
    });
  }

  async getTicket(ticketId: string, relaciones?: string) {
    return this.get(`/ticket/${ticketId}`, { relaciones });
  }

  async getTicketPhotos(ticketId: string) {
    return this.get(`/ticket/${ticketId}/fotos`);
  }

  async getTicketLog(ticketId: string) {
    return this.get(`/ticket-log/${ticketId}`);
  }

  async listTicketsLog(params?: {
    page?: number;
    per_page?: number;
    logDesde?: string;
    logHasta?: string;
  }) {
    return this.list("/tickets-log", {
      page: params?.page,
      per_page: params?.per_page,
      logDesde: params?.logDesde,
      logHasta: params?.logHasta,
    });
  }

  async getTicketCheckin(ticketId: string) {
    return this.get(`/ticket/${ticketId}/checkin`);
  }

  async getTicketMaterials(ticketId: string) {
    return this.get(`/ticket/materiales/${ticketId}`);
  }

  // ─── Ticket Metadata ───────────────────────────────────

  async listTicketCategories(params?: Paging) {
    return this.list("/ticket-categorias", params);
  }

  async getTicketCategory(id: string) {
    return this.get(`/ticket-categoria/${id}`);
  }

  async listTicketSubcategories(params?: Paging) {
    return this.list("/ticket-subcategorias", params);
  }

  async getTicketSubcategory(id: string) {
    return this.get(`/ticket-subcategoria/${id}`);
  }

  async listTicketStatuses(params?: Paging) {
    return this.list("/ticket-estados", params);
  }

  async getTicketStatus(id: string) {
    return this.get(`/ticket-estado/${id}`);
  }

  // ─── Plans ────────────────────────────────────────────

  async listPlans(params?: {
    borrado?: "Y" | "N";
    discontinuo?: "Y" | "N";
    q?: string;
  } & Paging) {
    return this.list("/planes", {
      page: params?.page,
      per_page: params?.per_page,
      borrado: params?.borrado,
      discontinuo: params?.discontinuo,
      q: params?.q,
    });
  }

  // ─── Network ───────────────────────────────────────────

  async getNetworkStatus(params?: {
    fechaDesdeCaida?: string;
    fechaHastaCaida?: string;
  } & Paging) {
    return this.list("/estado-red", {
      page: params?.page,
      per_page: params?.per_page,
      fechaDesdeCaida: params?.fechaDesdeCaida,
      fechaHastaCaida: params?.fechaHastaCaida,
    });
  }

  async listNodes(params?: { borrado?: 1 | 0 } & Paging) {
    return this.list("/nodo", params);
  }

  async getNode(id: string) {
    return this.get(`/nodo/${id}`);
  }

  async listSubnodes(params?: { borrado?: "Y" | "N" } & Paging) {
    return this.list("/subnodo", params);
  }

  async getSubnode(id: string) {
    return this.get(`/subnodo/${id}`);
  }

  async listVlans(params?: { borrado?: "Y" | "N" } & Paging) {
    return this.list("/vlan", params);
  }

  async getVlan(id: string) {
    return this.get(`/vlan/${id}`);
  }

  async listSvlans(params?: { borrado?: "Y" | "N" } & Paging) {
    return this.list("/svlan", params);
  }

  async getSvlan(id: string) {
    return this.get(`/svlan/${id}`);
  }

  // ─── FTTx Infrastructure ────────────────────────────────

  async listBackbones(params?: { q?: string } & Paging) {
    return this.list("/backbone", params);
  }

  async getBackbonePons(id: string) {
    return this.get(`/backbone/${id}/pon`);
  }

  async listPons(params?: { backbone?: string; q?: string } & Paging) {
    return this.list("/pon", params);
  }

  async getPonBoxes(id: string) {
    return this.get(`/pon/${id}/caja`);
  }

  async getPonBackbone(id: string) {
    return this.get(`/pon/${id}/mapeo`);
  }

  async listBoxes(params?: { pon?: string; q?: string } & Paging) {
    return this.list("/caja", params);
  }

  async getBoxPorts(id: string) {
    return this.get(`/caja/${id}/puerto`);
  }

  async getBoxPonBackbone(id: string) {
    return this.get(`/caja/${id}/mapeo`);
  }

  async listPorts(params?: { caja?: string; q?: string } & Paging) {
    return this.list("/puerto", params);
  }

  async getPortBoxPonBackbone(id: string) {
    return this.get(`/puerto/${id}/mapeo`);
  }

  async listSeals(params?: { libre?: "Y" | "N"; q?: string } & Paging) {
    return this.list("/precintos", params);
  }

  // ─── Additionals ───────────────────────────────────────

  async listAdditionals(params?: Paging) {
    return this.list("/adicionales", params);
  }

  async getAdditional(id: string) {
    return this.get(`/adicional/${id}`);
  }

  // ─── Warehouses ────────────────────────────────────────

  async listWarehouses(params?: Paging) {
    return this.list("/depositos", params);
  }

  async getWarehouse(id: string) {
    return this.get(`/deposito/${id}`);
  }

  // ─── Auxiliary Data ─────────────────────────────────────

  async listLocalities(params?: Paging) {
    return this.list("/localidades", params);
  }

  async listUsers(params?: Paging) {
    return this.list("/usuarios", params);
  }

  async getUser(id: string) {
    return this.get(`/usuario/${id}`);
  }

  async listBranches(params?: Paging) {
    return this.list("/sucursales", params);
  }

  async getBranch(id: string) {
    return this.get(`/sucursal/${id}`);
  }

  // ─── Payment Methods ────────────────────────────────────

  async listPaymentMethods(params?: Paging) {
    return this.list("/medios-pagos", params);
  }

  async getPaymentMethod(id: string) {
    return this.get(`/medio-pago/${id}`);
  }

  // ─── Suppliers ─────────────────────────────────────────

  async listSuppliers(params?: {
    relaciones?: string;
    borrado?: "Y" | "N";
    loc?: number;
    iva?: string;
    q?: string;
  } & Paging) {
    return this.list("/proveedores", params);
  }

  async getSupplier(id: string, relaciones?: string) {
    return this.get(`/proveedor/${id}`, { relaciones });
  }

  async listSupplierInvoices(params?: {
    relaciones?: string;
    page?: number;
    per_page?: number;
    borrado?: "Y" | "N";
    anulado?: "Y" | "N";
    puntoventa?: number;
    fechadesde?: string;
    fechahasta?: string;
  }) {
    return this.list("/facturas-proveedores", {
      ...params,
      relaciones: params?.relaciones ?? "prov",
      per_page: params?.per_page,
    });
  }

  async getSupplierInvoice(id: string, relaciones?: string) {
    return this.get(`/factura-proveedor/${id}`, { relaciones: relaciones ?? "prov" });
  }

  async listSupplierInvoiceTaxes(factura: string) {
    return this.get("/facturas-proveedores-impuestos", { factura });
  }

  async listSupplierTaxCategories(params?: Paging) {
    return this.list("/facturas-proveedores-impuestos-categorias", params);
  }

  // ─── Reference Data ────────────────────────────────────

  async listHowDidYouFindUs(params?: Paging) {
    return this.list("/cliente-tickets/como-conocio", params);
  }

  async listPreviousProviders(params?: Paging) {
    return this.list("/cliente-tickets/proveedor-anterior", params);
  }

  async listServiceCancellationCategories(params?: Paging) {
    return this.list("/cliente-tickets/categorias-bajas", params);
  }

  async listExtraConnectionCategories(params?: Paging) {
    return this.list("/conexiones/categoria-extra", params);
  }
}
