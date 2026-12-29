import { Component, signal, computed, inject, OnInit, OnDestroy } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { CommonModule, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { forkJoin, of, firstValueFrom } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { ConfigService } from '../../services/config.service';
import { ApiService } from '../../services/api.service';
import { ThemeService } from '../../services/theme.service';
import { RefreshService } from '../../services/refresh.service';
import { AuthService } from '../../services/auth.service';
import { Subscription } from 'rxjs';

export enum EstadoRecojoEnum {
  POR_RECOGER = 'PR',
  EN_PROCESO = 'EP',
  RECOGIDO = 'RC',
  DEVUELTO = 'DV'
}

export interface EstadoRecojoOpcion {
  clave: string;
  label: string;
  descripcion: string;
  colorClass: string;
  icon: string;
}

export const ESTADOS_RECOJO_LIST: EstadoRecojoOpcion[] = [
  { clave: EstadoRecojoEnum.POR_RECOGER, label: 'Por recoger', descripcion: 'Pendiente de inicio de recojo', colorClass: 'estado-pr', icon: 'fa-clock' },
  { clave: EstadoRecojoEnum.EN_PROCESO, label: 'En proceso de recojo', descripcion: 'En ruta / coordinación de recojo', colorClass: 'estado-ep', icon: 'fa-truck-fast' },
  { clave: EstadoRecojoEnum.RECOGIDO, label: 'Recogido', descripcion: 'Recogido de clínica / paciente', colorClass: 'estado-rc', icon: 'fa-clipboard-check' },
  { clave: EstadoRecojoEnum.DEVUELTO, label: 'Devuelto al almacén', descripcion: 'Ingresado físicamente al almacén', colorClass: 'estado-dv', icon: 'fa-warehouse' }
];

@Component({
  selector: 'app-inventory',
  standalone: true,
  imports: [CommonModule, FormsModule, DatePipe],
  templateUrl: './inventory.html',
  styleUrl: './inventory.css'
})
export class InventoryComponent implements OnInit, OnDestroy {
  private configService = inject(ConfigService);
  private apiService = inject(ApiService);
  public themeService = inject(ThemeService);
  private refreshService = inject(RefreshService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  public authService = inject(AuthService);

  private suscripcionRefresco?: Subscription;

  // Color de las guías: morado, o azul si el color primario ya es morado
  colorGuia = computed(() => this.esMorado(this.themeService.currentPrimaryColor()) ? '#2563eb' : '#8b5cf6');

  // Estado de la búsqueda
  searchTerm = signal('');

  // Mensaje cuando la búsqueda no encuentra nada
  avisoBusqueda = signal('');
  // Motivo por el que no se pudo cargar el stock
  errorCarga = signal('');
  // Término aplicado a la tabla de Equipos VAC (código o descripción)
  private terminoTablaVAC = '';
  // Serie buscada desde el buscador general; con valor, el detalle muestra los registros de esa serie
  busquedaSerie = signal('');

  // Lista de items de stock
  stockItems = signal<any[]>([]);

  // Estado de carga y paginación
  loading = signal(false);
  cargandoTransito = signal(false);
  nextUrl = signal<string | null>(null);
  prevUrl = signal<string | null>(null);
  totalCount = signal(0);
  paginaActual = signal(1);
  loadingExport = signal(false);

  // Calcula dinámicamente el total de páginas en base al count y al parámetro top de la URL
  totalPaginas = computed(() => {
    const top = this.obtenerTopDeUrl();
    return Math.ceil(this.totalCount() / top) || 1;
  });
  exportProgress = signal(0);

  // Título para filtros específicos (Traumatología)
  tipoCategoriaTitle = signal<string | null>(null);

  // Almacena la query de filtros activos (categoría, familia, tipo) para exportación y búsqueda
  currentFiltersQuery = signal<string>('');

  // Indica si el modo actual es de códigos fijos (ej: Equipos VAC) — habilita clic en toda la fila
  modoCodigosFijos = signal(false);

  // Estado de la vista de detalle CSG / VTA / TOTAL
  vistaDetalle = signal(false);
  tipoDetalle = signal<'CSG' | 'VTA' | 'TOTAL'>('CSG');
  tituloDetalleSeccion = computed(() => {
    if (this.tipoDetalle() === 'TOTAL') {
      return 'Detalle Total de Stock ERP';
    }
    return this.tipoDetalle() === 'VTA'
      ? 'Detalle de Venta Sujeta a Confirmación'
      : 'Detalle de Consignación';
  });
  productoSeleccionado = signal<any>(null);
  itemsConsignacion = signal<any[]>([]);       // Registros agregados con cantidad > 0
  itemsConsignacionCeros = signal<any[]>([]);  // Registros agregados que quedaron en cero
  itemsConsignacionRaw = signal<any[]>([]);    // Registros originales del kardex sin procesar
  equiposVACData = signal<any[]>([]);          // Registros consolidados de Equipos VAC de la API
  mostrarTablaActualVAC = signal(false);       // Controla si se visualiza la tabla principal en Equipos VAC

  // Permite verificar si el usuario tiene permiso para ver la tabla actual de Equipos VAC
  puedeVerTablaActualVAC = computed(() => {
    const usuario = this.authService.currentUser();
    if (!usuario) return false;
    const username = (usuario.username || '').toLowerCase();
    const areaId = (usuario.area_id || '').toLowerCase();
    const areaNombre = (usuario.area || '').toLowerCase();
    return username === 'nmalasquez' ||
      areaId === 'atenciones' || areaNombre === 'atenciones' ||
      areaId === 'desarrollo software' || areaNombre === 'desarrollo software' ||
      this.authService.esUsuarioDistribucion(usuario);
  });

  ordenResumenColumna = signal<'cantidad' | 'representante' | 'promedioDias' | 'lima' | 'provincia'>('cantidad');
  ordenResumenDireccion = signal<'asc' | 'desc'>('desc'); // default: de mayor a menor (desc)

  // Estado del ordenamiento por columna para la tabla principal (StockAprobado)
  ordenStockColumna = signal<string | null>(null);
  ordenStockDireccion = signal<'asc' | 'desc' | null>(null);

  /**
   * Alterna el ordenamiento por cualquier columna numérica de la tabla.
   * Estado 1: desc (flecha abajo) -> ordering=-columna
   * Estado 2: asc (flecha arriba) -> ordering=columna
   * Estado 3: deshabilitado (flecha doble) -> sin parámetro ordering
   * @param columna Identificador de la columna seleccionada
   */
  toggleOrdenStock(columna: string): void {
    if (this.ordenStockColumna() === columna) {
      if (this.ordenStockDireccion() === 'desc') {
        this.ordenStockDireccion.set('asc');
      } else {
        // Si estaba en asc, se deshabilita el ordenamiento
        this.ordenStockColumna.set(null);
        this.ordenStockDireccion.set(null);
      }
    } else {
      this.ordenStockColumna.set(columna);
      this.ordenStockDireccion.set('desc');
    }
    this.cargarStock();
  }

  toggleOrdenResumen(columna: 'cantidad' | 'representante' | 'promedioDias' | 'lima' | 'provincia'): void {
    if (this.ordenResumenColumna() === columna) {
      this.ordenResumenDireccion.set(this.ordenResumenDireccion() === 'asc' ? 'desc' : 'asc');
    } else {
      this.ordenResumenColumna.set(columna);
      this.ordenResumenDireccion.set((columna === 'cantidad' || columna === 'promedioDias' || columna === 'lima' || columna === 'provincia') ? 'desc' : 'asc');
    }
  }

  // Agrupa los equipos consolidados de VAC por representante (solo los "internados"), calcula recuento Lima/Provincia y promedio de días
  resumenEquiposVAC = computed(() => {
    if (!this.modoCodigosFijos()) {
      return [];
    }

    const mapa = new Map<string, { cantidad: number; lima: number; provincia: number; totalDias: number }>();
    const todosLosEquipos = this.equiposVACData();

    todosLosEquipos.forEach((reg: any) => {
      const cantidad = Math.round(reg.cantidad || 0);
      if (cantidad > 0) {
        const deposito = (reg.deposito || '').trim();
        if (deposito.endsWith('-VS') || deposito.endsWith('-C')) {
          const representante = (reg.representante || '').trim() || '—';
          const fecha = reg.fecha_mov || reg.fecha_movimiento;
          const dias = this.calcularDiasEmpleados(fecha);

          // Verificar si la jurisdicción de guia_info contiene LIMA o CALLAO
          const jur = (reg.guia_info?.jurisdiccion || reg.jurisdiccion || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
          const esLima = jur.includes('LIMA') || jur.includes('CALLAO');

          const actual = mapa.get(representante) || { cantidad: 0, lima: 0, provincia: 0, totalDias: 0 };
          mapa.set(representante, {
            cantidad: actual.cantidad + cantidad,
            lima: actual.lima + (esLima ? cantidad : 0),
            provincia: actual.provincia + (!esLima ? cantidad : 0),
            totalDias: actual.totalDias + (dias * cantidad)
          });
        }
      }
    });

    const resultado = Array.from(mapa.entries()).map(([representante, data]) => ({
      representante,
      cantidad: data.cantidad,
      lima: data.lima,
      provincia: data.provincia,
      promedioDias: data.cantidad > 0 ? Math.round(data.totalDias / data.cantidad) : 0
    }));

    // Ordenar en memoria según columna y dirección
    const col = this.ordenResumenColumna();
    const dir = this.ordenResumenDireccion();

    resultado.sort((a: any, b: any) => {
      if (col === 'cantidad') {
        return dir === 'desc' ? b.cantidad - a.cantidad : a.cantidad - b.cantidad;
      } else if (col === 'lima') {
        return dir === 'desc' ? b.lima - a.lima : a.lima - b.lima;
      } else if (col === 'provincia') {
        return dir === 'desc' ? b.provincia - a.provincia : a.provincia - b.provincia;
      } else if (col === 'promedioDias') {
        return dir === 'desc' ? b.promedioDias - a.promedioDias : a.promedioDias - b.promedioDias;
      } else {
        const comp = a.representante.localeCompare(b.representante);
        return dir === 'desc' ? -comp : comp;
      }
    });

    return resultado;
  });

  // Calcula el total general de los equipos asignados a los representantes
  totalEquiposVAC = computed(() => {
    return this.resumenEquiposVAC().reduce((acumulado, fila) => acumulado + fila.cantidad, 0);
  });

  // Calcula el total de equipos en Lima asignados a los representantes
  totalLimaEquiposVAC = computed(() => {
    return this.resumenEquiposVAC().reduce((acumulado, fila) => acumulado + fila.lima, 0);
  });

  // Calcula el total de equipos en Provincia asignados a los representantes
  totalProvinciaEquiposVAC = computed(() => {
    return this.resumenEquiposVAC().reduce((acumulado, fila) => acumulado + fila.provincia, 0);
  });

  // Calcula el promedio general de días internados de todos los equipos asignados
  promedioDiasTotalEquiposVAC = computed(() => {
    const todosLosEquipos = this.equiposVACData();
    let totalCantidad = 0;
    let totalDias = 0;

    todosLosEquipos.forEach((reg: any) => {
      const cantidad = Math.round(reg.cantidad || 0);
      if (cantidad > 0) {
        const deposito = (reg.deposito || '').trim();
        if (deposito.endsWith('-VS') || deposito.endsWith('-C')) {
          const fecha = reg.fecha_mov || reg.fecha_movimiento;
          const dias = this.calcularDiasEmpleados(fecha);
          totalCantidad += cantidad;
          totalDias += (dias * cantidad);
        }
      }
    });

    return totalCantidad > 0 ? Math.round(totalDias / totalCantidad) : 0;
  });
  loadingDetalle = signal(false);
  errorDetalle = signal<string | null>(null);

  // Modos de visualización del detalle
  mostrarKardexOriginal = signal(false);  // Muestra el kardex sin agregar
  mostrarCeros = signal(false);           // Muestra también los registros que quedaron en cero
  ordenFechaAscendente = signal(false);   // Orden de fecha: false = descendente (por defecto, igual que API)
  filtroAlmacenaje = signal('');          // Filtro de texto por tipo de almacenaje
  filtroSerie = signal('');               // Filtro de texto por número de serie
  filtroDeposito = signal('');            // Filtro de texto por nombre de depósito
  filtroSeguimiento = signal('');         // Filtro de texto por estado de seguimiento (solo Equipos VAC)
  filtroRepresentante = signal('');       // Filtro de texto por representante
  filtroDisponibilidad = signal('');      // Filtro de texto por disponibilidad (sólo para Equipos VAC)
  filtroPaciente = signal('');            // Filtro de texto por paciente (sólo para Equipos VAC en vista detalle general)
  ordenRepresentante = signal<'asc' | 'desc' | null>(null); // Orden por representante: asc, desc o deshabilitado (null)
  mostrarCodigoProductoDetalle = signal(true); // Controla la visibilidad de la columna Código Producto en detalle
  tiempoRestanteActualizacion = signal(60); // Segundos restantes para la actualización automática de Equipos VAC
  private intervaloActualizacion: any;    // Referencia al intervalo del temporizador

  // --- Estados para Seguimiento y Retorno de Equipos VAC (Área de Distribución) ---
  seguimientosMap = signal<Map<string, any>>(new Map()); // Mapea serie en mayúsculas a EV_Seguimiento
  modalSeguimientoAbierto = signal(false);
  equipoSeleccionadoSeguimiento = signal<any>(null);
  seguimientoActivo = signal<any>(null);
  comentariosSeguimiento = signal<any[]>([]);
  cargandoComentarios = signal(false);
  guardandoComentario = signal(false);
  nuevoComentarioTexto = signal('');

  // --- Estados para Modal de Información de Guía de Remisión ---
  modalGuiaAbierto = signal(false);
  guiaSeleccionada = signal<any>(null);
  cargandoGuia = signal(false);
  errorGuia = signal<string | null>(null);

  // --- Estados para Modal de Factura o Boleta ---
  modalFacturaAbierto = signal(false);
  facturaSeleccionada = signal<any>(null);
  documentoFactura = signal('');
  cargandoFactura = signal(false);
  errorFactura = signal<string | null>(null);


  // Items a mostrar según el modo activo, con filtrado y ordenamiento en memoria
  itemsVisibles = computed(() => {
    let items: any[];
    if (this.mostrarKardexOriginal()) items = this.itemsConsignacionRaw();
    else if (this.mostrarCeros()) items = [...this.itemsConsignacion(), ...this.itemsConsignacionCeros()];
    else items = this.itemsConsignacion();

    // Filtrar por tipo de almacenaje en memoria (búsqueda parcial sin distinción de mayúsculas)
    const filtroPorAlmacenaje = this.filtroAlmacenaje().trim().toLowerCase();
    if (filtroPorAlmacenaje) {
      items = items.filter(reg => (reg.tipo_almacenaje || '').toLowerCase().includes(filtroPorAlmacenaje));
    }

    // Filtrar por número de serie en memoria (búsqueda parcial sin distinción de mayúsculas)
    const filtroPorSerie = this.filtroSerie().trim().toLowerCase();
    if (filtroPorSerie) {
      items = items.filter(reg => (reg.numero_serie || '').toLowerCase().includes(filtroPorSerie));
    }

    // Filtrar por nombre de depósito en memoria (búsqueda parcial sin distinción de mayúsculas)
    const filtroPorDeposito = this.filtroDeposito().trim().toLowerCase();
    if (filtroPorDeposito) {
      items = items.filter(reg => (reg.nombre_deposito || '').toLowerCase().includes(filtroPorDeposito));
    }

    // Filtrar por estado de seguimiento en memoria (búsqueda inteligente por clave PR/EP/RC/DV y texto)
    const filtroPorSeg = this.filtroSeguimiento().trim().toLowerCase();
    if (filtroPorSeg) {
      items = items.filter(reg => {
        const serie = (reg.numero_serie || reg.serie || reg.activo || '').trim();
        const seg = this.obtenerSeguimiento(serie);
        const clave = this.obtenerClaveEstadoRecojo(seg).toLowerCase();
        const texto = this.obtenerTextoEstadoRecojo(seg).toLowerCase();

        // Mapeo directo por clave exacta o sinónimos
        if (filtroPorSeg === 'pr' || filtroPorSeg === 'por recoger' || filtroPorSeg === 'pendiente' || filtroPorSeg === 'recoger') {
          return clave === 'pr';
        }
        if (filtroPorSeg === 'ep' || filtroPorSeg === 'en proceso' || filtroPorSeg === 'proceso' || filtroPorSeg === 'en proceso de recojo') {
          return clave === 'ep';
        }
        if (filtroPorSeg === 'rc' || filtroPorSeg === 'recogido') {
          return clave === 'rc';
        }
        if (filtroPorSeg === 'dv' || filtroPorSeg === 'devuelto' || filtroPorSeg === 'devuelto al almacén' || filtroPorSeg === 'almacen' || filtroPorSeg === 'almacén') {
          return clave === 'dv';
        }

        return clave.includes(filtroPorSeg) || texto.includes(filtroPorSeg);
      });
    }

    // Filtrar por representante en memoria (búsqueda parcial sin distinción de mayúsculas)
    const filtroPorRepresentante = this.filtroRepresentante().trim().toLowerCase();
    if (filtroPorRepresentante) {
      items = items.filter(reg => (reg.representante || '').toLowerCase().includes(filtroPorRepresentante));
    }

    // Filtrar por disponibilidad en memoria (búsqueda parcial sin distinción de mayúsculas)
    const filtroPorDisponibilidad = this.filtroDisponibilidad().trim().toLowerCase();
    if (filtroPorDisponibilidad) {
      items = items.filter(reg => (reg.disponibilidad || '').toLowerCase().includes(filtroPorDisponibilidad));
    }

    // Filtrar por paciente en memoria (búsqueda parcial sin distinción de mayúsculas)
    const filtroPorPaciente = this.filtroPaciente().trim().toLowerCase();
    if (filtroPorPaciente) {
      items = items.filter(reg => (reg.paciente || '').toLowerCase().includes(filtroPorPaciente));
    }

    // Ordenar en memoria sin hacer consultas al servidor
    return [...items].sort((a, b) => {
      // Orden compuesto: representante primero (si está activo)
      if (this.modoCodigosFijos() && this.ordenRepresentante() !== null) {
        const repA = (a.representante || '').trim().toLowerCase();
        const repB = (b.representante || '').trim().toLowerCase();
        if (repA !== repB) {
          const factor = this.ordenRepresentante() === 'asc' ? 1 : -1;
          return repA.localeCompare(repB) * factor;
        }
      }

      // Orden secundario o principal por fecha de movimiento
      const fechaA = new Date(a.fecha_movimiento || 0).getTime();
      const fechaB = new Date(b.fecha_movimiento || 0).getTime();
      return this.ordenFechaAscendente() ? fechaA - fechaB : fechaB - fechaA;
    });
  });

  // Mapea los pacientes que tienen múltiples equipos asignados en la vista detalle a un índice de color único y lista de series
  pacientesRepetidosMap = computed(() => {
    if (!this.modoCodigosFijos()) {
      return new Map<string, { count: number; colorIndex: number; series: string[]; tooltip: string }>();
    }

    const items = this.itemsVisibles();
    const conteo = new Map<string, { count: number; series: string[] }>();

    // Contar ocurrencias y recopilar números de serie únicos por paciente normalizado
    items.forEach(reg => {
      const p = (reg.paciente || '').trim();
      if (p && p !== '—' && p !== '----' && p.toUpperCase() !== 'SIN PACIENTE') {
        const key = p.toUpperCase();
        const serie = (reg.numero_serie || '').trim();
        const info = conteo.get(key) || { count: 0, series: [] };
        info.count += 1;
        if (serie && serie !== '—' && serie !== '----' && !info.series.includes(serie)) {
          info.series.push(serie);
        }
        conteo.set(key, info);
      }
    });

    const mapaResultado = new Map<string, { count: number; colorIndex: number; series: string[]; tooltip: string }>();
    let colorIndex = 0;

    conteo.forEach((info, pacienteUpper) => {
      if (info.count > 1) {
        const seriesTexto = info.series.length > 0 ? ` (${info.series.join(', ')})` : '';
        const tooltip = `Paciente con ${info.count} equipos asignados${seriesTexto}`;
        mapaResultado.set(pacienteUpper, {
          count: info.count,
          colorIndex: colorIndex++,
          series: info.series,
          tooltip
        });
      }
    });

    return mapaResultado;
  });

  /**
   * Retorna el estilo, conteo y tooltip con series para pacientes con asignaciones duplicadas.
   * @param paciente Nombre del paciente.
   */
  obtenerEstiloPacienteDuplicado(paciente: string | null | undefined): { esDuplicado: boolean; clase: string; totalEquipos: number; tooltip: string } | null {
    if (!paciente || !this.modoCodigosFijos()) return null;
    const p = paciente.trim().toUpperCase();
    if (!p || p === '—' || p === '----' || p === 'SIN PACIENTE') return null;

    const data = this.pacientesRepetidosMap().get(p);
    if (data && data.count > 1) {
      return {
        esDuplicado: true,
        clase: `paciente-color-${data.colorIndex % 8}`,
        totalEquipos: data.count,
        tooltip: data.tooltip
      };
    }
    return null;
  }

  ngOnInit(): void {
    // Escuchar eventos de refresco desde el header
    this.suscripcionRefresco = this.refreshService.refresco$.subscribe(() => {
      console.log('Refrescando Stock Aprobado desde el Header...');
      this.tiempoRestanteActualizacion.set(60);
      this.cargarStock();
    });

    // Escuchar evento para limpiar la búsqueda
    this.refreshService.limpiarBusqueda$.subscribe(() => {
      console.log('Limpiando búsqueda por evento externo...');
      this.searchTerm.set('');
    });

    // Escuchar cambios en los parámetros de consulta (para filtrado por categoría o familia)
    this.route.queryParams.subscribe(params => {
      // Cerrar la vista detalle si el usuario navega a otra sección
      this.busquedaSerie.set('');
      if (this.vistaDetalle()) {
        this.regresarATabla();
      }
      this.avisoBusqueda.set('');
      this.terminoTablaVAC = '';

      // Resetear la visibilidad de la tabla actual de Equipos VAC al cambiar de filtros
      this.mostrarTablaActualVAC.set(false);

      // Limpiar el buscador cada vez que cambien los filtros de la URL (navegación desde sidebar)
      this.searchTerm.set('');

      // Deshabilitar por defecto el parámetro ordering al cambiar de ruta/opción de menú
      this.ordenStockColumna.set(null);
      this.ordenStockDireccion.set(null);

      const categoria = params['prod_id__cat_id__nombre'];
      const tipoCategoria = params['prod_id__cat_id__tipo_id__nombre'] || params['prod_id__cat_id__tipo'];
      const familia = params['prod_id__cat_id__familia_id__nombre'];
      const familiaTipo = params['prod_id__cat_id__familia_id__tipo'];
      const buscarParam = params['buscar']; // Nuevo: chequear si viene búsqueda en URL
      const typeKey = params['typeKey'];    // Nuevo: chequear si es modo de códigos fijos

      // Restricción para usuarios de Distribución: solo pueden acceder a Equipos VAC
      if (this.authService.esUsuarioDistribucion()) {
        if (typeKey !== 'VAC') {
          this.router.navigate(['/inventory'], { queryParams: { typeKey: 'VAC' } });
          return;
        }
      }

      let filterQuery = '';

      // --- Modo de códigos fijos (ej: Equipos VAC) ---
      if (typeKey) {
        const codigosFijos = this.configService.getCodigosFijos(typeKey);
        if (codigosFijos) {
          this.tiempoRestanteActualizacion.set(60);
          this.modoCodigosFijos.set(true);
          const label = this.configService.getMenuLabelByType(typeKey);
          this.tipoCategoriaTitle.set(label);
          this.currentFiltersQuery.set('');
          this.cargarStockCodigosFijos(codigosFijos);
          return;
        }
      }

      // Modo normal: limpiar estado de códigos fijos si se navega a otra sección
      this.modoCodigosFijos.set(false);

      // Construir la query acumulando filtros si están presentes
      if (tipoCategoria) {
        console.log('Filtrando por tipo de categoría:', tipoCategoria);
        filterQuery += `&prod_id__cat_id__tipo_id__nombre=${encodeURIComponent(tipoCategoria)}`;
        this.tipoCategoriaTitle.set(tipoCategoria);
      } else if (familiaTipo) {
        console.log('Filtrando por tipo de familia:', familiaTipo);
        filterQuery += `&prod_id__cat_id__familia_id__tipo=${encodeURIComponent(familiaTipo)}`;

        // Obtener el label legible del tipo de familia
        const label = this.configService.getMenuLabelByType(familiaTipo);
        this.tipoCategoriaTitle.set(label);
      } else {
        this.tipoCategoriaTitle.set(null);
      }

      if (categoria) {
        console.log('Filtrando por categoría:', categoria);
        filterQuery += `&prod_id__cat_id__nombre=${encodeURIComponent(categoria)}`;
      }

      if (familia) {
        console.log('Filtrando por familia:', familia);
        filterQuery += `&prod_id__cat_id__familia_id__nombre=${encodeURIComponent(familia)}`;
      }

      if (!tipoCategoria && !categoria && !familia && !familiaTipo) {
        console.log('Cargando Stock General (sin filtros en URL)...');
        this.searchTerm.set(''); // Limpiar buscador al volver a Stock General
        filterQuery = '';
      }

      this.currentFiltersQuery.set(filterQuery);
      this.cargarStock();
    });

    this.iniciarIntervaloVAC();
  }

  ngOnDestroy(): void {
    // Limpiar suscripción para evitar fugas de memoria
    this.suscripcionRefresco?.unsubscribe();
    if (this.intervaloActualizacion) {
      clearInterval(this.intervaloActualizacion);
    }
  }

  /**
   * Obtiene la query combinada de búsqueda, filtros activos y parámetro de ordenamiento.
   */
  private getCombinedQuery(): string {
    const term = this.searchTerm();
    const filters = this.currentFiltersQuery();
    const columna = this.ordenStockColumna();
    const direccion = this.ordenStockDireccion();

    let query = (term ? `&buscar=${encodeURIComponent(term)}` : '') + filters;

    if (columna && direccion) {
      const valorOrdering = direccion === 'desc' ? `-${columna}` : columna;
      query += `&ordering=${encodeURIComponent(valorOrdering)}`;
    }

    return query;
  }

  /**
   * Carga en paralelo el stock de una lista de códigos fijos (ej: Equipos VAC).
   * Une los resultados de todas las búsquedas y los procesa como si fueran una sola respuesta.
   * @param codigos Lista de códigos a consultar.
   */
  async cargarStockCodigosFijos(codigos: string[]): Promise<void> {
    this.errorCarga.set('');
    this.loading.set(true);
    this.stockItems.set([]);
    this.paginaActual.set(1);

    try {
      // 1. Obtener todos los registros consolidados desde la API de EquiposVAC con top=1000
      const respuesta = await firstValueFrom(this.apiService.getEquiposVAC(1000));
      const todosLosEquipos = respuesta?.results || (Array.isArray(respuesta) ? respuesta : []);

      // Guardar en la señal para su uso en la vista detalle
      this.equiposVACData.set(todosLosEquipos);
      this.cargarSeguimientosVAC();

      // 2. Procesar y agrupar por código de producto (prod) para armar la tabla resumen
      const itemsAgrupadosMap = new Map<string, any>();

      // Inicializar los códigos fijos para asegurar que aparezcan en la tabla principal
      codigos.forEach(codigo => {
        itemsAgrupadosMap.set(codigo, {
          id: Math.random(),
          displayCategory: codigo === 'A4-S0002' ? 'VAC' : (codigo === 'A4-S0003' ? 'VAC PLUS' : 'Equipos VAC'),
          prod_id: {
            codigo: codigo,
            descripcion: codigo === 'A4-S0002'
              ? 'EQUIPO VAC XLR8'
              : 'EQUIPO VAC XLR8 + PLUS',
            tipo: 'SG-IM'
          },
          disponible: 0,
          importacion: 0,
          inkjet: 0,
          acondicionado: 0,
          reesterilizado: 0,
          observados: 0,
          consignacion: 0,
          venta_sujeta: 0,
          stock_total: 0,

          // Columnas específicas para Equipos VAC
          stock_cx: 0,
          pendiente_revision: 0,
          ingenieria: 0,
          nueva_importacion: 0,
          internados: 0
        });
      });

      // Recorrer los registros de la base de datos para acumular cantidades reales
      todosLosEquipos.forEach((reg: any) => {
        const prodCodigo = (reg.prod || '').trim();
        if (!prodCodigo) return;

        // Asegurar que procesamos solo los códigos que nos interesan
        if (!itemsAgrupadosMap.has(prodCodigo)) {
          itemsAgrupadosMap.set(prodCodigo, {
            id: Math.random(),
            displayCategory: prodCodigo === 'A4-S0002' ? 'VAC' : (prodCodigo === 'A4-S0003' ? 'VAC PLUS' : 'Equipos VAC'),
            prod_id: {
              codigo: prodCodigo,
              descripcion: reg.descripcion || 'EQUIPO VAC',
              tipo: reg.tipo_producto || 'SG-IM'
            },
            disponible: 0,
            importacion: 0,
            inkjet: 0,
            acondicionado: 0,
            reesterilizado: 0,
            observados: 0,
            consignacion: 0,
            venta_sujeta: 0,
            stock_total: 0,

            // Columnas específicas para Equipos VAC
            stock_cx: 0,
            pendiente_revision: 0,
            ingenieria: 0,
            nueva_importacion: 0,
            internados: 0
          });
        }

        const itemObjeto = itemsAgrupadosMap.get(prodCodigo);
        const cantidad = Math.round(reg.cantidad || 0);

        // Actualizar descripción si viene en el registro
        if (reg.descripcion && itemObjeto.prod_id.descripcion === prodCodigo) {
          itemObjeto.prod_id.descripcion = reg.descripcion;
        }

        // Sumar al total y clasificar según las nuevas condiciones
        if (cantidad > 0) {
          const deposito = (reg.deposito || '').trim();
          const sector = (reg.sector || '').trim();

          // 1. Stock para Cx: (deposito=SG-APR || deposito=RRM-APR) && sector<>AN-ING && sector no inicia con PRI- && no es baja
          if ((deposito === 'SG-APR' || deposito === 'RRM-APR') && sector !== 'AN-ING' && !sector.startsWith('PRI-') && !this.esBajaVAC(deposito, sector)) {
            itemObjeto.stock_cx += cantidad;
          }

          // 2. Pendiente de Revision: deposito=SG-DEV || deposito=RRM-DEV
          if (deposito === 'SG-DEV' || deposito === 'RRM-DEV') {
            itemObjeto.pendiente_revision += cantidad;
          }

          // 3. Ingeniería - 6to Piso: (deposito=SG-APR || deposito=RRM-APR) && sector=AN-ING
          if ((deposito === 'SG-APR' || deposito === 'RRM-APR') && sector === 'AN-ING') {
            itemObjeto.ingenieria += cantidad;
          }

          // 4. Nueva Importación: deposito=RRM-APR && sector inicia con PRI-
          if (deposito === 'RRM-APR' && sector.startsWith('PRI-')) {
            itemObjeto.nueva_importacion += cantidad;
          }

          // 5. Internados: deposito contiene -VS o -C (equivalente a like '%-VS' o like '%-C')
          if (deposito.endsWith('-VS') || deposito.endsWith('-C')) {
            itemObjeto.internados += cantidad;
          }

          // Sumar al total general de stock (SOLO si no es baja, VAF ni CSA)
          if (!this.esBajaVAC(deposito, sector) && !deposito.endsWith('-VAF') && !deposito.endsWith('-CSA')) {
            itemObjeto.stock_total += cantidad;

            // Compatibilidad: mantener los campos originales
            const tieneCliente = reg.cliente && reg.cliente.trim() !== '' && reg.cliente.trim() !== '----';
            if (tieneCliente) {
              itemObjeto.consignacion += cantidad;
            } else {
              itemObjeto.disponible += cantidad;
            }
          }
        }
      });

      const todosLosResultados = this.filtrarTablaVAC(Array.from(itemsAgrupadosMap.values()));

      // Reutilizar el procesador de resultados con la estructura esperada
      this.procesarResultados({ results: todosLosResultados, count: todosLosResultados.length, next: null, previous: null });
    } catch (err) {
      console.error('Error al cargar stock por códigos fijos (Equipos VAC):', err);
      this.mostrarErrorCarga(err);
    }
  }

  /**
   * Carga los datos de stock desde la API.
   * @param urlOrSearch URL opcional para paginación (next/prev) o término de búsqueda.
   */
  cargarStock(urlOrSearch?: string): void {
    // Equipos VAC tiene su propia fuente de datos, no StockAprobado
    if (this.modoCodigosFijos()) {
      this.cargarStockCodigosFijos(this.configService.getCodigosFijos('VAC') || []);
      return;
    }

    if (this.ordenStockColumna() === 'trans' && !this.modoCodigosFijos()) {
      this.cargarStockOrdenadoPorTransito(urlOrSearch);
      return;
    }

    this.loading.set(true);
    this.errorCarga.set('');
    this.stockItems.set([]);

    const query = urlOrSearch || this.getCombinedQuery();

    // Extraer página si es una URL de paginación
    if (urlOrSearch && urlOrSearch.includes('page=')) {
      const match = urlOrSearch.match(/page=(\d+)/);
      if (match) this.paginaActual.set(parseInt(match[1]));
    } else if (!urlOrSearch || !urlOrSearch.includes('StockAprobado')) {
      // Si es una búsqueda nueva o carga inicial, resetear a página 1
      this.paginaActual.set(1);
    }

    const termino = this.searchTerm().trim();

    this.apiService.getStockAprobado(query).subscribe({
      next: (data) => {
        // Descartar la respuesta si mientras tanto se pasó a Equipos VAC
        if (this.modoCodigosFijos()) return;
        const sinResultados = (data?.results || []).length === 0;
        if (sinResultados && !urlOrSearch && termino.length >= 3) {
          this.buscarSerieStockERP(termino, data);
        } else {
          this.procesarResultados(data);
        }
      },
      error: (err) => this.manejarError(err)
    });
  }

  /**
   * Carga especial cuando el ordenamiento activo es por la columna TRANS. (Tránsito).
   * 1. Consulta SI_Transito paginado (sin top=1000, 60 en 60 por defecto por la API de DRF) con ?ordering=cant_pend o ?ordering=-cant_pend.
   * 2. Consolida la página actual por código de producto único acumulando cant_pend.
   * 3. Consulta StockAprobado en lotes de máximo 10 productos por consulta (&prod_id__codigo__in=...).
   * 4. Mantiene la paginación activa utilizando las URLs next/prev devueltas por SI_Transito para una respuesta ultra rápida.
   * 5. Si SI_Transito no contiene registros (count 0), muestra la tabla StockAprobado estándar sin filtro.
   */
  async cargarStockOrdenadoPorTransito(urlOrSearch?: string): Promise<void> {
    this.loading.set(true);
    this.errorCarga.set('');
    this.cargandoTransito.set(true);

    const dir = this.ordenStockDireccion() || 'desc';
    const orderingVal = dir === 'desc' ? '-cant_pend' : 'cant_pend';

    // Determinar los parámetros o URL de paginación para SI_Transito
    let paramsOrUrl: any;
    if (urlOrSearch && (urlOrSearch.includes('SI_Transito') || urlOrSearch.includes('page='))) {
      paramsOrUrl = urlOrSearch;
      const match = urlOrSearch.match(/page=(\d+)/);
      if (match) {
        this.paginaActual.set(parseInt(match[1], 10));
      }
    } else {
      this.paginaActual.set(1);
      paramsOrUrl = { ordering: orderingVal };
    }

    try {
      // 1. Consultar SI_Transito con la paginación estándar de la API (60 por página por defecto)
      const transitoResp = await firstValueFrom(this.apiService.getSITransito(paramsOrUrl));
      const transitoList = transitoResp?.results || (Array.isArray(transitoResp) ? transitoResp : []);
      const totalCountTrans = transitoResp?.count || transitoList.length;

      // Actualizar URLs de paginación directa provenientes de SI_Transito
      this.nextUrl.set(transitoResp?.next ? this.apiService.fixUrl(transitoResp.next) : null);
      this.prevUrl.set(transitoResp?.previous ? this.apiService.fixUrl(transitoResp.previous) : null);

      // Si la tabla de tránsito está completamente vacía (count 0), mostrar StockAprobado completo como fallback
      if (transitoList.length === 0) {
        const fallbackQuery = '?format=json';
        const stockResp = await firstValueFrom(this.apiService.getStockAprobado(fallbackQuery));
        this.procesarResultados(stockResp);
        return;
      }

      // 2. Consolidar por código limpio en la página actual y mantener la lista de códigos ordenados
      const mapaTransito = new Map<string, { cant: number; desc: string; rawCode: string }>();
      const codigosUnicos: string[] = [];

      transitoList.forEach((reg: any) => {
        let fullCode = (reg.prod || reg.codigo || reg.prod_id?.codigo || '').trim();
        if (!fullCode) return;
        let cleanCode = fullCode.includes(':') ? fullCode.split(':')[1].trim() : fullCode.trim();
        const cant = Math.round(Number(reg.cant_pend || 0));

        if (!mapaTransito.has(cleanCode)) {
          codigosUnicos.push(cleanCode);
          mapaTransito.set(cleanCode, {
            cant: cant,
            desc: reg.descripcion || reg.prod_desc || cleanCode,
            rawCode: fullCode
          });
        } else {
          const itemTrans = mapaTransito.get(cleanCode)!;
          itemTrans.cant += cant;
        }
      });

      // 3. Dividir los códigos de la página en lotes de máximo 10 productos
      const BATCH_SIZE = 10;
      const lotesCodigos: string[][] = [];
      for (let i = 0; i < codigosUnicos.length; i += BATCH_SIZE) {
        lotesCodigos.push(codigosUnicos.slice(i, i + BATCH_SIZE));
      }

      // 4. Realizar consultas en simultáneo a StockAprobado en bloques de 10 productos
      const promesasStock = lotesCodigos.map(lote => {
        const codigosParaQuery = new Set<string>();
        lote.forEach(c => {
          codigosParaQuery.add(c);
          const raw = mapaTransito.get(c)?.rawCode;
          if (raw) codigosParaQuery.add(raw);
        });
        const codigosParam = Array.from(codigosParaQuery).map(c => encodeURIComponent(c)).join(',');
        const queryLote = `&prod_id__codigo__in=${codigosParam}`;
        return firstValueFrom(this.apiService.getStockAprobado(queryLote)).catch(err => {
          console.warn('Error al consultar lote de StockAprobado:', err);
          return { results: [] };
        });
      });

      const respuestasLotes = await Promise.all(promesasStock);

      // 5. Agrupar los resultados recibidos desde StockAprobado
      const stockMap = new Map<string, any>();
      respuestasLotes.forEach((res: any) => {
        const items = res?.results || (Array.isArray(res) ? res : []);
        items.forEach((item: any) => {
          let fullCode = item.prod_id?.codigo || '';
          let cleanCode = fullCode.includes(':') ? fullCode.split(':')[1].trim() : fullCode.trim();
          const key = cleanCode || fullCode;

          if (stockMap.has(key)) {
            const existing = stockMap.get(key);
            existing.disponible = (existing.disponible || 0) + (item.disponible || 0);
            existing.reservado = (existing.reservado || 0) + (item.reservado || 0);
            existing.importacion = (existing.importacion || 0) + (item.importacion || 0);
            existing.acondicionado = (existing.acondicionado || 0) + (item.acondicionado || 0);
            existing.reesterilizado = (existing.reesterilizado || 0) + (item.reesterilizado || 0);
            existing.observados = (existing.observados || 0) + (item.observados || 0);
            existing.consignacion = (existing.consignacion || 0) + (item.consignacion || 0);
            existing.venta_sujeta = (existing.venta_sujeta || 0) + (item.venta_sujeta || 0);
            existing.stock = (existing.stock || 0) + (item.stock || 0);
          } else {
            const newItem = { ...item };
            if (newItem.prod_id) {
              newItem.prod_id = { ...newItem.prod_id, codigo: cleanCode };
            }
            newItem.displayCategory = newItem.displayCategory || newItem.prod_id?.cat_id?.nombre || '-';
            stockMap.set(key, newItem);
          }
        });
      });

      // 6. Construir la lista final EXCLUSIVAMENTE para los productos de la página actual de tránsito
      const finalItems: any[] = [];
      codigosUnicos.forEach(code => {
        const infoTrans = mapaTransito.get(code)!;
        const baseItem = stockMap.get(code) || {
          id: Math.random(),
          displayCategory: '-',
          prod_id: {
            codigo: code,
            descripcion: infoTrans.desc || code,
            tipo: 'SG-IM'
          },
          disponible: 0,
          reservado: 0,
          importacion: 0,
          acondicionado: 0,
          reesterilizado: 0,
          observados: 0,
          consignacion: 0,
          venta_sujeta: 0,
          stock: 0
        };
        baseItem.trans = infoTrans.cant;
        finalItems.push(baseItem);
      });

      // 7. Mostrar la tabla con los ítems de la página actual y mantener la paginación total
      this.stockItems.set(finalItems);
      this.totalCount.set(totalCountTrans);
    } catch (err) {
      console.error('Error al cargar stock ordenado por tránsito:', err);
      this.mostrarErrorCarga(err);
    } finally {
      this.loading.set(false);
      this.cargandoTransito.set(false);
    }
  }

  /**
   * Carga asíncronamente la mercancía en tránsito desde la API SI_Transito con top=1000.
   * Suma el campo 'cantidad' por código de producto coincidente y actualiza la lista stockItems.
   */
  cargarTransito(): void {
    this.cargandoTransito.set(true);

    this.apiService.getSITransito(1000).subscribe({
      next: (data) => {
        const transitoList = data?.results || (Array.isArray(data) ? data : []);
        const mapaTransito = new Map<string, number>();

        transitoList.forEach((reg: any) => {
          let fullCode = reg.prod || reg.codigo || reg.prod_id?.codigo || '';
          let cleanCode = fullCode.includes(':') ? fullCode.split(':')[1].trim() : fullCode.trim();
          if (cleanCode) {
            const cant = Math.round(Number(reg.cant_pend || 0));
            mapaTransito.set(cleanCode, (mapaTransito.get(cleanCode) || 0) + cant);
          }
        });

        // Actualizar la lista actual de stockItems con el valor de tránsito (o 0 si no tiene)
        const updatedItems = this.stockItems().map(item => {
          const code = item.prod_id?.codigo || '';
          const transitoSum = mapaTransito.get(code) || 0;
          return { ...item, trans: transitoSum };
        });

        this.stockItems.set(updatedItems);
        this.cargandoTransito.set(false);
        console.log('Tránsito cargado exitosamente. Ítems procesados:', transitoList.length);
      },
      error: (err) => {
        console.error('Error al cargar mercancía en tránsito (SI_Transito):', err);
        this.cargandoTransito.set(false);
      }
    });
  }

  private procesarResultados(data: any): void {
    console.log('Procesando resultados:', data);
    const results = data.results || (Array.isArray(data) ? data : []);

    // Agregación de items por código (sin prefijo tipo: )
    const aggregated = new Map<string, any>();

    results.forEach((item: any) => {
      // Extraer código sin prefijo (ej: "MER:XF-DMDF1" -> "XF-DMDF1")
      let fullCode = item.prod_id?.codigo || '';
      let cleanCode = fullCode.includes(':') ? fullCode.split(':')[1].trim() : fullCode.trim();

      const key = cleanCode || fullCode;

      // Obtener filtros activos para limpiar la visualización de categorías
      const activeType = this.tipoCategoriaTitle();
      const activeCatName = this.route.snapshot.queryParams['prod_id__cat_id__nombre'];

      // Manejar múltiples categorías (M2M)
      let cats = item.prod_id?.cat_ids || item.prod_id?.cat_id;
      let catDisplay = '';
      if (Array.isArray(cats)) {
        let filteredCats = cats;

        if (activeType) {
          // Si filtramos por TIPO (Trauma), mostramos solo las categorías de ese tipo
          filteredCats = cats.filter(c => {
            const t = c.tipo || c.tipo_id;
            const tName = typeof t === 'string' ? t : t?.nombre;
            return tName === activeType;
          });
        } else if (activeCatName) {
          // Si filtramos por NOMBRE de categoría, mostramos solo esa
          filteredCats = cats.filter(c => c.nombre === activeCatName);
        }

        // Si el filtro no arroja resultados o no hay filtro activo, mostramos todos sin duplicar nombres
        const displayList = filteredCats.length > 0 ? filteredCats : cats;
        const uniqueNames = Array.from(new Set(displayList.map(c => c.nombre)));
        catDisplay = uniqueNames.join(', ');
      } else if (cats && cats.nombre) {
        catDisplay = cats.nombre;
      } else {
        catDisplay = '-';
      }
      // Asignar displayCategory, respetando etiquetas fijas para Equipos VAC
      if (this.modoCodigosFijos()) {
        item.displayCategory = cleanCode === 'A4-S0002' ? 'VAC' : (cleanCode === 'A4-S0003' ? 'VAC PLUS' : 'Equipos VAC');
      } else {
        item.displayCategory = catDisplay;
      }

      if (aggregated.has(key)) {
        const existing = aggregated.get(key);
        // Sumar cantidades en paralelo
        existing.disponible = (existing.disponible || 0) + (item.disponible || 0);
        existing.importacion = (existing.importacion || 0) + (item.importacion || 0);
        existing.acondicionado = (existing.acondicionado || 0) + (item.acondicionado || 0);
        existing.reesterilizado = (existing.reesterilizado || 0) + (item.reesterilizado || 0);
        existing.observados = (existing.observados || 0) + (item.observados || 0);
        existing.consignacion = (existing.consignacion || 0) + (item.consignacion || 0);
        existing.venta_sujeta = (existing.venta_sujeta || 0) + (item.venta_sujeta || 0);
        existing.stock = (existing.stock || 0) + (item.stock || 0);

        // Sumar columnas específicas de VAC
        existing.stock_cx = (existing.stock_cx || 0) + (item.stock_cx || 0);
        existing.pendiente_revision = (existing.pendiente_revision || 0) + (item.pendiente_revision || 0);
        existing.ingenieria = (existing.ingenieria || 0) + (item.ingenieria || 0);
        existing.nueva_importacion = (existing.nueva_importacion || 0) + (item.nueva_importacion || 0);
        existing.internados = (existing.internados || 0) + (item.internados || 0);
      } else {
        // Clonar y limpiar el código
        const newItem = { ...item, trans: 0 };
        if (newItem.prod_id) {
          newItem.prod_id = { ...newItem.prod_id, codigo: cleanCode };
        }
        aggregated.set(key, newItem);
      }
    });

    const finalResults = Array.from(aggregated.values());

    this.stockItems.set(finalResults);
    this.nextUrl.set(data.next || null);
    this.prevUrl.set(data.previous || null);

    // Recalcular totalCount restando los duplicados eliminados en esta página
    const reduction = results.length - finalResults.length;
    const currentTotal = data.count || results.length;
    this.totalCount.set(currentTotal - reduction);

    this.loading.set(false);
    console.log('Carga finalizada. Items originales:', results.length, 'Agregados:', finalResults.length);

    // Cargar información de mercancía en tránsito asíncronamente si no está en modo de códigos fijos
    if (!this.modoCodigosFijos()) {
      this.cargarTransito();
    }
  }

  /**
   * Vacía la tabla y muestra por qué falló la carga.
   */
  private mostrarErrorCarga(err: any): void {
    this.stockItems.set([]);
    this.nextUrl.set(null);
    this.prevUrl.set(null);
    this.totalCount.set(0);
    this.errorCarga.set(`No se pudo cargar el stock. ${this.describirError(err)}`);
    this.loading.set(false);
  }

  /**
   * Explica en palabras por qué falló una petición.
   */
  private describirError(err: any): string {
    const estado = err?.status;
    if (estado === 0) return 'No hay conexión con el servidor. Revisa tu red e intenta nuevamente.';
    if (estado === 401) return 'Tu sesión venció. Vuelve a iniciar sesión.';
    if (estado === 403) return 'Tu usuario no tiene permiso para ver esta información.';
    if ([408, 504, 524].includes(estado)) return `El servidor tardó demasiado en responder (error ${estado}). Intenta nuevamente.`;
    if (estado >= 500) return `El servidor tuvo un problema (error ${estado}). Intenta nuevamente en unos minutos.`;
    const detalle = typeof err?.error?.detail === 'string' ? ` ${err.error.detail}` : '';
    return estado ? `El servidor respondió con el error ${estado}.${detalle}` : 'Ocurrió un error inesperado al leer la respuesta.';
  }

  private manejarError(err: any): void {
    console.error('Error en cargarStock:', err);
    this.mostrarErrorCarga(err);
  }

  /**
   * Navega a la página siguiente.
   */
  nextPage(): void {
    if (this.nextUrl()) {
      this.cargarStock(this.nextUrl()!);
    }
  }

  /**
   * Navega a la página anterior.
   */
  prevPage(): void {
    if (this.prevUrl()) {
      this.cargarStock(this.prevUrl()!);
    }
  }

  /**
   * Descarga todos los registros de la búsqueda actual en un archivo Excel.
   * El backend arma el archivo en streaming: Equipos VAC, o el stock aprobado agrupado por código con tránsito.
   */
  async descargarExcel() {
    if (this.loadingExport()) return;

    this.loadingExport.set(true);
    this.exportProgress.set(0);
    const alProgresar = (porcentaje: number) => this.exportProgress.set(porcentaje);

    try {
      if (this.modoCodigosFijos()) {
        // Sin acceso a la tabla actual solo se exportan los equipos internados
        const soloInternados = !this.mostrarTablaActualVAC() || !this.puedeVerTablaActualVAC();
        await this.apiService.descargarExcel('EquiposVAC/exportar_excel/', { solo_internados: soloInternados ? '1' : '' }, alProgresar);
        return;
      }

      // Mismos filtros, búsqueda y orden que la tabla (la query combinada empieza con '&')
      const filtros: Record<string, string> = {};
      new URLSearchParams(this.getCombinedQuery().replace(/^&/, '')).forEach((valor, clave) => filtros[clave] = valor);
      await this.apiService.descargarExcel('StockAprobado/exportar_excel/', filtros, alProgresar);
    } catch (error: any) {
      console.error('Error exportando a Excel:', error);
      alert(error?.message || 'Error al generar el archivo Excel');
    } finally {
      this.loadingExport.set(false);
    }
  }

  /**
   * Realiza la búsqueda de productos.
   */
  buscar(): void {
    const termino = this.searchTerm().trim();
    this.searchTerm.set(termino);
    this.avisoBusqueda.set('');
    this.errorCarga.set('');

    if (this.modoCodigosFijos()) {
      this.buscarEnEquiposVAC(termino);
      return;
    }

    // El orden por tránsito no admite búsqueda: se quita para que el término se aplique
    if (termino && this.ordenStockColumna() === 'trans') {
      this.ordenStockColumna.set(null);
      this.ordenStockDireccion.set(null);
    }
    this.cargarStock();
  }

  /**
   * Busca en Equipos VAC: primero por número de serie (abre sus registros) y luego por código o descripción.
   */
  private async buscarEnEquiposVAC(termino: string): Promise<void> {
    const codigos = this.configService.getCodigosFijos('VAC') || [];
    this.terminoTablaVAC = '';
    if (!termino) {
      this.cargarStockCodigosFijos(codigos);
      return;
    }

    this.loading.set(true);
    try {
      const respuesta = await firstValueFrom(this.apiService.getEquiposVAC(1000));
      if (!this.modoCodigosFijos()) return;
      const equipos = respuesta?.results || (Array.isArray(respuesta) ? respuesta : []);
      this.equiposVACData.set(equipos);

      const registros = this.filtrarEquiposPorSerie(equipos, termino);
      if (registros.length > 0) {
        this.abrirDetalleSerie(termino, registros);
        this.itemsConsignacionRaw.set(registros);
        this.itemsConsignacion.set(registros);
        // El depósito y el tipo de almacenaje solo se ven en el kardex: necesarios si el equipo no está activo
        this.mostrarKardexOriginal.set(registros.some((reg: any) => this.estaFueraDeStockVAC(reg)));
        this.cargarSeguimientosVAC();
        return;
      }

      this.terminoTablaVAC = termino;
      await this.cargarStockCodigosFijos(codigos);
      if (this.errorCarga()) return;
      if (this.stockItems().length === 0) {
        // Sin coincidencias: se deja la tabla completa y se avisa
        this.terminoTablaVAC = '';
        this.avisoBusqueda.set(`No se encontró «${termino}» en Equipos VAC.`);
        await this.cargarStockCodigosFijos(codigos);
      }
    } catch (err) {
      console.error('Error al buscar en Equipos VAC:', err);
      this.avisoBusqueda.set(`No se pudo realizar la búsqueda. ${this.describirError(err)}`);
    } finally {
      this.loading.set(false);
    }
  }

  /**
   * Equipos cuya serie contiene el término. Sin acceso a la tabla actual solo se devuelven los internados.
   */
  private filtrarEquiposPorSerie(equipos: any[], termino: string): any[] {
    const buscado = termino.toLowerCase();
    return equipos
      .filter((reg: any) => {
        const dep = (reg.deposito || '').trim();
        const internado = Math.round(reg.cantidad || 0) > 0 && (dep.endsWith('-VS') || dep.endsWith('-C'));
        return this.puedeVerTablaActualVAC() || internado;
      })
      .map((reg: any) => this.mapearEquipoVAC(reg))
      .filter((reg: any) => reg.numero_serie.toLowerCase().includes(buscado));
  }

  /**
   * Filtra la tabla resumen de Equipos VAC por el código o la descripción buscados.
   */
  private filtrarTablaVAC(items: any[]): any[] {
    const buscado = this.terminoTablaVAC.toLowerCase();
    if (!buscado) return items;
    return items.filter(item => `${item.prod_id.codigo} ${item.prod_id.descripcion}`.toLowerCase().includes(buscado));
  }

  /**
   * Busca una serie en Stock_ERP cuando ningún producto coincide con el término, y abre sus registros.
   * @param sinProductos Respuesta vacía de StockAprobado, para pintar la tabla si tampoco hay series.
   */
  private async buscarSerieStockERP(termino: string, sinProductos: any): Promise<void> {
    const vigente = () => !this.modoCodigosFijos() && this.searchTerm().trim() === termino;
    try {
      const top = 1000;
      const buscado = termino.toLowerCase();
      const coincide = (reg: any) => (reg.numero_serie || '').toLowerCase().includes(buscado);

      const primera: any = await firstValueFrom(this.apiService.getStockERPPorSerie(termino, top));
      let registros: any[] = primera?.results || [];
      // Si llegan otras series, el backend aún no filtra por serie: no recorrer toda la tabla
      if (primera?.next && registros.every(coincide)) {
        const paginas = Math.ceil((primera.count || 0) / top);
        const resto = await Promise.all(Array.from({ length: paginas - 1 }, (_, i) =>
          firstValueFrom(this.apiService.getStockERPPorSerie(termino, top, i + 2))));
        resto.forEach((resp: any) => registros = registros.concat(resp?.results || []));
      }
      registros = registros.filter(coincide);
      if (!vigente()) return;

      if (registros.length === 0) {
        this.procesarResultados(sinProductos);
        this.avisoBusqueda.set(`No se encontró «${termino}» como código, descripción ni número de serie.`);
        return;
      }

      this.tipoDetalle.set('TOTAL');
      this.abrirDetalleSerie(termino, registros);
      this.aplicarMovimientosERP(registros);
      // Si todo quedó en cero, mostrarlo igual: es la serie que se buscó
      this.mostrarCeros.set(this.itemsConsignacion().length === 0);
      this.loading.set(false);
    } catch (err) {
      console.error('Error al buscar la serie en Stock_ERP:', err);
      if (!vigente()) return;
      this.procesarResultados(sinProductos);
      this.avisoBusqueda.set(`No se pudo buscar por número de serie. ${this.describirError(err)}`);
    }
  }

  /**
   * Abre la vista detalle con el encabezado de la serie buscada y los filtros limpios.
   */
  private abrirDetalleSerie(termino: string, registros: any[]): void {
    const productos = new Set(registros.map(reg => `${(reg.codigo_producto || '').trim()} - ${(reg.descripcion || '').trim()}`));
    this.busquedaSerie.set(termino);
    this.productoSeleccionado.set({
      prod_id: {
        codigo: `SERIE: ${termino.toUpperCase()}`,
        descripcion: productos.size === 1 ? [...productos][0] : `${productos.size} productos con esta serie`
      }
    });
    this.itemsConsignacionCeros.set([]);
    this.mostrarKardexOriginal.set(false);
    this.mostrarCeros.set(false);
    this.ordenFechaAscendente.set(false);
    this.filtroAlmacenaje.set('');
    this.filtroSerie.set('');
    this.filtroDeposito.set('');
    this.filtroSeguimiento.set('');
    this.filtroRepresentante.set('');
    this.filtroDisponibilidad.set('');
    this.filtroPaciente.set('');
    this.mostrarCodigoProductoDetalle.set(true);
    this.errorDetalle.set(null);
    this.loadingDetalle.set(false);
    this.vistaDetalle.set(true);
  }

  /**
   * Abre la tarjeta de detalle CSG consultando la tabla Stock_ERP.
   * @param item Registro del inventario con campo consignacion > 0.
   */
  async verDetalleCSG(item: any): Promise<void> {
    await this.cargarDetalleStockERP(item, 'CONSIGNACION', 'CSG');
  }

  /**
   * Abre la tarjeta de detalle VTA (Venta Sujeta a Confirmación) consultando la tabla Stock_ERP.
   * @param item Registro del inventario con campo venta_sujeta > 0.
   */
  async verDetalleVTA(item: any): Promise<void> {
    await this.cargarDetalleStockERP(item, 'VTA. SUJET. A CONF(MER)/BIENES DE USO', 'VTA');
  }

  /**
   * Abre la tarjeta de detalle Total consultando todos los registros de Stock_ERP sin filtro de tipo de almacenaje.
   * @param item Registro del inventario seleccionado.
   */
  async verDetalleTotal(item: any): Promise<void> {
    await this.cargarDetalleStockERP(item, undefined, 'TOTAL');
  }

  /**
   * Método privado reusable para consultar el detalle en Stock_ERP según el tipo de almacenaje y la vista seleccionada.
   * Evita la duplicación de código según las reglas de buenas prácticas del proyecto.
   * @param item Registro seleccionado.
   * @param tipoAlmacenaje Filtro de almacenaje para la API (ej: 'CONSIGNACION' o 'VTA. SUJET. A CONF(MER)/BIENES DE USO').
   * @param tipoDetalle Modo de detalle ('CSG', 'VTA' o 'TOTAL').
   */
  private async cargarDetalleStockERP(item: any, tipoAlmacenaje: string | undefined, tipoDetalle: 'CSG' | 'VTA' | 'TOTAL'): Promise<void> {
    const codigo = item.prod_id?.codigo;
    if (!codigo) return;

    this.tipoDetalle.set(tipoDetalle);
    this.productoSeleccionado.set(item);
    this.itemsConsignacion.set([]);
    this.itemsConsignacionCeros.set([]);
    this.itemsConsignacionRaw.set([]);
    this.mostrarKardexOriginal.set(false);
    this.mostrarCeros.set(false);
    this.ordenFechaAscendente.set(false);
    this.filtroAlmacenaje.set('');
    this.filtroSerie.set('');
    this.filtroDeposito.set('');
    this.errorDetalle.set(null);
    this.loadingDetalle.set(true);
    this.vistaDetalle.set(true);

    try {
      const top = 1000;

      // Primera consulta con top=1000 para minimizar páginas necesarias
      const primeraRespuesta: any = await firstValueFrom(
        tipoDetalle === 'TOTAL'
          ? this.apiService.getStockERPTodos(codigo, top)
          : this.apiService.getStockERP(codigo, tipoAlmacenaje || '', top)
      );

      if (!primeraRespuesta) throw new Error('Sin respuesta del servidor');

      let todosLosResultados = [...(primeraRespuesta.results || [])];

      // Si hay más páginas, cargarlas todas en paralelo
      if (primeraRespuesta.next) {
        const totalRegistros = primeraRespuesta.count || 0;
        const totalPaginas = Math.ceil(totalRegistros / top);
        console.log(`Stock_ERP (${tipoDetalle}): ${totalRegistros} registros en ${totalPaginas} páginas. Cargando páginas restantes en paralelo...`);

        const promesas: Promise<any>[] = [];
        for (let pagina = 2; pagina <= totalPaginas; pagina++) {
          const urlPagina = tipoDetalle === 'TOTAL'
            ? `Stock_ERP/?page=${pagina}&top=${top}&codigo_producto=${encodeURIComponent(codigo)}`
            : `Stock_ERP/?page=${pagina}&top=${top}&codigo_producto=${encodeURIComponent(codigo)}&tipo_almacenaje=${encodeURIComponent(tipoAlmacenaje || '')}`;
          promesas.push(firstValueFrom(this.apiService.getStockERPPagina(urlPagina)));
        }

        const respuestasPaginadas = await Promise.all(promesas);
        respuestasPaginadas.forEach((resp: any) => {
          todosLosResultados = [...todosLosResultados, ...(resp?.results || [])];
        });
      }

      console.log(`Stock_ERP (${tipoDetalle}): ${todosLosResultados.length} registros totales cargados.`);

      this.aplicarMovimientosERP(todosLosResultados);

      this.loadingDetalle.set(false);

    } catch (err) {
      console.error(`Error al cargar detalle ${tipoDetalle}:`, err);
      this.errorDetalle.set('No se pudo cargar el detalle. Intente nuevamente.');
      this.loadingDetalle.set(false);
    }
  }

  /**
   * Abre la tarjeta de detalle para ítems de códigos fijos (ej: Equipos VAC).
   * Consulta todos los movimientos de Stock_ERP sin filtro de tipo de almacenaje.
   * @param item Registro del inventario a detallar.
   */
  async verDetalleTodos(item: any): Promise<void> {
    this.tiempoRestanteActualizacion.set(60);
    const codigo = item.prod_id?.codigo;
    if (!codigo) return;

    this.productoSeleccionado.set(item);
    this.itemsConsignacion.set([]);
    this.itemsConsignacionCeros.set([]);
    this.itemsConsignacionRaw.set([]);
    this.mostrarKardexOriginal.set(false);
    this.mostrarCeros.set(false);
    this.ordenFechaAscendente.set(false);
    this.filtroSerie.set('');
    this.filtroDeposito.set('');
    this.filtroRepresentante.set('');
    this.filtroDisponibilidad.set('');
    this.mostrarCodigoProductoDetalle.set(false);
    this.errorDetalle.set(null);
    this.loadingDetalle.set(true);
    this.vistaDetalle.set(true);

    try {
      // 1. Obtener la información consolidada en tiempo real de la base de datos (con top=1000)
      const respuesta = await firstValueFrom(this.apiService.getEquiposVAC(1000));
      const todosLosEquipos = respuesta?.results || (Array.isArray(respuesta) ? respuesta : []);

      // Actualizar la señal en memoria para mantener los datos frescos
      this.equiposVACData.set(todosLosEquipos);

      // 2. Filtrar los equipos que corresponden al código seleccionado
      const equiposFiltrados = todosLosEquipos.filter((reg: any) => (reg.prod || '').trim() === codigo);

      // 3. Mapear cada equipo al formato consumido por la tabla de detalle
      const todosLosResultados = equiposFiltrados.map((reg: any) => this.mapearEquipoVAC(reg));

      console.log(`Equipos VAC Detalle: ${todosLosResultados.length} registros cargados.`);
      this.cargarSeguimientosVAC();

      // Guardar en las señales de detalle (Raw tiene todos los registros)
      this.itemsConsignacionRaw.set(todosLosResultados);

      // Filtrar para excluir los equipos que se encuentran en depósitos de baja, VAF o CSA
      const sinBajas = todosLosResultados.filter((reg: any) => {
        const dep = reg.nombre_deposito || '';
        return !this.esBajaVAC(dep, reg.sector) && !dep.endsWith('-VAF') && !dep.endsWith('-CSA');
      });
      this.itemsConsignacion.set(sinBajas);
      this.itemsConsignacionCeros.set([]);

      this.loadingDetalle.set(false);

    } catch (err) {
      console.error('Error al cargar detalle VAC:', err);
      this.errorDetalle.set('No se pudo cargar el detalle. Intente nuevamente.');
      this.loadingDetalle.set(false);
    }
  }

  // Abre el detalle de todos los equipos VAC internados, agrupados/ordenados por representante en el frontend
  async verDetalleTotalGeneralVAC(representanteFiltro?: string): Promise<void> {
    this.tiempoRestanteActualizacion.set(60);
    const repTexto = representanteFiltro && representanteFiltro.trim() !== '' && representanteFiltro.trim() !== '—'
      ? representanteFiltro.trim()
      : (representanteFiltro === '—' ? '—' : '');

    // Definimos un producto seleccionado ficticio para mostrar en la cabecera
    this.productoSeleccionado.set({
      prod_id: {
        codigo: 'TOTAL GENERAL',
        descripcion: repTexto ? `EQUIPOS VAC INTERNADOS - ${repTexto}` : 'TODOS LOS EQUIPOS VAC INTERNADOS'
      }
    });
    this.itemsConsignacion.set([]);
    this.itemsConsignacionCeros.set([]);
    this.itemsConsignacionRaw.set([]);
    this.mostrarKardexOriginal.set(false);
    this.mostrarCeros.set(false);
    this.ordenFechaAscendente.set(false);
    this.filtroSerie.set('');
    this.filtroDeposito.set('');
    this.filtroRepresentante.set(repTexto);
    this.filtroDisponibilidad.set('');
    this.filtroPaciente.set('');
    this.mostrarCodigoProductoDetalle.set(true);
    this.errorDetalle.set(null);
    this.loadingDetalle.set(true);
    this.vistaDetalle.set(true);

    try {
      // 1. Obtener toda la información consolidada de Equipos VAC
      const respuesta = await firstValueFrom(this.apiService.getEquiposVAC(1000));
      const todosLosEquipos = respuesta?.results || (Array.isArray(respuesta) ? respuesta : []);

      // Actualizar la señal en memoria
      this.equiposVACData.set(todosLosEquipos);

      // 2. Filtrar solo los registros que están como internados (deposito termina en -VS o -C) y cantidad > 0
      const equiposFiltrados = todosLosEquipos.filter((reg: any) => {
        const dep = (reg.deposito || '').trim();
        const cant = Math.round(reg.cantidad || 0);
        return cant > 0 && (dep.endsWith('-VS') || dep.endsWith('-C'));
      });

      // 3. Mapear cada equipo al formato consumido por la tabla de detalle
      const todosLosResultados = equiposFiltrados.map((reg: any) => this.mapearEquipoVAC(reg));

      // Ordenar por representante en el frontend
      todosLosResultados.sort((a: any, b: any) => a.representante.localeCompare(b.representante));

      console.log(`Equipos VAC Detalle Total General: ${todosLosResultados.length} registros cargados.`);
      this.cargarSeguimientosVAC();

      this.itemsConsignacionRaw.set(todosLosResultados);
      this.itemsConsignacion.set(todosLosResultados);
      this.itemsConsignacionCeros.set([]);

      this.loadingDetalle.set(false);
    } catch (err) {
      console.error('Error al cargar detalle total general VAC:', err);
      this.errorDetalle.set('No se pudo cargar el detalle. Intente nuevamente.');
      this.loadingDetalle.set(false);
    }
  }

  /**
   * Convierte un registro de la API EquiposVAC al formato que usa la tabla de detalle.
   */
  private mapearEquipoVAC(reg: any): any {
    const cantidadActual = Math.round(reg.cantidad || 0);

    // Formatear el documento y determinar la empresa
    const codigoDoc = (reg.codigo || '').trim();
    let documentoFormateado = '—';
    let empresaNombre = '';

    if (codigoDoc) {
      let codigoModificado = codigoDoc;
      if (codigoDoc.startsWith('SGRG')) {
        codigoModificado = codigoDoc.replace('SGRG', 'T00');
        empresaNombre = 'SURGICORP S.R.L.';
      } else if (codigoDoc.startsWith('RRRG')) {
        codigoModificado = codigoDoc.replace('RRRG', 'T00');
        empresaNombre = 'RR MEDICAL S.R.L.';
      } else {
        // Reglas alternativas por código de empresa
        if (reg.empresa === '01') empresaNombre = 'SURGICORP S.R.L.';
        else if (reg.empresa === '04') empresaNombre = 'RR MEDICAL S.R.L.';
      }

      documentoFormateado = `${codigoModificado}-${reg.numero || ''}`;
    }

    // Lógica de cálculo de tipo_almacenaje específica para Equipos VAC
    let tipoAlmacenaje = 'STOCK DISPONIBLE';
    const dep = (reg.deposito || '').trim();
    const sec = (reg.sector || '').trim();

    if (this.esBajaVAC(dep, sec)) {
      tipoAlmacenaje = 'BAJA';
    } else if (dep.endsWith('-DEV')) {
      tipoAlmacenaje = 'DEVOLUCION EN PROCESO';
    } else if (dep.endsWith('-CSA')) {
      tipoAlmacenaje = 'PRODUCTOS POR REGULARIZAR ATENCIONES';
    } else if (dep.endsWith('-VAF')) {
      tipoAlmacenaje = 'PRODUCTOS POR REGULARIZAR FACTURACION';
    } else if (dep.endsWith('-APR')) {
      if (sec.endsWith('-ING') || sec === 'AN-ING') {
        tipoAlmacenaje = 'INGENIERIA';
      } else if (sec.startsWith('PRI-')) {
        tipoAlmacenaje = 'IMPORTACION EN PROCESO DE APROBACION';
      } else {
        tipoAlmacenaje = 'STOCK DISPONIBLE';
      }
    } else if (reg.cliente && reg.cliente.trim() !== '' && reg.cliente.trim() !== '----') {
      tipoAlmacenaje = 'CONSIGNACION';
    } else if (dep.endsWith('-VS') || dep.endsWith('-C')) {
      tipoAlmacenaje = 'CONSIGNACION';
    }

    return {
      url: reg.url || `${window.location.origin}/EquiposVAC/${encodeURIComponent((reg.serie || '').trim())}/`,
      serie: (reg.serie || '').trim(),
      prod: (reg.prod || '').trim(),
      empresa: (reg.empresa || '').trim(),
      descripcion: (reg.descripcion || '').trim(),
      tipo_producto: (reg.tipo_producto || '').trim(),
      numero_serie: (reg.serie || '').trim() || (reg.activo || '').trim() || '—', // Usamos el campo serie de EquiposVAC con fallback a activo
      representante: (reg.representante || '').trim() || '—',
      cliente: (reg.cliente || '').trim() || '—',
      paciente: (reg.paciente || '').trim() || '—',
      documento: documentoFormateado,
      empresa_nombre: empresaNombre, // Nombre para el tooltip
      fecha_movimiento: reg.fecha_mov || null,
      nombre_deposito: dep || '—',
      sector: sec || '—',
      cantidad: cantidadActual,
      tipo_almacenaje: tipoAlmacenaje,
      codigo_producto: (reg.prod || '').trim(),
      disponibilidad: this.obtenerDisponibilidad(dep, sec),
      seguimiento: reg.seguimiento || null,
      guia_info: reg.guia_info || null
    };
  }

  /**
   * Llena la vista detalle con movimientos de Stock_ERP: kardex original y resumen agrupado.
   */
  private aplicarMovimientosERP(todosLosResultados: any[]): void {
    // Guardar el kardex original con cantidades como enteros
    this.itemsConsignacionRaw.set(
      todosLosResultados.map((reg: any) => ({ ...reg, cantidad: Math.round(reg.cantidad || 0) }))
    );

    // Agregar registros por codigo_producto + numero_serie + deposito + tipo_almacenaje
    const agregado = new Map<string, any>();

    todosLosResultados.forEach((reg: any) => {
      const serie = (reg.numero_serie || '').trim();
      const codigo = (reg.codigo_producto || '').trim();
      const deposito = (reg.nombre_deposito || '').trim();
      const almacenaje = (reg.tipo_almacenaje || '').trim();
      // La clave combina producto, serie, depósito y tipo de almacenaje para agrupar correctamente
      const clave = serie
        ? `${codigo}|${serie}|${deposito}|${almacenaje}`
        : `__sin_serie_${codigo}_${deposito}_${almacenaje}_${Math.random()}`;
      const cantidadActual = Math.round(reg.cantidad || 0);

      if (agregado.has(clave)) {
        const existente = agregado.get(clave);
        // Sumar cantidad
        existente.cantidad += cantidadActual;
        // Conservar los datos del registro con fecha más reciente
        const fechaExistente = new Date(existente.fecha_movimiento || 0);
        const fechaNueva = new Date(reg.fecha_movimiento || 0);
        if (fechaNueva > fechaExistente) {
          agregado.set(clave, { ...reg, cantidad: existente.cantidad });
        }
      } else {
        agregado.set(clave, { ...reg, cantidad: cantidadActual });
      }
    });

    // Separar registros con cantidad positiva de los que quedaron en cero o negativo
    const todosAgregados = Array.from(agregado.values());
    this.itemsConsignacion.set(todosAgregados.filter(reg => reg.cantidad > 0));
    this.itemsConsignacionCeros.set(todosAgregados.filter(reg => reg.cantidad <= 0));
  }

  /**
   * Botón "Regresar a la tabla": si el detalle venía de buscar una serie, también limpia la búsqueda.
   */
  volverDelDetalle(): void {
    const veniaDeSerie = !!this.busquedaSerie();
    if (veniaDeSerie) this.searchTerm.set('');
    this.regresarATabla();
    if (veniaDeSerie && !this.modoCodigosFijos()) this.cargarStock();
  }

  regresarATabla(): void {
    this.busquedaSerie.set('');
    this.tiempoRestanteActualizacion.set(60);
    this.vistaDetalle.set(false);
    this.tipoDetalle.set('CSG');
    this.productoSeleccionado.set(null);
    this.itemsConsignacion.set([]);
    this.itemsConsignacionCeros.set([]);
    this.itemsConsignacionRaw.set([]);
    this.mostrarKardexOriginal.set(false);
    this.mostrarCeros.set(false);
    this.ordenFechaAscendente.set(false);
    this.filtroAlmacenaje.set('');
    this.filtroSerie.set('');
    this.filtroDeposito.set('');
    this.filtroRepresentante.set('');
    this.filtroDisponibilidad.set('');
    this.filtroPaciente.set('');
    this.ordenRepresentante.set(null);
    this.errorDetalle.set(null);

    // Si estamos en modo de códigos fijos (Equipos VAC), refrescar la tabla principal al regresar
    if (this.modoCodigosFijos()) {
      const codigosFijos = this.configService.getCodigosFijos('VAC');
      if (codigosFijos) {
        this.cargarStockCodigosFijos(codigosFijos);
      }
    }
  }

  // Alterna la visibilidad de la tabla actual de Equipos VAC si el usuario está autorizado
  toggleTablaActualVAC(): void {
    if (this.modoCodigosFijos() && this.puedeVerTablaActualVAC()) {
      this.mostrarTablaActualVAC.set(!this.mostrarTablaActualVAC());
    }
  }

  // =========================================================================
  // --- MÉTODOS DE SEGUIMIENTO Y RETORNO DE EQUIPOS VAC (DISTRIBUCIÓN) ---
  // =========================================================================

  /**
   * Carga la lista de seguimientos de Equipos VAC desde la API y actualiza el mapa en memoria.
   */
  async cargarSeguimientosVAC(): Promise<void> {
    try {
      const nuevoMapa = new Map<string, any>(this.seguimientosMap());
      // 1. Poblar con los seguimientos integrados en equiposVACData
      const equipos = this.equiposVACData();
      if (equipos && equipos.length > 0) {
        equipos.forEach((reg: any) => {
          if (reg.serie && reg.seguimiento) {
            nuevoMapa.set(reg.serie.trim().toUpperCase(), reg.seguimiento);
          }
        });
      }

      // 2. Consultar endpoint EV_Seguimiento para sincronización
      const respuesta = await firstValueFrom(this.apiService.getSeguimientosVAC());
      const lista = respuesta?.results || (Array.isArray(respuesta) ? respuesta : []);
      lista.forEach((s: any) => {
        if (s.serie) {
          nuevoMapa.set(s.serie.trim().toUpperCase(), s);
        }
      });
      this.seguimientosMap.set(nuevoMapa);
    } catch (err) {
      console.warn('No se pudieron cargar los seguimientos VAC:', err);
    }
  }

  /**
   * Retorna el objeto de seguimiento asociado a una serie de equipo VAC.
   * @param serie Número de serie del equipo.
   */
  obtenerSeguimiento(serie: string | null | undefined): any {
    if (!serie) return null;
    const s = serie.trim().toUpperCase();
    return this.seguimientosMap().get(s) || null;
  }

  estadosRecojoList = ESTADOS_RECOJO_LIST;

  /**
   * Extrae la clave del estado de recojo ('PR', 'EP', 'RC', 'DV') de un objeto, diccionario o string.
   */
  obtenerClaveEstadoRecojo(segOrVolvio: any): string {
    if (!segOrVolvio) return EstadoRecojoEnum.POR_RECOGER;
    const val = segOrVolvio.volvio_almacen !== undefined ? segOrVolvio.volvio_almacen : segOrVolvio;
    if (typeof val === 'string') {
      const v = val.trim().toUpperCase();
      if (v === 'PR' || v === 'EP' || v === 'RC' || v === 'DV') return v;
      if (v.includes('PROCESO')) return EstadoRecojoEnum.EN_PROCESO;
      if (v.includes('DEVUELTO') || v.includes('ALMACEN') || v.includes('ALMACÉN')) return EstadoRecojoEnum.DEVUELTO;
      if (v.includes('RECOGIDO')) return EstadoRecojoEnum.RECOGIDO;
      if (v.includes('RECOGER') || v.includes('PENDIENTE')) return EstadoRecojoEnum.POR_RECOGER;
      return EstadoRecojoEnum.POR_RECOGER;
    }
    if (typeof val === 'object' && val !== null) {
      const keys = Object.keys(val);
      if (keys.length > 0) {
        const k = keys[0].trim().toUpperCase();
        if (k === 'PR' || k === 'EP' || k === 'RC' || k === 'DV') return k;
      }
    }
    if (typeof val === 'boolean') {
      return val ? EstadoRecojoEnum.DEVUELTO : EstadoRecojoEnum.POR_RECOGER;
    }
    return EstadoRecojoEnum.POR_RECOGER;
  }

  /**
   * Retorna el label descriptivo del estado de recojo actual.
   */
  obtenerTextoEstadoRecojo(segOrVolvio: any): string {
    const clave = this.obtenerClaveEstadoRecojo(segOrVolvio);
    const item = this.estadosRecojoList.find(e => e.clave === clave);
    return item ? item.label : 'Por recoger';
  }

  /**
   * Retorna la clase CSS de color para el estado de recojo.
   */
  obtenerClaseEstadoRecojo(segOrVolvio: any): string {
    const clave = this.obtenerClaveEstadoRecojo(segOrVolvio);
    const item = this.estadosRecojoList.find(e => e.clave === clave);
    return item ? item.colorClass : 'estado-pr';
  }

  /**
   * Retorna el icono FontAwesome para el estado de recojo.
   */
  obtenerIconoEstadoRecojo(segOrVolvio: any): string {
    const clave = this.obtenerClaveEstadoRecojo(segOrVolvio);
    const item = this.estadosRecojoList.find(e => e.clave === clave);
    return item ? item.icon : 'fa-clock';
  }

  /**
   * Manejador del evento change en el select de estado de recojo de la tabla detalle.
   */
  onCambiarEstadoSelect(item: any, event: Event): void {
    event.stopPropagation();
    const selectEl = event.target as HTMLSelectElement;
    if (selectEl) {
      this.cambiarEstadoRecojo(item, selectEl.value, event);
    }
  }

  /**
   * Cambia el estado de recojo de un equipo VAC ('PR', 'EP', 'RC', 'DV').
   * Solo disponible para el área de Distribución.
   * @param item Objeto de equipo en la tabla detalle.
   * @param nuevoEstado Clave del nuevo estado.
   * @param event Evento de clic/cambio del navegador.
   */
  async cambiarEstadoRecojo(item: any, nuevoEstado: string, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    if (!this.authService.esUsuarioDistribucion()) return;

    const serie = (item?.numero_serie || item?.serie || '').trim();
    if (!serie || serie === '—') return;

    const serieUpper = serie.toUpperCase();
    const actual = this.seguimientosMap().get(serieUpper);
    const estadoActual = this.obtenerClaveEstadoRecojo(actual);

    if (estadoActual === nuevoEstado) return;

    const fechaRetorno = (nuevoEstado === EstadoRecojoEnum.DEVUELTO || nuevoEstado === EstadoRecojoEnum.RECOGIDO)
      ? new Date().toISOString()
      : (actual?.fecha_retorno || null);

    // Actualización optimista inmediata en memoria
    const nuevoSeg = {
      ...(actual || {}),
      serie: serie,
      volvio_almacen: nuevoEstado,
      fecha_retorno: fechaRetorno,
      total_comentarios: actual?.total_comentarios || actual?.comentarios?.length || 0
    };
    const mapaActualizado = new Map(this.seguimientosMap());
    mapaActualizado.set(serieUpper, nuevoSeg);
    this.seguimientosMap.set(mapaActualizado);

    if (this.equipoSeleccionadoSeguimiento() && (this.equipoSeleccionadoSeguimiento().numero_serie || this.equipoSeleccionadoSeguimiento().serie || '').trim().toUpperCase() === serieUpper) {
      this.seguimientoActivo.set(nuevoSeg);
    }

    try {
      const res = await firstValueFrom(this.apiService.actualizarEstadoRetornoVAC(serie, nuevoEstado));
      if (res) {
        const segActualizado = { ...nuevoSeg, ...res };
        mapaActualizado.set(serieUpper, segActualizado);
        this.seguimientosMap.set(new Map(mapaActualizado));
        if (this.seguimientoActivo() && (this.seguimientoActivo().serie || '').trim().toUpperCase() === serieUpper) {
          this.seguimientoActivo.set(segActualizado);
        }
      }
    } catch (err) {
      console.error('Error al actualizar estado de recojo VAC:', err);
      // Revertir estado si falla la petición
      if (actual) {
        mapaActualizado.set(serieUpper, actual);
      } else {
        mapaActualizado.delete(serieUpper);
      }
      this.seguimientosMap.set(new Map(mapaActualizado));
      if (this.seguimientoActivo() && (this.seguimientoActivo().serie || '').trim().toUpperCase() === serieUpper) {
        this.seguimientoActivo.set(actual || null);
      }
      alert('No se pudo actualizar el estado de recojo. Intente nuevamente.');
    }
  }

  /**
   * Abre el modal de bitácora y seguimiento para un equipo VAC.
   * @param item Objeto del equipo seleccionado.
   * @param event Evento de clic.
   */
  async abrirModalSeguimiento(item: any, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    this.equipoSeleccionadoSeguimiento.set(item);
    this.nuevoComentarioTexto.set('');
    this.cargandoComentarios.set(false);
    this.modalSeguimientoAbierto.set(true);

    const serie = (item.numero_serie || item.serie || '').trim();
    const serieUpper = serie.toUpperCase();

    // 1. Mostrar datos de inmediato si ya existen localmente
    const segLocal = this.seguimientosMap().get(serieUpper) || item.seguimiento;
    if (segLocal) {
      this.seguimientoActivo.set(segLocal);
      this.comentariosSeguimiento.set(segLocal.comentarios || []);
    } else {
      this.seguimientoActivo.set(null);
      this.comentariosSeguimiento.set([]);
    }

    // 2. Refrescar detalle completo en segundo plano
    try {
      const res = await firstValueFrom(this.apiService.getEquipoVACDetalleCompleto(serie));
      if (res && res.seguimiento) {
        this.seguimientoActivo.set(res.seguimiento);
        this.comentariosSeguimiento.set(res.seguimiento.comentarios || []);
        const mapaActualizado = new Map(this.seguimientosMap());
        mapaActualizado.set(serieUpper, res.seguimiento);
        this.seguimientosMap.set(mapaActualizado);
      }
    } catch (err) {
      console.warn('Detalle completo fallback:', err);
    }
  }

  /**
   * Cierra el modal de seguimiento y limpia el formulario de comentarios.
   */
  cerrarModalSeguimiento(): void {
    this.modalSeguimientoAbierto.set(false);
    this.equipoSeleccionadoSeguimiento.set(null);
    this.seguimientoActivo.set(null);
    this.comentariosSeguimiento.set([]);
    this.nuevoComentarioTexto.set('');
  }

  /**
   * Guarda un nuevo comentario en la bitácora de recuperación del equipo.
   */
  async guardarComentarioSeguimiento(): Promise<void> {
    const texto = this.nuevoComentarioTexto().trim();
    if (!texto) return;

    const item = this.equipoSeleccionadoSeguimiento();
    if (!item) return;

    const serie = (item.numero_serie || item.serie || '').trim();
    if (!serie || serie === '—') return;
    const serieUpper = serie.toUpperCase();

    this.guardandoComentario.set(true);

    try {
      const nuevoCom = await firstValueFrom(this.apiService.crearComentarioVAC(serie, texto));

      // Agregar al historial local
      const commentFormatted = {
        id: nuevoCom?.id || Math.random(),
        usuario_id: nuevoCom?.usuario,
        usuario_nombre: nuevoCom?.usuario_nombre || this.authService.currentUser()?.full_name || 'Distribución',
        comentario: texto,
        fecha_registro: nuevoCom?.fecha_registro || new Date().toISOString()
      };
      this.comentariosSeguimiento.set([commentFormatted, ...this.comentariosSeguimiento()]);
      this.nuevoComentarioTexto.set('');

      // Actualizar contador en seguimiento
      const segActual = this.seguimientoActivo() || {
        serie: serie,
        volvio_almacen: EstadoRecojoEnum.POR_RECOGER,
        total_comentarios: 0,
        comentarios: []
      };
      const segActualizado = {
        ...segActual,
        id: nuevoCom?.seguimiento || segActual.id,
        total_comentarios: (segActual.total_comentarios || 0) + 1,
        comentarios: this.comentariosSeguimiento()
      };
      this.seguimientoActivo.set(segActualizado);
      const mapaActualizado = new Map(this.seguimientosMap());
      mapaActualizado.set(serieUpper, segActualizado);
      this.seguimientosMap.set(mapaActualizado);

    } catch (err) {
      console.error('Error al guardar comentario:', err);
      alert('No se pudo guardar el comentario. Intente nuevamente.');
    } finally {
      this.guardandoComentario.set(false);
    }
  }

  // =========================================================================
  // --- MÉTODOS DE MODAL DE INFORMACIÓN DE GUÍA DE REMISIÓN ---
  // =========================================================================

  /**
   * Determina si el documento es una guía de remisión (T001-…, T003-…). Las facturas (F…) y otros no lo son.
   * @param documento Código o número de documento.
   */
  esFormatoGuia(documento: string | null | undefined): boolean {
    if (!documento) return false;
    return /^T\d{3,4}-\d+$/i.test(documento.trim());
  }

  /**
   * Abre el modal de información detallada de la Guía de Remisión.
   * @param item Objeto de la fila en la tabla de detalle.
   * @param event Evento de clic.
   */
  async abrirModalGuia(item: any, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    const doc = (item.documento || '').trim();
    const serie = (item.numero_serie || item.serie || '').trim();

    this.guiaSeleccionada.set(null);
    this.errorGuia.set(null);
    this.modalGuiaAbierto.set(true);

    // 1. Si el item ya tiene guia_info precargada desde EquiposVAC masivo, mostrar de inmediato
    if (item.guia_info && item.guia_info.nro_guia) {
      this.guiaSeleccionada.set({
        ...item.guia_info,
        item_serie: serie !== '—' ? serie : null,
        item_prod: item.codigo_producto || item.prod,
        item_descripcion: item.descripcion,
        item_paciente: item.paciente,
        item_cliente: item.cliente,
        item_representante: item.representante
      });
      this.cargandoGuia.set(false);
      return;
    }

    this.cargandoGuia.set(true);
    try {
      // 2. En Equipos VAC, consultar el detalle completo del equipo
      if (this.modoCodigosFijos() && serie && serie !== '—') {
        const resVAC = await firstValueFrom(this.apiService.getEquipoVACDetalleCompleto(serie)).catch(err => {
          console.warn('Sin detalle VAC de la serie, se consulta GuiasRemision:', err);
          return null;
        });
        if (resVAC?.guia_info) {
          this.guiaSeleccionada.set({
            ...resVAC.guia_info,
            item_serie: serie,
            item_prod: item.codigo_producto || item.prod || resVAC.prod,
            item_descripcion: item.descripcion || resVAC.descripcion,
            item_paciente: item.paciente || resVAC.paciente,
            item_cliente: item.cliente || resVAC.cliente,
            item_representante: item.representante || resVAC.representante
          });
          return;
        }
      }

      // 3. En las demás pantallas (o si el equipo no trae su guía), consultar GuiasRemision
      const resGuia = await firstValueFrom(this.apiService.getGuiaRemisionPorNumero(doc, this.obtenerEmpresaDocumento(item)));
      const g = (resGuia?.results || (Array.isArray(resGuia) ? resGuia : []))[0];
      if (!g) {
        this.errorGuia.set(`No se encontró la guía ${doc} en Guías de Remisión.`);
        return;
      }
      this.guiaSeleccionada.set({
        nro_guia: g.nro_guia || doc,
        empresa: g.empresa || item.empresa_nombre || '—',
        motivo: g.motivo || '—',
        jurisdiccion: g.jurisdiccion || '—',
        obs: g.obs || '',
        doctor: g.doctor || '—',
        fecha_cirugia: g.fecha_cirugia || null,
        entrega: g.entrega || '—',
        sede: g.sede || '—',
        tipo_pedido: g.tipo_pedido || '—',
        estado: g.estado || '—',
        salida: g.salida ?? null,
        fecha_guia: g.fecha_guia || null,
        item_serie: serie !== '—' ? serie : null,
        item_prod: item.codigo_producto || item.prod,
        item_descripcion: item.descripcion,
        item_paciente: item.paciente || g.paciente,
        item_cliente: item.cliente || g.cliente,
        item_representante: item.representante || g.representante
      });
    } catch (err: any) {
      console.error('Error al cargar datos de la guía:', err);
      this.errorGuia.set(err?.status === 403
        ? 'Tu usuario no tiene permiso para ver las Guías de Remisión.'
        : `No se pudo obtener la guía. ${this.describirError(err)}`);
    } finally {
      this.cargandoGuia.set(false);
    }
  }

  /**
   * Determina si el documento es una factura (F001-…) o boleta (B001-…).
   */
  esFormatoFactura(documento: string | null | undefined): boolean {
    return /^[FB]\d{3}-\d+$/i.test((documento || '').trim());
  }

  /**
   * Abre el modal con los datos de la factura o boleta, consultados en Fact_Detalle.
   */
  async abrirModalFactura(item: any, event?: Event): Promise<void> {
    if (event) event.stopPropagation();
    const doc = (item.documento || '').trim().toUpperCase();
    const vigente = () => this.modalFacturaAbierto() && this.documentoFactura() === doc;

    this.documentoFactura.set(doc);
    this.facturaSeleccionada.set(null);
    this.errorFactura.set(null);
    this.cargandoFactura.set(true);
    this.modalFacturaAbierto.set(true);

    try {
      const respuesta = await firstValueFrom(this.apiService.getFacturaPorNumero(doc));
      if (!vigente()) return;
      const facturas: any[] = respuesta?.results || [];
      const candidatas = this.filtrarFacturasPorEmpresa(facturas, item);
      if (candidatas.length > 1 && candidatas.some(f => !f.empresa)) {
        this.errorFactura.set(`Hay ${candidatas.length} documentos con el número ${doc} y el servidor no indica de qué empresa es cada uno.`);
        return;
      }
      const factura = candidatas[0];
      if (!factura) {
        this.errorFactura.set(`No se encontró el documento ${doc} en Facturas.`);
        return;
      }
      const serie = (item.numero_serie || item.serie || '').trim();
      this.facturaSeleccionada.set({
        ...factura,
        item_serie: serie !== '—' ? serie : null,
        item_prod: item.codigo_producto || item.prod,
        item_descripcion: item.descripcion
      });
    } catch (err: any) {
      console.error('Error al cargar datos de la factura:', err);
      if (!vigente()) return;
      this.errorFactura.set(err?.status === 403
        ? 'Tu usuario no tiene permiso para ver las Facturas.'
        : `No se pudo obtener el documento. ${this.describirError(err)}`);
    } finally {
      if (vigente()) this.cargandoFactura.set(false);
    }
  }

  /**
   * Las dos empresas pueden tener el mismo número: descarta las facturas que se sabe que son de la otra.
   * Las que llegan sin empresa se conservan, porque no hay cómo descartarlas.
   */
  private filtrarFacturasPorEmpresa(facturas: any[], item: any): any[] {
    const prefijo = ({ 1: 'SURGICORP', 4: 'RR' } as Record<number, string>)[this.obtenerEmpresaDocumento(item) || 0];
    return facturas.filter(f => !prefijo || !f.empresa || f.empresa.trim().toUpperCase().startsWith(prefijo));
  }

  cerrarModalFactura(): void {
    this.modalFacturaAbierto.set(false);
    this.facturaSeleccionada.set(null);
    this.errorFactura.set(null);
  }

  /**
   * ID de la empresa que emitió el documento (1 = SURGICORP, 4 = RR MEDICAL): ambas pueden tener el mismo número.
   */
  private obtenerEmpresaDocumento(item: any): number | null {
    if ((item.empresa_nombre || '').startsWith('RR')) return 4;
    if ((item.empresa_nombre || '').startsWith('SURGICORP')) return 1;
    return parseInt(item.cod_empresa || item.empresa, 10) || null;
  }

  /**
   * Indica si un color hexadecimal es morado o violeta.
   */
  private esMorado(hex: string): boolean {
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
    if (!m) return false;
    const [r, g, b] = m.slice(1).map(c => parseInt(c, 16));
    const max = Math.max(r, g, b);
    const delta = max - Math.min(r, g, b);
    if (max === 0 || delta / max < 0.2) return false;
    const tono = max === r ? 60 * (((g - b) / delta + 6) % 6)
      : max === g ? 60 * ((b - r) / delta + 2)
        : 60 * ((r - g) / delta + 4);
    return tono >= 245 && tono <= 315;
  }

  /**
   * Cierra el modal de información de Guía de Remisión.
   */
  cerrarModalGuia(): void {
    this.modalGuiaAbierto.set(false);
    this.guiaSeleccionada.set(null);
    this.errorGuia.set(null);
  }

  /**
   * Alterna el orden de fecha entre ascendente y descendente en memoria.
   */
  /**
   * Extrae el parámetro top de la URL actual de paginación.
   * Si no se encuentra, retorna 60 como valor predeterminado de la API.
   */
  private obtenerTopDeUrl(): number {
    const next = this.nextUrl();
    const prev = this.prevUrl();
    const urlRef = next || prev || '';
    const match = urlRef.match(/[?&]top=(\d+)/);
    return match ? parseInt(match[1], 10) : 60;
  }

  /**
   * Retorna la clase CSS correspondiente al tipo de almacenaje para colorear el badge.
   * @param tipoAlmacenaje Valor del campo tipo_almacenaje del registro.
   */
  obtenerClaseAlmacenaje(tipoAlmacenaje: string): string {
    const tipo = (tipoAlmacenaje || '').toUpperCase().trim();
    const mapaClases: Record<string, string> = {
      'STOCK DISPONIBLE': 'almacenaje-disponible',
      'MUESTRA': 'almacenaje-muestra',
      'PRODUCTOS EN ACONDICIONADO': 'almacenaje-acondicionado',
      'BAJA': 'almacenaje-baja',
      'DEVOLUCION EN PROCESO': 'almacenaje-devolucion',
      'INKJET': 'almacenaje-inkjet',
      'IMPORTACION EN PROCESO DE APROBACION': 'almacenaje-importacion',
      'PRESTAMO': 'almacenaje-prestamo',
      'COMPRA LOCAL EN PROCESO DE REVISION': 'almacenaje-compra-local',
      'PROVISIONAL': 'almacenaje-provisional',
      'PRODUCTO REESTERILIZADO': 'almacenaje-reesterilizado',
      'CONSUMO INTERNO': 'almacenaje-consumo',
      'FUERA DEL STOCK': 'almacenaje-fuera-stock',
      'PRODUCTOS OBSERVADOS POR CALIDAD': 'almacenaje-observados',
      'PRODUCTOS POR REGULARIZAR ATENCIONES': 'almacenaje-reg-atenciones',
      'VTA. SUJET. A CONF(MER)/BIENES DE USO': 'almacenaje-vta-sujeta',
      'RESERVADO PARA OC': 'almacenaje-reservado',
      'CONSIGNACION': 'almacenaje-consignacion',
      'PRODUCTOS POR REGULARIZAR FACTURACION': 'almacenaje-reg-facturacion',
      'INGENIERIA': 'almacenaje-ingenieria',
    };
    return mapaClases[tipo] || 'almacenaje-default';
  }


  /**
   * Indica si el registro no cuenta en el stock de Equipos VAC: baja o pendiente de regularizar.
   */
  private estaFueraDeStockVAC(reg: any): boolean {
    const dep = reg.nombre_deposito || '';
    return this.esBajaVAC(dep, reg.sector) || dep.endsWith('-VAF') || dep.endsWith('-CSA');
  }

  /**
   * Indica si un equipo VAC está de baja: depósito -BAJ, o sector AN-BAJ dentro de un depósito de aprobados.
   * @param deposito Nombre del depósito del registro.
   * @param sector Nombre del sector del registro.
   */
  private esBajaVAC(deposito: string, sector: string): boolean {
    const dep = (deposito || '').trim();
    const sec = (sector || '').trim();
    return dep.endsWith('-BAJ') || (dep.endsWith('-APR') && sec === 'AN-BAJ');
  }

  /**
   * Retorna la disponibilidad calculada del equipo VAC según el depósito y sector.
   * @param deposito Nombre del depósito del registro.
   * @param sector Nombre del sector del registro.
   */
  obtenerDisponibilidad(deposito: string, sector: string): string {
    const dep = (deposito || '').trim();
    const sec = (sector || '').trim();

    if ((dep === 'SG-APR' || dep === 'RRM-APR') && sec !== 'AN-ING' && !sec.startsWith('PRI-') && !this.esBajaVAC(dep, sec)) {
      return 'STOCK DISPONIBLE';
    }
    if (dep === 'SG-DEV' || dep === 'RRM-DEV') {
      return 'PEND. REVISIÓN';
    }
    if ((dep === 'SG-APR' || dep === 'RRM-APR') && sec === 'AN-ING') {
      return 'INGENIERÍA - 6TO PISO';
    }
    if (dep === 'RRM-APR' && sec.startsWith('PRI-')) {
      return 'NUEVA IMPORTACIÓN';
    }
    if (dep.endsWith('-VS') || dep.endsWith('-C')) {
      return 'INTERNADO';
    }
    return '—';
  }

  /**
   * Retorna la clase CSS correspondiente al estado de disponibilidad para colorear el badge.
   * @param disponibilidad Valor del campo disponibilidad del registro.
   */
  obtenerClaseDisponibilidad(disponibilidad: string): string {
    const disp = (disponibilidad || '').toUpperCase().trim();
    const mapaClases: Record<string, string> = {
      'STOCK DISPONIBLE': 'disponibilidad-stock',
      'STOCK PARA CX': 'disponibilidad-stock',
      'PEND. REVISIÓN': 'disponibilidad-pendiente',
      'INGENIERÍA - 6TO PISO': 'disponibilidad-ingenieria',
      'NUEVA IMPORTACIÓN': 'disponibilidad-nueva',
      'INTERNADO': 'disponibilidad-internados'
    };
    return mapaClases[disp] || 'disponibilidad-default';
  }

  /**
   * Alterna el orden de fecha entre ascendente y descendente en memoria.
   */
  toggleOrdenFecha(): void {
    this.ordenFechaAscendente.set(!this.ordenFechaAscendente());
  }

  /**
   * Alterna entre el kardex original y la vista agrupada, limpiando el filtro de depósito, disponibilidad y paciente si se oculta en el Total General.
   */
  toggleKardexOriginal(): void {
    const nuevoValor = !this.mostrarKardexOriginal();
    this.mostrarKardexOriginal.set(nuevoValor);
    if (!nuevoValor) {
      this.filtroDeposito.set('');
      if (this.productoSeleccionado()?.prod_id?.codigo === 'TOTAL GENERAL') {
        this.filtroDisponibilidad.set('');
        this.filtroPaciente.set('');
      }
    }
  }

  /**
   * Alterna el orden por representante en memoria: deshabilitado (null) -> asc -> desc -> deshabilitado (null).
   */
  toggleOrdenRepresentante(): void {
    const actual = this.ordenRepresentante();
    if (actual === null) {
      this.ordenRepresentante.set('asc');
    } else if (actual === 'asc') {
      this.ordenRepresentante.set('desc');
    } else {
      this.ordenRepresentante.set(null);
    }
  }

  /**
   * Inicia el intervalo de actualización automática de Equipos VAC cada segundo para descontar el contador.
   */
  iniciarIntervaloVAC(): void {
    if (this.intervaloActualizacion) {
      clearInterval(this.intervaloActualizacion);
    }

    this.intervaloActualizacion = setInterval(() => {
      if (this.modoCodigosFijos()) {
        const seg = this.tiempoRestanteActualizacion();
        if (seg <= 1) {
          this.tiempoRestanteActualizacion.set(60);
          this.actualizarDatosVAC();
        } else {
          this.tiempoRestanteActualizacion.set(seg - 1);
        }
      } else {
        if (this.tiempoRestanteActualizacion() !== 60) {
          this.tiempoRestanteActualizacion.set(60);
        }
      }
    }, 1000);
  }

  /**
   * Actualiza silenciosamente los datos de stock y detalles de Equipos VAC.
   */
  async actualizarDatosVAC(): Promise<void> {
    console.log('Iniciando recarga automática silenciosa de Equipos VAC...');
    const codigosFijos = this.configService.getCodigosFijos('VAC');
    if (!codigosFijos || codigosFijos.length === 0) return;

    try {
      console.log('Consultando API getEquiposVAC(1000)...');
      const respuesta = await firstValueFrom(this.apiService.getEquiposVAC(1000));
      const todosLosEquipos = respuesta?.results || (Array.isArray(respuesta) ? respuesta : []);
      console.log(`API getEquiposVAC retornó ${todosLosEquipos.length} registros.`);

      this.equiposVACData.set(todosLosEquipos);

      if (this.vistaDetalle() && this.busquedaSerie()) {
        const registros = this.filtrarEquiposPorSerie(todosLosEquipos, this.busquedaSerie());
        this.itemsConsignacionRaw.set(registros);
        this.itemsConsignacion.set(registros);
      } else if (this.vistaDetalle()) {
        const prodSel = this.productoSeleccionado();
        if (prodSel) {
          const codigo = prodSel.prod_id?.codigo;
          if (codigo === 'TOTAL GENERAL') {
            const equiposFiltrados = todosLosEquipos.filter((reg: any) => {
              const dep = (reg.deposito || '').trim();
              const cant = Math.round(reg.cantidad || 0);
              return cant > 0 && (dep.endsWith('-VS') || dep.endsWith('-C'));
            });

            const todosLosResultados = equiposFiltrados.map((reg: any) => this.mapearEquipoVAC(reg));

            todosLosResultados.sort((a: any, b: any) => a.representante.localeCompare(b.representante));
            this.itemsConsignacionRaw.set(todosLosResultados);
            this.itemsConsignacion.set(todosLosResultados);
            this.itemsConsignacionCeros.set([]);
          } else if (codigo) {
            const equiposFiltrados = todosLosEquipos.filter((reg: any) => (reg.prod || '').trim() === codigo);
            const todosLosResultados = equiposFiltrados.map((reg: any) => this.mapearEquipoVAC(reg));

            this.itemsConsignacionRaw.set(todosLosResultados);
            const sinBajas = todosLosResultados.filter((reg: any) => {
              const dep = reg.nombre_deposito || '';
              return !this.esBajaVAC(dep, reg.sector) && !dep.endsWith('-VAF') && !dep.endsWith('-CSA');
            });
            this.itemsConsignacion.set(sinBajas);
            this.itemsConsignacionCeros.set([]);
          }
        }
      }

      const itemsAgrupadosMap = new Map<string, any>();
      codigosFijos.forEach(codigo => {
        itemsAgrupadosMap.set(codigo, {
          id: Math.random(),
          displayCategory: codigo === 'A4-S0002' ? 'VAC' : (codigo === 'A4-S0003' ? 'VAC PLUS' : 'Equipos VAC'),
          prod_id: {
            codigo: codigo,
            descripcion: codigo === 'A4-S0002' ? 'EQUIPO VAC XLR8' : 'EQUIPO VAC XLR8 + PLUS',
            tipo: 'SG-IM'
          },
          disponible: 0,
          importacion: 0,
          inkjet: 0,
          acondicionado: 0,
          reesterilizado: 0,
          observados: 0,
          consignacion: 0,
          venta_sujeta: 0,
          stock_total: 0,
          stock_cx: 0,
          pendiente_revision: 0,
          ingenieria: 0,
          nueva_importacion: 0,
          internados: 0
        });
      });

      todosLosEquipos.forEach((reg: any) => {
        const prodCodigo = (reg.prod || '').trim();
        if (!prodCodigo) return;

        if (!itemsAgrupadosMap.has(prodCodigo)) {
          itemsAgrupadosMap.set(prodCodigo, {
            id: Math.random(),
            displayCategory: prodCodigo === 'A4-S0002' ? 'VAC' : (prodCodigo === 'A4-S0003' ? 'VAC PLUS' : 'Equipos VAC'),
            prod_id: {
              codigo: prodCodigo,
              descripcion: reg.descripcion || 'EQUIPO VAC',
              tipo: reg.tipo_producto || 'SG-IM'
            },
            disponible: 0,
            importacion: 0,
            inkjet: 0,
            acondicionado: 0,
            reesterilizado: 0,
            observados: 0,
            consignacion: 0,
            venta_sujeta: 0,
            stock_total: 0,
            stock_cx: 0,
            pendiente_revision: 0,
            ingenieria: 0,
            nueva_importacion: 0,
            internados: 0
          });
        }

        const itemObjeto = itemsAgrupadosMap.get(prodCodigo);
        const cantidad = Math.round(reg.cantidad || 0);

        if (reg.descripcion && itemObjeto.prod_id.descripcion === prodCodigo) {
          itemObjeto.prod_id.descripcion = reg.descripcion;
        }

        if (cantidad > 0) {
          const deposito = (reg.deposito || '').trim();
          const sector = (reg.sector || '').trim();

          if ((deposito === 'SG-APR' || deposito === 'RRM-APR') && sector !== 'AN-ING' && !sector.startsWith('PRI-') && !this.esBajaVAC(deposito, sector)) {
            itemObjeto.stock_cx += cantidad;
          }
          if (deposito === 'SG-DEV' || deposito === 'RRM-DEV') {
            itemObjeto.pendiente_revision += cantidad;
          }
          if ((deposito === 'SG-APR' || deposito === 'RRM-APR') && sector === 'AN-ING') {
            itemObjeto.ingenieria += cantidad;
          }
          if (deposito === 'RRM-APR' && sector.startsWith('PRI-')) {
            itemObjeto.nueva_importacion += cantidad;
          }
          if (deposito.endsWith('-VS') || deposito.endsWith('-C')) {
            itemObjeto.internados += cantidad;
          }

          if (!this.esBajaVAC(deposito, sector) && !deposito.endsWith('-VAF') && !deposito.endsWith('-CSA')) {
            itemObjeto.stock_total += cantidad;
            const tieneCliente = reg.cliente && reg.cliente.trim() !== '' && reg.cliente.trim() !== '----';
            if (tieneCliente) {
              itemObjeto.consignacion += cantidad;
            } else {
              itemObjeto.disponible += cantidad;
            }
          }
        }
      });

      const todosItems = this.filtrarTablaVAC(Array.from(itemsAgrupadosMap.values()));
      this.stockItems.set(todosItems);
      this.totalCount.set(todosItems.length);
      console.log('Recarga automática silenciosa de Equipos VAC completada.');

    } catch (err) {
      console.error('Error en actualizarDatosVAC:', err);
    }
  }

  /**
   * Calcula los días transcurridos desde la fecha de movimiento hasta el día de hoy.
   * @param fechaMovimiento Fecha de movimiento.
   */
  calcularDiasEmpleados(fechaMovimiento: string | Date | null | undefined): number {
    if (!fechaMovimiento) return 0;

    let fechaMov: Date;
    if (typeof fechaMovimiento === 'string') {
      const fechaStr = fechaMovimiento.includes('T') ? fechaMovimiento.split('T')[0] : fechaMovimiento;
      const partes = fechaStr.includes('-') ? fechaStr.split('-') : fechaStr.split('/');
      if (partes.length === 3) {
        const part0 = parseInt(partes[0], 10);
        const part1 = parseInt(partes[1], 10) - 1;
        const part2 = parseInt(partes[2], 10);
        if (part0 > 1000) {
          fechaMov = new Date(part0, part1, part2);
        } else {
          fechaMov = new Date(part2, part1, part0);
        }
      } else {
        fechaMov = new Date(fechaMovimiento);
      }
    } else {
      fechaMov = new Date(fechaMovimiento);
    }

    const hoy = new Date();
    fechaMov.setHours(0, 0, 0, 0);
    hoy.setHours(0, 0, 0, 0);

    const diffTime = hoy.getTime() - fechaMov.getTime();
    const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
    return diffDays < 0 ? 0 : diffDays;
  }

  /**
   * Calcula la suma de stock a mostrar en el círculo/badge del encabezado del detalle.
   * Si es modo Equipos VAC y mostrarKardexOriginal es verdadero, suma todos (incluyendo bajas).
   * Si mostrarKardexOriginal es falso, suma solo los activos (excluyendo bajas).
   * Para otros modos, retorna la cantidad consignada del producto.
   */
  obtenerSumaIconoDetalle(): number {
    if (!this.productoSeleccionado()) return 0;
    if (this.busquedaSerie()) {
      return this.itemsConsignacion().reduce((acumulador, reg) => acumulador + (reg.cantidad || 0), 0);
    }
    if (!this.modoCodigosFijos()) {
      if (this.tipoDetalle() === 'TOTAL') {
        return (this.productoSeleccionado()?.stock_total || this.productoSeleccionado()?.stock || 0);
      }
      return this.tipoDetalle() === 'VTA'
        ? (this.productoSeleccionado()?.venta_sujeta || 0)
        : (this.productoSeleccionado()?.consignacion || 0);
    }

    if (this.mostrarKardexOriginal()) {
      // Suma total de todos los registros (incluyendo depósitos de baja)
      return this.itemsConsignacionRaw().reduce((acumulador, reg) => acumulador + (reg.cantidad || 0), 0);
    } else {
      // Suma de los registros simplificados (excluyendo depósitos de baja)
      return this.itemsConsignacion().reduce((acumulador, reg) => acumulador + (reg.cantidad || 0), 0);
    }
  }

  /**
   * Obtiene la cantidad en valor absoluto (positivo).
   * @param cantidad Cantidad numérica.
   */
  obtenerCantidadAbsoluta(cantidad: number | null | undefined): number {
    return Math.abs(cantidad || 0);
  }
}

