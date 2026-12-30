const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

// La lista de paginas permitidas (CORS) se puede extender con la variable de entorno
// EXTRA_CORS_ORIGINS (separadas por coma) -- asi cada copia del sistema (real, demo,
// o un cliente nuevo) puede agregar su propia URL sin tocar el codigo. La lista de
// abajo sigue funcionando igual que siempre como base fija.
const origenesBase = ['https://lumiere-beta-nine.vercel.app', 'http://localhost:5173', 'https://lumiere-portal-clientes.vercel.app', 'https://girasolesbeauty.vercel.app',
  // Dominio propio: el software en app., el portal de clientes en clientes. y la web en el dominio principal
  'https://app.sistemalumiere.com', 'https://clientes.sistemalumiere.com', 'https://sistemalumiere.com', 'https://www.sistemalumiere.com'];
const origenesExtra = (process.env.EXTRA_CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
// Ademas se permiten los dominios propios de las tiendas web (ej: https://girasolesbeauty.com.ar)
const tiendaDominios = require('./lib/tienda');
app.use(cors({
  origin: (origen, listo) => {
    if (!origen || origenesBase.includes(origen) || origenesExtra.includes(origen)) return listo(null, true);
    let host = '';
    try { const u = new URL(origen); if (u.protocol !== 'https:') return listo(null, false); host = u.hostname.replace(/^www\./, ''); } catch (e) { return listo(null, false); }
    tiendaDominios.dominios().then(m => listo(null, m.has(host))).catch(() => listo(null, false));
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  credentials: true
}));
app.use('/api/productos/importar', express.json({ limit: '9mb' }));
app.use('/api/finanzas/balance-anual/leer-planilla', express.json({ limit: '12mb' })); // la planilla de Excel viaja en el pedido // el Excel de productos viaja en el pedido
app.use('/api/canchas/config', express.json({ limit: '3mb' })); // logo y foto de portada de la pagina de reservas
app.use('/api/promociones/adviento-tienda', express.json({ limit: '20mb' })); // el calendario de Adviento viaja con la foto de regalo de cada día
app.use('/api/tienda/config', express.json({ limit: '5mb' })); // la configuración de la tienda viaja con el logo y el ícono
app.use(express.json({ limit: '1mb' })); // 1mb: el logo del negocio viaja como imagen chica en el pedido

// Que version del codigo esta corriendo (Railway pone el commit): Lumiere la compara con la de las pantallas
// para avisar si el servidor quedo sin actualizar. Sin sesion: no dice nada mas que eso.
const INICIADO = new Date().toISOString();
app.get('/api/version', (req, res) => res.json({ commit: process.env.RAILWAY_GIT_COMMIT_SHA || null, iniciado: INICIADO }));

// Todo /api pide haber iniciado sesion (salvo el login y el portal de clientes)
app.use('/api', require('./middleware/auth'));
app.use('/api', require('./lib/stockRegistro').asegurar); // registro automatico de cada movimiento de stock
app.use('/api/movimientos-stock', require('./routes/movimientos-stock'));

// Rutas
app.use('/api/auth', require('./routes/auth'));
app.use('/api/pagos', require('./routes/pagos'));
app.use('/api/productos', require('./routes/productos-importar'));
app.use('/api/productos', require('./routes/productos'));
app.use('/api/clientes', require('./routes/clientes'));
app.use('/api/pedidos', require('./routes/pedidos'));
app.use('/api/ventas', require('./routes/ventas'));
app.use('/api/comprobantes', require('./routes/comprobantes'));
app.use('/api/asistente', require('./routes/asistente'));
app.use('/api/inventario', require('./routes/inventario'));
app.use('/api/insumos', require('./routes/insumos'));
app.use('/api/finanzas', require('./routes/finanzas'));
app.use('/api/wrapped', require('./routes/wrapped'));
app.use('/api/cupones', require('./routes/cupones'));
app.use('/api/fidelizacion', require('./routes/fidelizacion'));
app.use('/api/postventa', require('./routes/postventa'));
app.use('/api/locales', require('./routes/locales'));
app.use('/api/comisiones', require('./routes/comisiones'));
app.use('/api/arca', require('./routes/arca'));
 app.use('/api/config-ticket', require('./routes/config-ticket'));
app.use('/api/configuracion', require('./routes/configuracion'));
app.use('/api/controles-inventario', require('./routes/controles-inventario'));
app.use('/api/reclamos-proveedores', require('./routes/reclamos-proveedores'));
app.use('/api/cambios', require('./routes/cambios'));
app.use('/api/tareas', require('./routes/tareas'));
app.use('/api/promociones', require('./routes/promociones'));
app.use('/api/medios-pago', require('./routes/medios-pago'));
app.use('/api/categorias-costo', require('./routes/categorias-costo'));
app.use('/api/proveedores', require('./routes/proveedores'));
app.use('/api/cuentas-pago', require('./routes/cuentas-pago'));
app.use('/api/ordenes-ingreso', require('./routes/ordenes-ingreso'));
app.use('/api/ordenes-ingreso', require('./routes/ordenes-ingreso-editar'));
app.use('/api/cuentas-pago', require('./routes/cuentas-pago'));
app.use('/api/caja', require('./routes/caja'));
app.use('/api/ordenes-ingreso', require('./routes/ordenes-ingreso'));
app.use('/api/kits', require('./routes/kits'));
app.use('/api/permisos', require('./routes/permisos'));
app.use('/api/gift-cards', require('./routes/gift-cards'));
app.use('/api/portal', require('./routes/portal'));
app.use('/api/calculadoras', require('./routes/calculadoras'));
app.use('/api/anulaciones', require('./routes/anulaciones'));
app.use('/api/caja-respaldo', require('./routes/cajaRespaldo'));
app.use('/api/influencers', require('./routes/influencers'));
app.use('/api/influencer-regalos', require('./routes/influencer-regalos'));
app.use('/api/facturas-proveedor', require('./routes/facturas-proveedor'));
app.use('/api/traspasos', require('./routes/traspasos'));
app.use('/api/productos', require('./routes/producto-variantes'));
app.use('/api/pos', require('./routes/pos'));
app.use('/api/retos', require('./routes/retos'));
app.use('/api/avisos-menu', require('./routes/avisos-menu'));
app.use('/api/gerente', require('./routes/gerente'));
app.use('/api/resumen-semanal', require('./routes/resumenSemanal'));
app.use('/api/club', require('./routes/club'));
app.use('/api/del-mes', require('./routes/delMes'));
app.use('/api/testers', require('./routes/testers'));
app.use('/api/respaldo', require('./routes/respaldo'));
app.use('/api/plataforma', require('./routes/plataforma'));
app.use('/api/legal', require('./routes/legal'));
app.use('/api/precios-masivos', require('./routes/precios-masivos'));
app.use('/api/cuenta-corriente', require('./routes/cuenta-corriente'));
app.use('/api/listas-precios', require('./routes/listas-precios'));
app.use('/api/presupuestos', require('./routes/presupuestos'));
app.use('/api/mejoras', require('./routes/mejoras'));
app.use('/api/vencimientos', require('./routes/vencimientos'));
app.use('/api/agenda-pagos', require('./routes/agendaPagos'));
app.use('/api/mercadopago', require('./routes/mercadopago'));
app.use('/api/gastro', require('./routes/gastro'));
app.use('/api/consultorio', require('./routes/consultorio'));
app.use('/api/constructora', require('./routes/constructora'));
app.use('/api/modulos', require('./routes/modulos'));
app.use('/api/llaves', require('./routes/llaves'));
app.use('/api/tienda', require('./routes/tienda'));
app.use('/api/tienda-publica', require('./routes/tiendaPublica'));
app.use('/api/canchas', require('./routes/canchas'));
app.use('/api/reservas-publica', require('./routes/reservasPublica'));
// Que tienda corresponde a un dominio propio (la pagina lo pregunta al abrir)
app.get('/api/tienda-dominio', async (req, res) => {
  try {
    const host = tiendaDominios.limpiarDominio(req.query.host);
    const slug = host ? (await tiendaDominios.dominios()).get(host) : null;
    res.set('Cache-Control', 'public, max-age=300').json({ slug: slug || null });
  } catch (e) { res.json({ slug: null }); }
});
app.use('/api/fotos-web', require('./routes/fotosWeb'));

// Ruta de prueba
app.get('/', (req, res) => {
  res.json({ 
    mensaje: 'Lumiere API funcionando',
    version: '2.0.0',
    estado: 'OK',
    features: ['multi-local', 'usuarios', 'roles', 'multi-negocio'],
    registro_negocios: app.locals.registroNegocios || 'iniciando'
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor Lumiere corriendo en puerto ${PORT}`);
  require('./jobs/stockMinimoAuto').iniciar();
  require('./jobs/consultorioMensajes').iniciar();
  // Registro central de negocios, y cada cajon al dia con lo ultimo del sistema
  const negocios = require('./lib/negocios');
  const alDia = () => negocios.ponerAlDia().then((h) => { if (h.length) console.log('[negocios] cajones puestos al dia:', JSON.stringify(h)); }).catch((e) => console.error('[negocios]', e.message));
  negocios.asegurarCentral().then(() => { app.locals.registroNegocios = 'ok'; return alDia(); })
    .catch((e) => { app.locals.registroNegocios = 'error'; console.error('[negocios] registro central:', e.message); });
  setInterval(alDia, 30 * 60 * 1000);
});

module.exports = app;