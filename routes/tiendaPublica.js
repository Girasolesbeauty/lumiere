const express = require('express');
const router = express.Router({ mergeParams: true });
const rifas = require('../lib/rifas');
const crypto = require('crypto');
const pool = require('../config/database');
const negocios = require('../lib/negocios');
const { enNegocio } = require('../lib/contexto');
const tienda = require('../lib/tienda');
const cuponesLib = require('../lib/cupones');
const gocuotas = require('../lib/gocuotas');
const { ayudaMP } = require('./mercadopago');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { cuentas } = require('./portal');
const { VENTA_VALIDA, NIVELES, nivelPorGasto } = require('../lib/niveles');
const logrosLib = require('../lib/logros');
const misionesLib = require('../lib/misiones');

// Tienda web publica (sin iniciar sesion): /api/tienda-publica/:slug/...
// El slug dice de que negocio es; todo lo que sigue corre dentro del cajon de ese negocio.
// Precios y stock se toman siempre de Lumiere en el servidor (nunca del navegador).

const { num, colLocal } = tienda;

// Limite simple de pedidos por IP (evita que alguien llene la tienda de pedidos falsos)
const intentos = new Map();
const demasiados = (ip) => {
  const ahora = Date.now();
  const lista = (intentos.get(ip) || []).filter(t => ahora - t < 10 * 60 * 1000);
  lista.push(ahora); intentos.set(ip, lista);
  return lista.length > 10;
};

// Con la llave de "ver como cliente" no se puede comprar, canjear ni cambiar nada
router.use((req, res, next) => {
  if (req.method !== 'GET' && esVista(req)) return res.status(403).json({ error: 'Estás viendo la cuenta de un cliente desde Lumiere: acá no se pueden hacer compras ni cambios.' });
  next();
});
router.use('/:slug', async (req, res, next) => {
  try {
    const neg = await tienda.negocioDeSlug(req.params.slug);
    if (!neg || negocios.resumen(neg).estado === 'suspendido') return res.status(404).json({ error: 'No encontramos esta tienda' });
    enNegocio({ id: neg.id, schema: neg.schema }, async () => {
      try {
        const cfg = await tienda.leerConfig();
        if (!cfg.activo) return res.status(404).json({ error: 'Esta tienda no está disponible por ahora' });
        req.tienda = cfg; req.negTienda = neg;
        await tienda.vencerPendientes().catch(() => {});
        next();
      } catch (e) { console.error('[tienda publica]', e.message); res.status(500).json({ error: 'La tienda no está disponible en este momento' }); }
    });
  } catch (e) { res.status(500).json({ error: 'La tienda no está disponible en este momento' }); }
});

// "@girasoles", "girasoles" o el link completo -> link a la red (solo https a esa red)
const BASE_RED = { instagram: ['instagram.com', 'https://www.instagram.com/'], tiktok: ['tiktok.com', 'https://www.tiktok.com/@'], facebook: ['facebook.com', 'https://www.facebook.com/'] };
function linksRedes(redes) {
  const r = {};
  for (const [k, [dominio, base]] of Object.entries(BASE_RED)) {
    const v = String((redes || {})[k] || '').trim();
    if (!v) continue;
    if (/^https?:\/\//i.test(v)) { try { const u = new URL(v); if (u.hostname === dominio || u.hostname.endsWith('.' + dominio) || (k === 'facebook' && u.hostname.endsWith('fb.com'))) r[k] = 'https://' + u.hostname + u.pathname + u.search; } catch (e) {} }
    else { const usuario = v.replace(/^@/, '').replace(/[^A-Za-z0-9._-]/g, ''); if (usuario) r[k] = base + usuario; }
  }
  return r;
}

async function mpDisponible() {
  try { await ayudaMP.asegurar(); return !!(await ayudaMP.token()); } catch (e) { return false; }
}

// Icono de la tienda (acceso directo del celular): se sirve como imagen, con version para el cache
const versionIcono = (ic) => crypto.createHash('md5').update(String(ic)).digest('hex').slice(0, 10);
router.get('/:slug/icono', async (req, res) => {
  const m = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(req.tienda.icono || '');
  if (!m) return res.status(404).end();
  res.set('Content-Type', m[1]).set('Cache-Control', 'public, max-age=86400').send(Buffer.from(m[2], 'base64'));
});

// Datos de la tienda: nombre, logo, formas de entrega y de pago
router.get('/:slug', async (req, res) => {
  try {
    const c = req.tienda;
    const neg = (await pool.query('SELECT nombre_negocio, logo_url FROM configuracion_negocio LIMIT 1').catch(() => ({ rows: [] }))).rows[0] || {};
    const todos = (await pool.query('SELECT id, nombre, direccion FROM locales WHERE COALESCE(activo, TRUE) ORDER BY id').catch(() => ({ rows: [] }))).rows;
    const locales = todos.filter(l => !c.retiro_locales || !c.retiro_locales.length || c.retiro_locales.includes(l.id));
    // Ciudades donde se puede comprar: con retiro o con zonas de envio. El cliente elige la suya
    // y compra solo con el stock de ese local.
    const zonas = c.envio_activo ? c.envio_zonas : [];
    const ciudades = todos.filter(l => (c.retiro_activo && locales.some(x => x.id === l.id)) || zonas.some(z => z.local === l.id))
      .map(l => ({ id: l.id, nombre: l.nombre, direccion: l.direccion, retiro: !!c.retiro_activo && locales.some(x => x.id === l.id), envio: zonas.some(z => z.local === l.id) }));
    const mp = c.pago_mp && await mpDisponible();
    // Cyber: se ve entre sus fechas, o antes con el link privado (?cyber=codigo): ahi las promos son las del primer dia
    const ky = tienda.cyberDe(c), cyEnCurso = tienda.cyberVigente(ky), cyVista = !cyEnCurso && !!ky.token && String(req.query.cyber || '') === ky.token;
    const promosT = await tienda.promosTienda(pool, cyVista ? ky.desde.slice(0, 10) : null);
    // Halloween: igual que el Cyber (entre sus fechas, o antes con el link privado ?halloween=codigo)
    // Calendario de Adviento: en diciembre (1 al 25) o antes con el link privado (?adviento=codigo, se ven todos los días)
    const adv = tienda.advientoDe(c), advHoy = tienda.advientoHoy(adv), advVista = !!adv.token && String(req.query.adviento || '') === adv.token;
    const advVer = (adv.activo && advHoy >= 1 && advHoy <= 25) || advVista;
    const advDias = advVer ? await tienda.advientoAmpliar(adv.dias.map(d => d.dia <= (advVista ? 25 : advHoy) ? { ...d, regalo_foto: !!d.regalo_foto } : { dia: d.dia, icono: d.icono, bloqueado: true })) : null;
    // Cartelito "faltan N días": con el calendario prendido, desde que se prende hasta el 1 de diciembre (hora de Argentina)
    const advPronto = (adv.activo || advVista) && advHoy === 0 ? { desde: adv.anio + '-12-01T00:00:00-03:00', anio: adv.anio } : null;
    const hw = tienda.halloweenDe(c), hwEnCurso = tienda.halloweenVigente(hw), hwVista = !hwEnCurso && !!hw.token && String(req.query.halloween || '') === hw.token;
    // Cuotas sin interés de cada combo: las de su promo con crédito en el local (para combos creados antes de guardarlas en el combo)
    const cuotasCombos = await pool.query(`SELECT productos_ids, nombre FROM promociones WHERE tipo = 'combo' AND medio_pago_tipo = 'credito' AND activo AND local_id IS NULL
      AND (fecha_inicio IS NULL OR fecha_inicio <= (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date) AND (fecha_fin IS NULL OR fecha_fin >= (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)`)
      .then(r => Object.fromEntries(r.rows.map(x => [[...(x.productos_ids || [])].map(Number).sort((a, b) => a - b).join(','), Math.min(24, parseInt((String(x.nombre).match(/(\d+)\s*cuotas/) || [])[1]) || 0)]).filter(([, n]) => n > 1))).catch(() => ({}));
    const pctCombos = await tienda.pctPagoCombos();
    res.json({
      adviento_pronto: advPronto,
      adviento: advVer ? { titulo: adv.titulo, bajada: adv.bajada, anio: adv.anio, musica: adv.musica, constancia: adv.constancia, estrella_puntos: adv.estrella_puntos, // con el link de vista previa se prueba como si fuera el 25, pero solo mientras el calendario todavía no arrancó
        hoy: advVista && !(adv.activo && advHoy >= 1 && advHoy <= 25) ? 25 : advHoy, vista_previa: advVista && !(adv.activo && advHoy >= 1 && advHoy <= 25),
        dias: advDias } : null,
      halloween: hwEnCurso || hwVista ? { ceja: hw.ceja, titulo: hw.titulo, musica: hw.musica, subtitulo: hw.subtitulo, juego: hw.juego && hw.premios.some(x => x.chance > 0),
        premios: hw.premios.filter(x => x.chance > 0 && x.tipo !== 'nada').map(x => x.texto + (x.contado ? '*' : '')), tope: hw.tope, disfraz: hw.disfraz, despues: hw.despues, desde: hw.desde, hasta: hw.hasta, vista_previa: hwVista } : null,
      cyber: cyEnCurso || cyVista ? { nombre: ky.nombre, ceja: ky.ceja, titulo: ky.titulo, subtitulo: ky.subtitulo, boton: ky.boton, chips: ky.chips, marcas_primero: ky.marcas_primero, contador: ky.contador, portada: ky.portada, desde: ky.desde, hasta: ky.hasta, vista_previa: cyVista } : null,
      cross: (await tienda.crossTienda(pool, cyVista ? ky.desde.slice(0, 10) : null)).map(({ id, ...x }) => x),
      amigo_invisible: (() => { const k = tienda.amigoDe(c); return k.activo ? { titulo: k.titulo, texto: k.texto } : null; })(),
      promos: promosT.map(x => ({ nombre: x.nombre, pct: x.pct, aplica_a: x.aplica_a, productos: x.productos, categorias: x.categorias, pago: x.pago, local: x.local })),
      titulo: c.titulo || neg.nombre_negocio || 'Tienda', mensaje: c.mensaje || '', logo: c.logo || neg.logo_url || null, color: c.color || '#c9a84c', whatsapp: c.whatsapp || null,
      retiro: c.retiro_activo ? locales : [], ciudades,
      envio: c.envio_activo ? { zonas: c.envio_zonas, gratis_desde: c.envio_gratis_desde } : null,
      pagos: { mp, transferencia: !!c.pago_transferencia, retiro: !!c.pago_retiro, gocuotas: !!c.pago_gocuotas && await gocuotas.conectado(), gocuotas_minimo: num(c.gocuotas_minimo) || 0 }, horas_reserva: c.horas_reserva,
      anuncios: String(c.anuncios || '').split('\n').filter(Boolean),
      ayuda_pago: (() => { const a = tienda.ayudaPagoDe(c); return a.activo && (mp || c.pago_gocuotas) ? a : null; })(),
      redes: linksRedes(c.redes),
      reels_titulo: c.reels_titulo || 'Videos',
      reels: (await pool.query('SELECT id, titulo, tipo, codigo, productos FROM tienda_reels ORDER BY orden, id').catch(() => ({ rows: [] }))).rows,
      banner: c.banner || [], banners_img: c.banners_img || [], filas: c.filas || [], sectores: (() => { const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }); return (c.sectores || []).filter(x => !x.desde || (x.desde <= hoy && hoy <= x.hasta)); })(),
      reingreso: c.reingreso_activo ? { nombre: c.reingreso_nombre || 'Nuevamente en stock', dias: c.reingreso_dias || 14 } : null,
      dominio: await tienda.dominioDe(req.negTienda.id).catch(() => null),
      ruleta: (() => { const r = tienda.ruletaDe(c); return r.activo ? { minimo: r.minimo, aviso: r.aviso_carrito } : null; })(),
      preventa: (() => { const pv = tienda.preventaDe(c); return pv.activo ? { titulo: pv.titulo } : null; })(),
      icono_v: c.icono ? versionIcono(c.icono) : null,
      rutinas: tienda.rutinasDe(c).filter(x => x.activo).map(x => ({ ...x, video: tienda.videoRutina(x.video_url), video_url: undefined })),
      referidos: (() => { const r = tienda.referidosDe(c); return r.activo ? { pct: r.pct, puntos: r.puntos } : null; })(),
      legales: (() => { const l = tienda.legalesDe(c); return { data_fiscal: l.data_fiscal, paginas: l.paginas, firma_lumiere: l.firma_lumiere }; })(),
      rifa: await (async () => { try { const r = await rifas.rifaVisible(); return r ? { id: r.id, titulo: r.titulo, estado: r.estado } : null; } catch (e) { return null; } })(),
      puntos_dia: (() => { const k = tienda.puntosDiaDe(c); return k.activo ? { mult: k.mult, dias: k.dias } : null; })(),
      ofertas: (() => { const o = tienda.ofertasDe(c), d = tienda.ofertaDiaActiva(c); return { dia: d ? { producto_id: d.producto_id, precio: d.precio, hasta: d.hasta, titulo: d.titulo, pagos: d.pagos || [], acumulable: d.acumulable === true } : null, combos: o.combos.filter(tienda.comboVigente).map(x => ({ id: x.id, nombre: x.nombre, imagen: x.imagen || null, productos: x.productos, cantidades: x.cantidades, precio: x.precio, precios_pago: x.precios_pago || null, pct_pago: x.pct_pago ? x.pct_pago : x.desde && x.hasta && !x.precios_pago ? pctCombos[tienda.claveCombo(x.productos)] || null : null, evento: !!(x.desde && x.hasta), pago_propio: !!x.pct_pago, cuotas: x.cuotas || cuotasCombos[[...(x.productos || [])].map(Number).sort((a, b) => a - b).join(',')] || 0 })) }; })(),
      descuentos_pago: (() => { const d = tienda.descuentosPagoDe(c); return Object.fromEntries(Object.entries(d).filter(([, v]) => v > 0)); })(),
      descuento_pago_con_cupon: c.descuento_pago_con_cupon !== false,
      descuentos_pago_kits: (() => { const d = tienda.descuentosPagoKitsDe(c); return Object.fromEntries(Object.entries(d).filter(([, v]) => v > 0)); })(),
      resenas_puntos: (() => { const r = tienda.puntosResenaDe(c); return r.activo && (r.puntos || r.extra_foto) ? { puntos: r.puntos, extra_foto: r.extra_foto } : null; })(),
      // Logo de la marca para la gift card (blanco sobre el color de la tarjeta)
      logo_marca: Number(req.negTienda.id) === 1 ? { blanco: '/logos/girasoles-logo-blanco.svg', color: '/logos/girasoles-logo.svg' } : null,
      packs: [...await tienda.packsPromos(pool), ...tienda.packsDe(c).filter(p => p.activo)].map(({ activo, ...p }) => p),
      // Rutina en cuotas (aviso en el carrito): solo mientras está vigente
      rutina_cuotas: await require('./promociones').leerRutinaCuotas().then(r => r.vigente ? { minimo: r.minimo, cuotas: r.cuotas, precio_min: r.precio_min, excluir: r.excluir, online: r.online, hasta: r.hasta } : null).catch(() => null),
      diagnostico: (() => { const k = tienda.diagnosticoDe(c); return k.activo ? { titulo: k.titulo, texto: k.texto, minutos: k.minutos } : null; })(),
      express: (() => { const k = tienda.expressDe(c); return k.activo ? { minutos: k.minutos, abierto: tienda.expressAbierto(k), locales: [1, 2].filter(l => tienda.expressAbierto(k, l)) } : null; })(),
      muestras: (() => {
        const m = tienda.muestrasDe(c);
        const ops = m.opciones.map(o => ({ nombre: o.nombre, producto_id: o.producto_id, locales: tienda.localesMuestra(m, o) })).filter(o => o.locales.length);
        return m.activo && ops.length ? { desde: m.desde, opciones: ops } : null;
      })(),
      // Pagina de links para Instagram: los locales que se muestran, con su WhatsApp, horarios y mapa
      links: (() => {
        const l = tienda.linksDe(c);
        const locs = todos.filter(x => !l.locales[x.id] || l.locales[x.id].mostrar).map(x => {
          const d = l.locales[x.id] || {};
          return { id: x.id, nombre: x.nombre, direccion: x.direccion || '', whatsapp: d.whatsapp || '', horarios: d.horarios ? d.horarios.split('\n') : [], mapa: d.mapa || '' };
        });
        return { texto: l.texto, locales: locs, extras: l.extras };
      })(),
      regalos: (() => {
        const r = tienda.regalosDe(c);
        if (!r.activo || (!r.giftcards && !r.armador)) return null;
        return { giftcards: r.giftcards && (mp || !!c.pago_transferencia || !!c.pago_gocuotas), montos: r.montos, libre: r.libre, minimo: r.minimo, maximo: r.maximo,
          armador: r.armador, presupuestos: r.presupuestos, titulo: r.titulo, texto: r.texto, en_inicio: r.en_inicio, ...tienda.temaRegaloHoy(r) };
      })(),
    });
  } catch (e) { res.status(500).json({ error: 'No se pudo cargar la tienda' }); }
});

// Datos para la vista previa al compartir un link (WhatsApp, Instagram, Facebook): titulo, texto e imagen.
// ?p=slug-del-producto. Si no hay producto (o no se encuentra), los de la tienda.
router.get('/:slug/vista-previa', async (req, res) => {
  try {
    const c = req.tienda;
    const neg = (await pool.query('SELECT nombre_negocio, logo_url FROM configuracion_negocio LIMIT 1').catch(() => ({ rows: [] }))).rows[0] || {};
    const titulo = c.titulo || neg.nombre_negocio || 'Tienda';
    const base = '/tienda-publica/' + encodeURIComponent(req.params.slug);
    const logo = [c.logo, neg.logo_url].find(x => /^https:\/\//.test(x || ''));
    const banner = (c.banners_img || []).find(b => b.imagen);
    const deTienda = { titulo, descripcion: c.mensaje || ('Comprá online en ' + titulo), imagen: logo || (banner ? base + '/banner/' + banner.imagen : null),
      icono: c.icono ? base + '/icono?v=' + versionIcono(c.icono) : null, nombre: titulo, color: c.color || '#111111' };
    const pedido = String(req.query.p || '').toLowerCase().slice(0, 120);
    if (!pedido) return res.set('Cache-Control', 'public, max-age=300').json(deTienda);
    const lista = (await pool.query(`SELECT p.id, p.nombre, p.marca, p.precio, tp.descripcion, EXISTS (SELECT 1 FROM producto_imagenes i WHERE i.producto_id = p.id) AS foto
      FROM tienda_productos tp JOIN productos p ON p.id = tp.producto_id WHERE tp.publicado AND p.activo = TRUE AND COALESCE(p.precio, 0) > 0`)).rows;
    const slugs = tienda.slugsProductos(lista);
    const porId = /-(\d+)$/.exec(pedido);
    const p = lista.find(x => slugs.get(x.id) === pedido) || (porId && lista.find(x => x.id === Number(porId[1])));
    if (!p) return res.set('Cache-Control', 'public, max-age=60').json(deTienda);
    const precio = '$' + Math.round(num(p.precio)).toLocaleString('es-AR');
    const desc = String(p.descripcion || '').replace(/\s+/g, ' ').trim();
    res.set('Cache-Control', 'public, max-age=300').json({
      titulo: p.nombre + ' | ' + titulo,
      descripcion: (precio + (p.marca ? ' · ' + p.marca : '') + (desc ? ' · ' + desc : '')).slice(0, 200),
      imagen: p.foto ? base + '/foto/' + p.id : deTienda.imagen,
      producto: slugs.get(p.id), icono: deTienda.icono, nombre: titulo, color: deTienda.color,
    });
  } catch (e) { res.status(500).json({ error: 'No se pudo' }); }
});

// Productos publicados con precio y lo disponible en cada local (y sus variantes)
router.get('/:slug/productos', async (req, res) => {
  try {
    await require('../lib/transito').revisarTransitoUnaVez(); // que no quede "en camino" algo que no está en ninguna orden
    const pv = tienda.preventaDe(req.tienda);
    const r = await pool.query(`
      SELECT p.id, p.nombre, p.marca, p.categoria, p.precio, COALESCE(p.stock_rg, 0) AS stock_rg, COALESCE(p.stock_ush, 0) AS stock_ush,
             COALESCE(p.stock_transito_rg, 0) AS transito_rg, COALESCE(p.stock_transito_ush, 0) AS transito_ush, COALESCE(p.reservado_rg, 0) AS reservado_rg, COALESCE(p.reservado_ush, 0) AS reservado_ush,
             COALESCE(tp.publicado, FALSE) AS publicado,
             COALESCE(p.tiene_variantes, FALSE) AS tiene_variantes, tp.descripcion, tp.orden, COALESCE(tp.destacado, FALSE) AS destacado, tp.video_url, (p.creado_en > NOW() - INTERVAL '30 days' AND NOT COALESCE(tp.no_nuevo, FALSE)) AS nuevo, tp.etiquetas,
             EXTRACT(EPOCH FROM p.creado_en)::bigint AS creado,
             EXISTS (SELECT 1 FROM tienda_videos tv WHERE tv.producto_id = p.id) AS video_subido,
             EXISTS (SELECT 1 FROM proveedores pr WHERE pr.id = p.proveedor_id AND pr.nombre ~* '(^|[^a-z])bek([^a-z]|$)') AS kb,
             ARRAY(SELECT f.id FROM tienda_fotos f WHERE f.producto_id = p.id ORDER BY f.orden, f.id) AS fotos_extra,
             -- "Nuevamente en stock": volvio a tener stock y ya se habia vendido antes (el primer ingreso de un producto nuevo no cuenta)
             (SELECT json_object_agg(r.local_id, EXTRACT(EPOCH FROM r.f)::bigint) FROM (SELECT tr.local_id, MAX(tr.fecha) AS f FROM tienda_reingresos tr
                WHERE tr.producto_id = p.id AND tr.fecha > NOW() - make_interval(days => $1::int)
                  AND EXISTS (SELECT 1 FROM venta_items vi JOIN ventas v ON v.id = vi.venta_id WHERE vi.producto_id = p.id AND v.creado_en < tr.fecha AND ${VENTA_VALIDA})
                GROUP BY tr.local_id) r) AS reingreso,
             (SELECT EXTRACT(EPOCH FROM i.actualizado_en)::bigint FROM producto_imagenes i WHERE i.producto_id = p.id) AS foto_v,
             EXISTS (SELECT 1 FROM producto_imagenes i WHERE i.producto_id = p.id) AS foto
      FROM productos p LEFT JOIN tienda_productos tp ON tp.producto_id = p.id
      WHERE p.activo = TRUE AND COALESCE(p.precio, 0) > 0
        AND (COALESCE(tp.publicado, FALSE) OR ($2::boolean AND NOT COALESCE(p.tiene_variantes, FALSE) AND COALESCE(p.stock_transito_rg, 0) + COALESCE(p.stock_transito_ush, 0) > 0))
      ORDER BY COALESCE(tp.orden, 999999), p.nombre`, [req.tienda.reingreso_activo ? (req.tienda.reingreso_dias || 14) : 0, pv.activo && pv.incluir_no_publicados]).catch(async () => (await pool.query(`
      SELECT p.id, p.nombre, p.marca, p.categoria, p.precio, COALESCE(p.stock_rg, 0) AS stock_rg, COALESCE(p.stock_ush, 0) AS stock_ush, TRUE AS publicado,
             COALESCE(p.tiene_variantes, FALSE) AS tiene_variantes, tp.descripcion, tp.orden, COALESCE(tp.destacado, FALSE) AS destacado, tp.video_url, (p.creado_en > NOW() - INTERVAL '30 days') AS nuevo, EXISTS (SELECT 1 FROM tienda_videos tv WHERE tv.producto_id = p.id) AS video_subido, ARRAY[]::int[] AS fotos_extra, NULL::bigint AS foto_v, FALSE AS foto
      FROM tienda_productos tp JOIN productos p ON p.id = tp.producto_id
      WHERE tp.publicado AND p.activo = TRUE AND COALESCE(p.precio, 0) > 0 ORDER BY tp.orden, p.nombre`)));
    const conVar = r.rows.filter(p => p.tiene_variantes).map(p => p.id);
    const vars = conVar.length ? (await pool.query(`SELECT id, producto_id, valor, COALESCE(stock_rg, 0) AS stock_rg, COALESCE(stock_ush, 0) AS stock_ush FROM producto_variantes WHERE activo AND producto_id = ANY($1) ORDER BY id`, [conVar]).catch(() => ({ rows: [] }))).rows : [];
    // Mas vendidos: unidades vendidas en los ultimos 30 dias (local y web). Los 10 primeros llevan su puesto.
    const ventas30 = (await pool.query(`SELECT vi.producto_id, SUM(vi.cantidad)::int AS n FROM venta_items vi JOIN ventas v ON v.id = vi.venta_id
      WHERE vi.producto_id = ANY($1::int[]) AND v.creado_en > NOW() - INTERVAL '30 days' AND ${VENTA_VALIDA} GROUP BY vi.producto_id HAVING SUM(vi.cantidad) >= 2 ORDER BY n DESC LIMIT 10`,
      [r.rows.filter(p => p.publicado).map(p => p.id)]).catch(() => ({ rows: [] }))).rows;
    const puesto = new Map(ventas30.map((x, i) => [x.producto_id, i + 1]));
    // Ranking de lo mas vendido de los ultimos 90 dias (solo el puesto, no las cantidades): lo usa el armador de regalos
    const ventas90 = (await pool.query(`SELECT vi.producto_id FROM venta_items vi JOIN ventas v ON v.id = vi.venta_id
      WHERE vi.producto_id = ANY($1::int[]) AND v.creado_en > NOW() - INTERVAL '90 days' AND ${VENTA_VALIDA} GROUP BY vi.producto_id ORDER BY SUM(vi.cantidad) DESC LIMIT 200`,
      [r.rows.filter(p => p.publicado).map(p => p.id)]).catch(() => ({ rows: [] }))).rows;
    const ranking = new Map(ventas90.map((x, i) => [x.producto_id, i + 1]));
    // Los que más se reponen: cuántos clientes lo volvieron a comprar (en 2 compras distintas, último año, local y web)
    const repuestos = (await pool.query(`SELECT producto_id, COUNT(*)::int AS clientas FROM (
        SELECT vi.producto_id, v.cliente_id FROM venta_items vi JOIN ventas v ON v.id = vi.venta_id
        WHERE vi.producto_id = ANY($1::int[]) AND v.cliente_id IS NOT NULL AND v.creado_en > NOW() - INTERVAL '365 days' AND ${VENTA_VALIDA}
        GROUP BY vi.producto_id, v.cliente_id HAVING COUNT(DISTINCT v.id) >= 2) x
      GROUP BY producto_id ORDER BY clientes DESC LIMIT 24`, [r.rows.filter(p => p.publicado).map(p => p.id)]).catch(() => ({ rows: [] }))).rows;
    const repuesto = new Map(repuestos.map((x, i) => [x.producto_id, i + 1]));
    // Preventa: fecha estimada de ingreso (la mas proxima de las ordenes que todavia no llegaron a cada local)
    const llegas = pv.activo ? new Map((await pool.query(`SELECT oi.producto_id,
        TO_CHAR(MIN(CASE WHEN oi.cantidad_rg > 0 AND NOT COALESCE(oi.revisado_rg, FALSE) THEN o.fecha_estimada END), 'YYYY-MM-DD') AS l1,
        TO_CHAR(MIN(CASE WHEN oi.cantidad_ush > 0 AND NOT COALESCE(oi.revisado_ush, FALSE) THEN o.fecha_estimada END), 'YYYY-MM-DD') AS l2
      FROM ordenes_ingreso_items oi JOIN ordenes_ingreso o ON o.id = oi.orden_id WHERE o.fecha_estimada IS NOT NULL AND oi.producto_id = ANY($1::int[]) GROUP BY oi.producto_id`,
      [r.rows.map(p => p.id)]).catch(() => ({ rows: [] }))).rows.map(x => [x.producto_id, { 1: x.l1, 2: x.l2 }])) : new Map();
    // Estrellas de cada producto (solo reseñas aprobadas)
    const notas = new Map((await pool.query(`SELECT producto_id, ROUND(AVG(estrellas)::numeric, 1)::float AS prom, COUNT(*)::int AS n FROM tienda_resenas WHERE estado = 'aprobada' GROUP BY producto_id`)
      .catch(() => ({ rows: [] }))).rows.map(x => [x.producto_id, [x.prom, x.n]]));
    const ofDia = tienda.ofertaDiaActiva(req.tienda);
    res.json(r.rows.map(p => {
      const v = vars.filter(x => x.producto_id === p.id).map(x => ({ id: x.id, valor: x.valor, stock: { 1: Math.max(0, x.stock_rg), 2: Math.max(0, x.stock_ush) } }));
      return {
        id: p.id, nombre: p.nombre, marca: p.marca, categoria: p.categoria, precio: ofDia && ofDia.producto_id === p.id ? ofDia.precio : num(p.precio), precio_antes: ofDia && ofDia.producto_id === p.id ? num(p.precio) : null, descripcion: p.descripcion || '', foto: !!p.foto, coreano: !!p.kb,
        destacado: !!p.destacado, nuevo: !!p.nuevo, creado: p.creado ? Number(p.creado) : 0, etiquetas: p.etiquetas || null, top: puesto.get(p.id) || null, rk: ranking.get(p.id) || null, rp: repuesto.get(p.id) || null, resenas: notas.get(p.id) || null, fotos: p.fotos_extra || [], reingreso: p.reingreso || null, foto_v: p.foto_v ? Number(p.foto_v) : null,
        video: p.video_subido ? { tipo: 'subido' } : tienda.videoDeLink(p.video_url),
        variantes: p.tiene_variantes && v.length ? v : null,
        // Para vender ya: stock menos lo reservado por preventas (solo si esta publicado)
        stock: p.publicado ? { 1: tienda.disponibles(p, 1).ya, 2: tienda.disponibles(p, 2).ya } : { 1: 0, 2: 0 },
        // En preventa: lo que viene en camino sin reservar (sin variantes)
        preventa: pv.activo && !p.tiene_variantes ? { 1: tienda.disponibles(p, 1).preventa, 2: tienda.disponibles(p, 2).preventa } : null,
        llega: pv.activo && llegas.has(p.id) ? llegas.get(p.id) : null,
      };
    }));
  } catch (e) {
    console.error('[tienda publica] productos:', e.message);
    res.status(500).json({ error: 'No se pudieron cargar los productos' });
  }
});

// Foto del producto (solo de productos publicados)
// Catalogo de productos para Google Shopping e Instagram/Facebook (ver lib/catalogo.js). Lo leen Google y Meta solos.
router.get('/:slug/catalogo.xml', async (req, res) => {
  try {
    const dominio = await tienda.dominioDe(req.negTienda.id).catch(() => null);
    const slug = req.params.slug;
    const urlProducto = (p) => dominio ? 'https://' + dominio + '/' + (p ? encodeURIComponent(p.slug) : '')
      : 'https://lumiere-beta-nine.vercel.app/?tienda=' + encodeURIComponent(slug) + (p ? '&producto=' + encodeURIComponent(p.slug) : '');
    const local = /^(localhost|127\.)/.test(req.get('host') || '');
    const base = (local ? req.protocol : 'https') + '://' + req.get('host');
    const xml = await require('../lib/catalogo').xml({ c: req.tienda, base, slug, urlProducto });
    res.set('Content-Type', 'application/xml; charset=utf-8').set('Cache-Control', 'public, max-age=900').send(xml);
  } catch (e) { console.error('[catalogo]', e.message); res.status(500).type('text').send('No se pudo armar el catalogo'); }
});

router.get('/:slug/foto/:id', async (req, res) => {
  try {
    const r = (await pool.query(`SELECT i.imagen FROM producto_imagenes i JOIN productos p ON p.id = i.producto_id AND p.activo WHERE i.producto_id = $1`, [req.params.id])).rows[0];
    if (!r) return res.status(404).end();
    const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(r.imagen || '');
    if (!m) return res.status(404).end();
    res.set('Content-Type', m[1]).set('Cache-Control', 'public, max-age=600').send(Buffer.from(m[2], 'base64'));
  } catch (e) { res.status(404).end(); }
});

// Imagen de un banner (solo las que usa algun banner guardado). Nunca cambia: se guarda en el navegador
router.get('/:slug/banner/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const usadas = [...(req.tienda.banners_img || []).flatMap(x => [x.imagen, x.imagen_movil]), ...tienda.ofertasDe(req.tienda).combos.map(x => x.imagen)].filter(Boolean);
    if (!usadas.includes(id)) return res.status(404).end();
    const r = (await pool.query('SELECT tipo, datos FROM tienda_banner_imagenes WHERE id = $1', [id])).rows[0];
    if (!r) return res.status(404).end();
    res.set('Content-Type', r.tipo).set('Cache-Control', 'public, max-age=31536000, immutable').send(r.datos);
  } catch (e) { res.status(404).end(); }
});

// Foto extra de un producto publicado
router.get('/:slug/foto-extra/:id', async (req, res) => {
  try {
    const r = (await pool.query(`SELECT f.imagen FROM tienda_fotos f JOIN tienda_productos tp ON tp.producto_id = f.producto_id AND tp.publicado WHERE f.id = $1`, [req.params.id])).rows[0];
    const m = r && /^data:(image\/[a-z]+);base64,(.+)$/.exec(r.imagen || '');
    if (!m) return res.status(404).end();
    res.set('Content-Type', m[1]).set('Cache-Control', 'public, max-age=600').send(Buffer.from(m[2], 'base64'));
  } catch (e) { res.status(404).end(); }
});

// Video subido de un producto publicado. Responde por partes (Range) para que el navegador
// pueda empezar a reproducirlo sin bajarlo entero y adelantarlo.
router.get('/:slug/video/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const pub = (await pool.query('SELECT 1 FROM tienda_productos WHERE producto_id = $1 AND publicado', [id])).rows.length;
    if (!pub) return res.status(404).end();
    await tienda.servirVideo(req, res, 'tienda_videos', 'producto_id', id);
  } catch (e) { res.status(404).end(); }
});

// Halloween: juntar varios códigos de la calabaza en una compra. Tienen que ser todos de "¿Dulce o truco?" (% y de ella);
// se suman hasta el tope (ej. 30%) y solo se paga con transferencia o en efectivo al retirar.
async function juntarCuponesHw(db, codigos, base, bloquear, quien, pago, hw) {
  const lista = [...new Set(codigos.map(x => String(x || '').trim().toUpperCase()).filter(Boolean))].slice(0, 10);
  if (lista.length < 2) return { error: 'Elegí al menos dos códigos de Halloween para juntarlos' };
  if (pago && !['transferencia', 'retiro'].includes(pago)) return { error: 'Para juntar tus códigos de Halloween pagá con transferencia o en efectivo al retirar' };
  const todos = [];
  for (const cod of lista) {
    const r = await tienda.revisarCupon(db, cod, base, bloquear, quien, pago);
    if (!r || r.error) return { error: cod + ': ' + ((r && r.error) || 'código inválido') };
    if (r._cupon.canal !== 'Halloween tienda' || r.tipo !== '%') return { error: 'Solo se pueden juntar los códigos de la calabaza de Halloween' };
    todos.push(r);
  }
  const suma = todos.reduce((t, x) => t + x.valor, 0), pct = Math.min(suma, hw.tope);
  return { codigos: lista, suma, pct, tope: hw.tope, descuento: Math.round(Math.min(base, base * pct / 100) * 100) / 100, extras: todos.slice(1) };
}
router.get('/:slug/cupones-hw', async (req, res) => {
  try {
    const k = 'cupon:' + (req.ip || '');
    if (cuentas.bloqueado(k)) return res.status(429).json({ error: 'Demasiados intentos. Esperá unos minutos.' });
    const cid = clienteDeToken(req);
    if (!cid) return res.status(401).json({ error: 'Ingresá a tu cuenta para usar tus códigos', sesion: true });
    await cuponesLib.asegurar();
    const j = await juntarCuponesHw(pool, String(req.query.codigos || '').split(','), Math.max(0, parseFloat(req.query.monto) || 0), false, { cliente_id: cid }, null, tienda.halloweenDe(req.tienda));
    if (j.error) { cuentas.sumarIntento(k); return res.status(400).json({ error: j.error }); }
    res.json({ codigos: j.codigos, suma: j.suma, pct: j.pct, tope: j.tope, descuento: j.descuento });
  } catch (e) { res.status(500).json({ error: 'No se pudieron revisar los códigos' }); }
});

// Probar un codigo de descuento antes de comprar
router.get('/:slug/cupon/:codigo', async (req, res) => {
  try {
    const k = 'cupon:' + (req.ip || '');
    if (cuentas.bloqueado(k)) return res.status(429).json({ error: 'Demasiados intentos. Esperá unos minutos.' });
    await cuponesLib.asegurar();
    const r = await tienda.revisarCupon(pool, req.params.codigo, Math.max(0, parseFloat(req.query.monto) || 0), false, { cliente_id: clienteDeToken(req), telefono: req.query.tel }, String(req.query.pago || ''));
    if (!r || r.error) { cuentas.sumarIntento(k); return res.status(400).json({ error: (r && r.error) || 'Código inválido' }); }
    const { _cupon, ...publico } = r; // los datos de la duena del cupon no salen del servidor
    res.json(publico);
  } catch (e) { res.status(500).json({ error: 'No se pudo revisar el código' }); }
});

// Gift card para pagar en la tienda: devuelve el saldo. Con limite de intentos por IP y en total (para que no
// se puedan probar codigos al azar).
const fallasGcTotal = { n: 0, desde: Date.now() };
const gcBloqueada = (k) => { if (Date.now() - fallasGcTotal.desde > 3600e3) { fallasGcTotal.n = 0; fallasGcTotal.desde = Date.now(); } return fallasGcTotal.n > 300 || cuentas.bloqueado(k); };
const gcFallo = (k) => { fallasGcTotal.n++; cuentas.sumarIntento(k); };
async function giftCardParaUsar(db, codigo, bloquear) {
  const cod = String(codigo || '').trim().toUpperCase().slice(0, 30);
  if (!cod) return null;
  const g = (await db.query('SELECT id, codigo, saldo, estado, COALESCE(anulada, FALSE) AS anulada FROM gift_cards WHERE UPPER(codigo) = $1' + (bloquear ? ' FOR UPDATE' : ''), [cod])).rows[0];
  if (!g || g.anulada) return { error: 'Esa gift card no existe. Revisá el código.' };
  if (g.estado === 'agotada' || num(g.saldo) <= 0) return { error: 'Esa gift card ya no tiene saldo' };
  return { id: g.id, codigo: g.codigo, saldo: num(g.saldo) };
}
router.get('/:slug/giftcard/:codigo', async (req, res) => {
  const k = 'gc:' + (req.ip || '');
  try {
    if (gcBloqueada(k)) return res.status(429).json({ error: 'Demasiados intentos. Esperá unos minutos.' });
    const g = await giftCardParaUsar(pool, req.params.codigo, false);
    if (!g || g.error) { gcFallo(k); return res.status(400).json({ error: (g && g.error) || 'Código inválido' }); }
    res.json({ codigo: g.codigo, saldo: g.saldo });
  } catch (e) { res.status(500).json({ error: 'No se pudo revisar la gift card' }); }
});

// Video subido del sector de videos
router.get('/:slug/reel/:id', async (req, res) => {
  try { await tienda.servirVideo(req, res, 'tienda_reels', 'id', parseInt(req.params.id)); } catch (e) { res.status(404).end(); }
});

// Busca el cliente por telefono o mail; si no existe, lo crea (asi suma puntos y queda en Clientes)
async function clienteDe(db, nombre, telefono, email) {
  const dig = String(telefono || '').replace(/[^0-9]/g, '').slice(-8);
  if (dig.length >= 6) {
    const r = await db.query(`SELECT id FROM clientes WHERE RIGHT(REGEXP_REPLACE(COALESCE(telefono, ''), '[^0-9]', '', 'g'), 8) = $1 LIMIT 1`, [dig]);
    if (r.rows.length) return r.rows[0].id;
  }
  if (email) {
    const r = await db.query('SELECT id FROM clientes WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
    if (r.rows.length) return r.rows[0].id;
  }
  const r = await db.query('INSERT INTO clientes (nombre, telefono, email, local_id) VALUES ($1, $2, $3, 1) RETURNING id', [nombre, telefono || null, email || null]);
  return r.rows[0].id;
}

// Nuevo pedido: valida stock y precios, aparta el stock y (si paga con Mercado Pago) arma el link de pago
// Boton de arrepentimiento (Res. 424/2020): el cliente pide cancelar una compra sin registrarse ni explicar el motivo.
// Se le da al instante un codigo de su pedido de arrepentimiento; en Lumiere queda la lista para resolverlos.
router.post('/:slug/arrepentimiento', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip;
  if (demasiados(ip)) return res.status(429).json({ error: 'Hiciste muchos pedidos seguidos. Esperá unos minutos o escribinos por WhatsApp.' });
  try {
    const b = req.body || {};
    const nombre = String(b.nombre || '').trim().slice(0, 120), contacto = String(b.contacto || '').trim().slice(0, 160);
    const pedido = String(b.pedido || '').trim().slice(0, 60) || null, motivo = String(b.motivo || '').trim().slice(0, 1000) || null;
    if (nombre.length < 2) return res.status(400).json({ error: 'Escribí tu nombre' });
    if (contacto.replace(/\s/g, '').length < 6) return res.status(400).json({ error: 'Escribí tu email o tu WhatsApp, para responderte' });
    await tienda.asegurar();
    let codigo = null;
    for (let i = 0; i < 5 && !codigo; i++) {
      const c = 'ARR-' + Math.random().toString(36).slice(2, 8).toUpperCase();
      const r = await pool.query('INSERT INTO tienda_arrepentimientos (codigo, nombre, contacto, pedido, motivo) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (codigo) DO NOTHING RETURNING codigo', [c, nombre, contacto, pedido, motivo]);
      if (r.rows.length) codigo = c;
    }
    if (!codigo) throw new Error('sin codigo');
    res.json({ codigo, fecha: new Date().toISOString() });
  } catch (e) { console.error('[tienda] arrepentimiento:', e.message); res.status(500).json({ error: 'No pudimos registrar tu pedido. Probá de nuevo o escribinos por WhatsApp.' }); }
});

router.post('/:slug/pedidos', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip;
  if (demasiados(ip)) return res.status(429).json({ error: 'Hiciste muchos pedidos seguidos. Esperá unos minutos o escribinos por WhatsApp.' });
  const c = req.tienda;
  const b = req.body || {};
  const nombre = String(b.nombre || '').trim().slice(0, 120);
  const telefono = String(b.telefono || '').trim().slice(0, 40);
  const email = String(b.email || '').trim().slice(0, 120) || null;
  if (nombre.length < 2) return res.status(400).json({ error: 'Escribí tu nombre' });
  if (String(telefono).replace(/[^0-9]/g, '').length < 8) return res.status(400).json({ error: 'Escribí tu WhatsApp (con código de área) para avisarte' });
  const entrega = b.entrega === 'envio' ? 'envio' : 'retiro';
  let localId = 1, zona = null, costoEnvio = 0, direccion = null;
  if (entrega === 'retiro') {
    if (!c.retiro_activo) return res.status(400).json({ error: 'El retiro en el local no está disponible' });
    localId = Number(b.local_id) === 2 ? 2 : 1;
    if (c.retiro_locales && c.retiro_locales.length && !c.retiro_locales.includes(localId)) return res.status(400).json({ error: 'Elegí dónde retirar' });
  } else {
    if (!c.envio_activo) return res.status(400).json({ error: 'El envío no está disponible' });
    const ciudad = Number(b.local_id) || null;
    const z = (c.envio_zonas || []).find(x => x.nombre === b.zona && (!ciudad || x.local === ciudad));
    if (!z) return res.status(400).json({ error: 'Elegí la zona de envío de tu ciudad' });
    direccion = String(b.direccion || '').trim().slice(0, 300);
    if (direccion.length < 5) return res.status(400).json({ error: 'Escribí la dirección de entrega' });
    localId = z.local; zona = z.nombre; costoEnvio = Math.max(0, num(z.costo));
  }
  let pago = ['mp', 'transferencia', 'retiro', 'gocuotas'].includes(b.pago) ? b.pago : b.giftcard && b.pago === 'giftcard' ? 'giftcard' : null;
  if (b.giftcard && gcBloqueada('gc:' + ip)) return res.status(429).json({ error: 'Demasiados intentos con gift cards. Esperá unos minutos.' });
  if (!pago || (pago === 'gocuotas' && !(c.pago_gocuotas && await gocuotas.conectado())) || (pago === 'mp' && !(c.pago_mp && await mpDisponible())) || (pago === 'transferencia' && !c.pago_transferencia) || (pago === 'retiro' && !c.pago_retiro)) return res.status(400).json({ error: 'Elegí cómo vas a pagar' });
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 50).map(it => ({ producto_id: parseInt(it.producto_id), variante_id: parseInt(it.variante_id) || null, cantidad: Math.min(99, Math.max(1, parseInt(it.cantidad) || 1)), preventa: !!it.preventa && !parseInt(it.variante_id) })).filter(it => it.producto_id);
  if (!items.length) return res.status(400).json({ error: 'El carrito está vacío' });

  const col = colLocal(localId);
  if (b.cupon) await cuponesLib.asegurar();
  // % de los combos del Cyber por forma de pago (antes de la transacción: leer promociones adentro trababa el ALTER de promosTienda)
  const pctCombos = await tienda.pctPagoCombos();
  const client = await pool.connect();
  let pedido;
  try {
    await client.query('BEGIN');
    const lineas = [];
    const ofDia = tienda.ofertaDiaActiva(c);
    for (const it of items) {
      const p = (await client.query(`SELECT p.id, p.nombre, p.precio, p.categoria, p.marca, COALESCE(tp.publicado, FALSE) AS publicado,
          COALESCE(p.stock_rg, 0) AS stock_rg, COALESCE(p.stock_ush, 0) AS stock_ush, COALESCE(p.stock_transito_rg, 0) AS transito_rg, COALESCE(p.stock_transito_ush, 0) AS transito_ush,
          COALESCE(p.reservado_rg, 0) AS reservado_rg, COALESCE(p.reservado_ush, 0) AS reservado_ush
        FROM productos p LEFT JOIN tienda_productos tp ON tp.producto_id = p.id WHERE p.id = $1 AND p.activo = TRUE AND COALESCE(p.precio, 0) > 0 FOR UPDATE OF p`, [it.producto_id])).rows[0];
      const pvCfg = tienda.preventaDe(c);
      if (!p || (!p.publicado && !(it.preventa && pvCfg.activo && pvCfg.incluir_no_publicados))) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Un producto del carrito ya no está disponible. Actualizá la página.' }); }
      if (it.preventa && !pvCfg.activo) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'La preventa ya no está disponible. Actualizá la página.' }); }
      const disp = tienda.disponibles(p, localId);
      let stock = it.preventa ? disp.preventa : disp.ya, valor = null;
      if (it.variante_id) {
        const v = (await client.query(`SELECT valor, COALESCE(${col}, 0) AS stock FROM producto_variantes WHERE id = $1 AND producto_id = $2 AND activo FOR UPDATE`, [it.variante_id, p.id])).rows[0];
        if (!v) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Una opción de ' + p.nombre + ' ya no está disponible' }); }
        stock = parseInt(v.stock) || 0; valor = v.valor;
      }
      const ya = lineas.filter(l => l.producto_id === p.id && l.variante_id === it.variante_id && l.preventa === it.preventa).reduce((t, l) => t + l.cantidad, 0);
      if (it.preventa && stock - ya < it.cantidad) { await client.query('ROLLBACK'); return res.status(409).json({ error: (stock - ya > 0 ? 'Solo quedan ' + (stock - ya) + ' de ' + p.nombre + ' para reservar en preventa' : 'Ya se reservó todo lo que viene de ' + p.nombre) + '. Actualizá la página.' }); }
      if (stock - ya < it.cantidad) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'No hay stock suficiente de ' + p.nombre + (valor ? ' (' + valor + ')' : '') + (stock - ya > 0 ? ': quedan ' + (stock - ya) : '') + ' en ' + (entrega === 'retiro' ? 'ese local' : 'este momento') }); }
      // Oferta del dia: el precio especial vale mientras dure (no para preventa)
      // Si se eligió con qué formas de pago vale, con las demás va el precio normal
      // La oferta del día con formas de pago elegidas no se puede pagar con otra (la tienda no deja elegirla)
      if (ofDia && ofDia.producto_id === p.id && !it.preventa && !tienda.diaValeCon(ofDia, pago)) {
        const nom = { mp: 'Mercado Pago', gocuotas: 'GoCuotas', transferencia: 'transferencia', retiro: 'pago al retirar' };
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'La oferta del día (' + p.nombre + ') se paga solo con ' + (ofDia.pagos || []).map(k => nom[k] || k).join(' o ') + '. Elegí esa forma de pago.' });
      }
      const conDia = ofDia && ofDia.producto_id === p.id && !it.preventa && tienda.diaValeCon(ofDia, pago);
      const precioLinea = conDia ? ofDia.precio : num(p.precio);
      lineas.push({ producto_id: p.id, variante_id: it.variante_id, nombre: p.nombre, variante_valor: valor, cantidad: it.cantidad, precio: precioLinea, preventa: it.preventa, categoria: p.categoria, marca: p.marca, dia: !!conDia, acumulable: !!(conDia && ofDia.acumulable), precio_lista: num(p.precio) });
    }
    const subtotal = Math.round(lineas.reduce((t, l) => t + l.precio * l.cantidad, 0) * 100) / 100;
    if (entrega === 'envio' && c.envio_gratis_desde && subtotal >= c.envio_gratis_desde) costoEnvio = 0;
    // Combos: si estan todos los productos de un combo, se descuenta la diferencia
    const combo = tienda.descuentoCombos(c, lineas, pago, pctCombos);
    const descCombo = combo.descuento;
    // GoCuotas solo desde cierto monto de compra (los productos, sin el envio)
    if (pago === 'gocuotas' && num(c.gocuotas_minimo) > 0 && subtotal - descCombo < num(c.gocuotas_minimo)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'GoCuotas está disponible en compras desde $' + Math.round(num(c.gocuotas_minimo)).toLocaleString('es-AR') + '. Elegí otra forma de pago.' });
    }
    let cupon = null;
    const clienteId = clienteDeToken(req) || await clienteDe(client, nombre, telefono, email);
    // Los cupones (y el regalo de amiga) no valen en productos con oferta: ni en los combos ni en los que tienen una promo
    // (ej. Cyber Monday), pague como pague. Se calculan solo sobre el resto.
    const promosPedido = (await tienda.promosTienda(client)).filter(x => !x.local || x.local === Number(localId));
    const baseCupon = tienda.baseCupon(promosPedido, lineas, combo.enCombos);
    // Los productos en oferta (ej. Cyber Monday) no se pagan con GoCuotas
    // En oferta (también los del 4x3 del evento): sin GoCuotas
    const nxmGoc = pago === 'gocuotas' ? await tienda.packsPromos(client) : [];
    const conOfertaGoc = pago === 'gocuotas' ? lineas.filter(l => !l.preventa && (tienda.sinGoCuotas(promosPedido, { id: l.producto_id, categoria: l.categoria }) || nxmGoc.some(pk => pk.productos.includes(Number(l.producto_id))))) : [];
    if (conOfertaGoc.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'GoCuotas no está disponible para productos en oferta (' + conOfertaGoc.map(l => l.nombre).slice(0, 3).join(', ') + '). Elegí otra forma de pago.' });
    }
    if (b.cupon) {
      if (baseCupon <= 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Los cupones no se pueden usar en productos en oferta. Sacá el código para seguir.' }); }
      cupon = await tienda.revisarCupon(client, b.cupon, baseCupon, true, { cliente_id: clienteId, telefono }, pago);
      if (cupon && cupon.error) { await client.query('ROLLBACK'); return res.status(400).json({ error: cupon.error }); }
    }
    // Halloween: varios códigos de la calabaza juntos (hasta el tope, solo con transferencia o efectivo al retirar)
    let hwJunta = null;
    if (cupon && Array.isArray(b.cupones_hw) && b.cupones_hw.length) {
      const j = await juntarCuponesHw(client, [cupon.codigo, ...b.cupones_hw], baseCupon, true, { cliente_id: clienteId, telefono }, pago, tienda.halloweenDe(c));
      if (j.error) { await client.query('ROLLBACK'); return res.status(400).json({ error: j.error }); }
      for (const x of j.extras) await client.query('UPDATE cupones SET usos = COALESCE(usos, 0) + 1 WHERE codigo = $1', [x.codigo]);
      cupon.valor = j.pct; cupon.descuento = j.descuento; hwJunta = j;
    }
    if (cupon) await client.query('UPDATE cupones SET usos = COALESCE(usos, 0) + 1 WHERE codigo = $1', [cupon.codigo]);
    const descuento = cupon ? cupon.descuento : 0;
    // Regalo de amiga (primera compra; no se suma a un cupon)
    let amiga = null, descAmiga = 0;
    if (b.amiga && !cupon) {
      amiga = await tienda.amigaParaUsar(client, c, b.amiga, telefono, clienteId);
      if (amiga && amiga.error) amiga = null;
      else if (amiga) descAmiga = Math.round(baseCupon * amiga.pct / 100);
    }
    // Gift card: si cubre todo, no hace falta otra forma de pago (ni corre su descuento)
    let gc = null, gcUsa = 0;
    if (b.giftcard) {
      gc = await giftCardParaUsar(client, b.giftcard, true);
      if (!gc || gc.error) { await client.query('ROLLBACK'); gcFallo('gc:' + ip); return res.status(400).json({ error: (gc && gc.error) || 'Revisá el código de la gift card' }); }
      if (gc.saldo >= subtotal - descCombo - descuento - descAmiga + costoEnvio) pago = 'giftcard';
    }
    // Descuento por la forma de pago elegida (sobre los productos, despues del cupon; no sobre el envio)
    // Promociones de Lumiere marcadas para la tienda: esos productos llevan la promo en lugar del descuento por forma de pago
    // Las promos de un solo local valen solo para los pedidos de ese local
    const promo = tienda.descuentoPromos(promosPedido, lineas, combo.enCombos, pago, [...await tienda.packsPromos(client), ...tienda.packsDe(c)], (await tienda.crossTienda(client)).filter(x => !x.local || x.local === Number(localId)));
    const descPromo = promo.descuento;
    // Los combos de un evento (Cyber) ya tienen su precio por forma de pago: no suman el descuento general
    const montoSinPago = combo.combos.filter(x => x.sin_pago).reduce((t, x) => t + (x.monto || 0), 0)
      // La oferta del día tampoco suma el descuento general por forma de pago (no es acumulable con otras ofertas)
      + lineas.filter(l => l.dia && !l.acumulable).reduce((t, l) => t + l.precio * l.cantidad, 0);
    // Si se configuró que no se sume a un cupón (o al regalo de amiga), con cupón no hay descuento por forma de pago
    const sinDescPago = c.descuento_pago_con_cupon === false && (!!cupon || descAmiga > 0);
    const dp = sinDescPago ? { descuento: 0, pct: 0, pctKits: 0 } : tienda.descuentoPagoTotal(c, pago, Math.max(0, subtotal - descCombo - descuento - descAmiga - promo.monto - montoSinPago), combo.combos.filter(x => !x.sin_pago).reduce((t, x) => t + (x.monto || 0), 0));
    const pctPago = dp.pctKits && !dp.pct ? dp.pctKits : dp.pct;
    // Oferta del día acumulable: además de su precio, lleva el % general de la forma de pago (sobre el precio de lista, sin pasarse del precio de oferta)
    const extraDia = sinDescPago ? 0 : Math.round(lineas.filter(l => l.dia && l.acumulable).reduce((t, l) => t + Math.min(l.precio * l.cantidad, l.precio_lista * l.cantidad * (tienda.descuentosPagoDe(c)[pago] || 0) / 100), 0));
    // Juntando códigos de Halloween, el descuento por forma de pago también entra en el tope
    const descuentoPago = hwJunta ? Math.min(dp.descuento + extraDia, Math.max(0, Math.round((subtotal - descCombo) * hwJunta.tope / 100 - descuento))) : dp.descuento + extraDia;
    let total = Math.round((subtotal - descCombo - descuento - descAmiga - descPromo - descuentoPago + costoEnvio) * 100) / 100;
    // Gift card: paga lo que alcance (se descuenta ahora; si el pedido se cancela, vuelve)
    if (gc) {
      gcUsa = Math.round(Math.min(gc.saldo, total) * 100) / 100;
      total = Math.round((total - gcUsa) * 100) / 100;
    }
    if (total <= 0 && gc) pago = 'giftcard';
    // Con productos en preventa se paga solo con Mercado Pago o transferencia (o todo con gift card)
    if (lineas.some(l => l.preventa) && !['mp', 'transferencia', 'giftcard'].includes(pago)) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Los pedidos con productos en preventa se pagan con Mercado Pago o transferencia. Elegí una de las dos para seguir.' }); }
    else if (pago === 'giftcard') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'La gift card no alcanza: elegí cómo pagás el resto (' + '$' + Math.round(total).toLocaleString('es-AR') + ')' }); }
    const codigo = crypto.randomBytes(4).toString('hex').toUpperCase();
    const estado = pago === 'retiro' || pago === 'giftcard' ? 'confirmado' : 'pendiente_pago';
    const horas = pago === 'mp' || pago === 'gocuotas' ? tienda.horasPagoOnline(c) : Math.min(168, Math.max(1, parseInt(c.horas_reserva) || 24));
    // Con preventa, "paga al retirar" no vence hasta que llega (se renueva al marcar "Llegó la preventa")
    const conPreventa = lineas.some(l => l.preventa);
    pedido = (await client.query(`INSERT INTO tienda_pedidos (codigo, cliente_id, nombre, telefono, email, entrega, local_id, direccion, zona, costo_envio, pago, subtotal, total, nota, estado, vence_en, cupon, cupon_tipo, cupon_valor, descuento)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, CASE WHEN $15 = 'pendiente_pago' OR ($11 = 'retiro' AND NOT $21::boolean) THEN NOW() + ($16 || ' hours')::interval ELSE NULL END, $17, $18, $19, $20) RETURNING *`,
      [codigo, clienteId, nombre, telefono, email, entrega, localId, direccion, zona, costoEnvio, pago, subtotal, total, String(b.nota || '').trim().slice(0, 500) || null, estado, String(horas),
       cupon ? cupon.codigo : null, cupon ? cupon.tipo : null, cupon ? cupon.valor : null, descuento, conPreventa])).rows[0];
    if (descuentoPago) await client.query('UPDATE tienda_pedidos SET descuento_pago = $1, descuento_pago_pct = $2 WHERE id = $3', [descuentoPago, pctPago, pedido.id]);
    if (descPromo) await client.query('UPDATE tienda_pedidos SET descuento_promo = $1, promos = $2 WHERE id = $3', [descPromo, promo.nombres.join(', ').slice(0, 300), pedido.id]);
    if (hwJunta) await client.query('UPDATE tienda_pedidos SET cupones_extra = $1, cupon_efectivo = TRUE WHERE id = $2', [hwJunta.extras.map(x => x.codigo), pedido.id]);
    // Cupón de contado u oferta "con Mercado Pago en 1 pago" (Black Friday): Mercado Pago no ofrece cuotas
    const promoUnPago = pago === 'mp' && promosPedido.some(x => x.pago === 'mp' && (promo.nombres || []).includes(x.nombre));
    if ((cupon && cupon.solo_contado) || promoUnPago) { await client.query('UPDATE tienda_pedidos SET cupon_contado = TRUE WHERE id = $1', [pedido.id]); pedido.cupon_contado = true; }
    if (amiga && descAmiga) await client.query('UPDATE tienda_pedidos SET amiga_de = $1, descuento_amiga = $2 WHERE id = $3', [amiga.referente_id, descAmiga, pedido.id]);
    // Hoy es dia de puntos extra (ej. domingo): el pedido queda con el x2 / x3 prometido
    const multHoy = tienda.multPuntosHoy(c);
    if (multHoy) await client.query('UPDATE tienda_pedidos SET puntos_mult = $1 WHERE id = $2', [multHoy, pedido.id]);
    // Retiro express: si ahora se puede prometer y no hay preventa, el pedido guarda los minutos
    const kx = tienda.expressDe(c);
    if (entrega === 'retiro' && !conPreventa && b.express !== false && tienda.expressAbierto(kx, localId)) await client.query('UPDATE tienda_pedidos SET express_min = $1 WHERE id = $2', [kx.minutos, pedido.id]);
    // Muestra gratis elegida (solo si la compra llega al monto y es una de la lista)
    const mu = tienda.muestrasDe(c);
    const opMu = mu.activo && b.muestra && subtotal >= mu.desde ? mu.opciones.find(o => o.nombre === String(b.muestra)) : null;
    if (opMu && tienda.localesMuestra(mu, opMu).includes(Number(localId)) && await tienda.moverEnvase(client, localId, -1)) await client.query('UPDATE tienda_pedidos SET muestra = $1 WHERE id = $2', [opMu.nombre, pedido.id]);
    // Calendario de Adviento: si la sorpresa de hoy es un regalo con la compra (y llega al mínimo), queda anotado para el vendedor
    const advR = tienda.advientoDe(c), advD = tienda.advientoHoy(advR), regHoy = advR.activo && advD >= 1 && advD <= 25 ? advR.dias[advD - 1] : null;
    if (tienda.advientoTieneRegalo(regHoy) && subtotal >= (regHoy.tipo === 'regalo' ? regHoy.minimo : 0)) await client.query('UPDATE tienda_pedidos SET adviento_regalo = $1 WHERE id = $2', ['Día ' + advD + ': ' + regHoy.regalo, pedido.id]);
    // Halloween: si ganó "regalo con tu compra" en la calabaza (y todavía no lo usó), va en este pedido (hasta que termina Halloween)
    const hwR = tienda.halloweenDe(c);
    if (clienteId && tienda.halloweenVigente(hwR)) {
      const g = (await client.query(`UPDATE tienda_halloween SET pedido_id = $1 WHERE id = (SELECT id FROM tienda_halloween WHERE cliente_id = $2 AND temporada = $3 AND tipo = 'regalo' AND pedido_id IS NULL AND valor <= $4 ORDER BY id LIMIT 1) RETURNING regalo, texto`,
        [pedido.id, clienteId, temporadaHw(hwR), subtotal]).catch(() => ({ rows: [] }))).rows[0];
      if (g) await client.query('UPDATE tienda_pedidos SET hw_regalo = $1 WHERE id = $2', [g.regalo || g.texto, pedido.id]);
    }
    if (combo.combos.length) await client.query('UPDATE tienda_pedidos SET descuento_combo = $1, combos = $2 WHERE id = $3', [descCombo, combo.combos.map(x => x.nombre + (x.veces > 1 ? ' x' + x.veces : '')).join(', '), pedido.id]);
    if (gc && gcUsa > 0) {
      const nuevo = Math.round((gc.saldo - gcUsa) * 100) / 100;
      await client.query(`UPDATE gift_cards SET saldo = $1, estado = $2 WHERE id = $3`, [nuevo, nuevo <= 0 ? 'agotada' : 'activa', gc.id]);
      const mov = (await client.query(`INSERT INTO gift_card_movimientos (gift_card_id, tipo, importe, saldo_resultante) VALUES ($1, 'canje', $2, $3) RETURNING id`, [gc.id, gcUsa, nuevo])).rows[0];
      await client.query(`UPDATE tienda_pedidos SET gc_usado_id = $1, gc_usado_codigo = $2, gc_usado_monto = $3, gc_mov_id = $4,
        pagado = CASE WHEN pago = 'giftcard' THEN TRUE ELSE pagado END, pagado_en = CASE WHEN pago = 'giftcard' THEN NOW() ELSE pagado_en END,
        vence_en = CASE WHEN pago = 'giftcard' THEN NULL ELSE vence_en END WHERE id = $5`, [gc.id, gc.codigo, gcUsa, mov.id, pedido.id]);
    }
    for (const l of lineas) {
      await client.query('INSERT INTO tienda_pedido_items (pedido_id, producto_id, variante_id, nombre, variante_valor, cantidad, precio, preventa) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [pedido.id, l.producto_id, l.variante_id, l.nombre, l.variante_valor, l.cantidad, l.precio, !!l.preventa]);
    }
    if (cupon) await cuponesLib.registrarUso(client, cupon._cupon, { cliente_id: clienteId, telefono }, { pedido_id: pedido.id });
    for (const x of (hwJunta ? hwJunta.extras : [])) await cuponesLib.registrarUso(client, x._cupon, { cliente_id: clienteId, telefono }, { pedido_id: pedido.id });
    await tienda.moverStock(client, pedido, -1);
    await tienda.reservarPreventa(client, pedido, +1);
    if (clienteId) await client.query('DELETE FROM tienda_carritos WHERE cliente_id = $1', [clienteId]);
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[tienda publica] pedido:', e.message);
    return res.status(500).json({ error: 'No se pudo hacer el pedido. Probá de nuevo.' });
  } finally { client.release(); }

  let link = null;
  try { link = await linkDePago(req, c, pedido, { nombre, email, telefono }, b.volver_a, 'Pedido ' + pedido.codigo + ' · ' + (c.titulo || 'Tienda'), 'Compra en la tienda web'); }
  catch (e) { return res.status(502).json({ error: e.message }); }
  res.status(201).json({ codigo: pedido.codigo, total: num(pedido.total), estado: pedido.estado, link_pago: link });
});

// Link de pago online de un pedido (Mercado Pago o GoCuotas). Si no se puede crear, cancela el pedido y tira el error.
async function linkDePago(req, c, pedido, { nombre, email, telefono }, volverA, titulo, descripcion) {
  const origen = String(volverA || '').startsWith('http') ? String(volverA).split('?')[0].split('#')[0] : null;
  if (pedido.pago === 'mp') {
    try {
      const tok = await ayudaMP.token();
      const volver = origen ? origen + '?tienda=' + encodeURIComponent(req.params.slug) + '&pedido=' + pedido.codigo : null;
      const pref = await ayudaMP.mp(tok, 'POST', '/checkout/preferences', {
        items: [{ id: 'pedido-' + pedido.codigo, title: titulo, description: descripcion, category_id: 'others', quantity: 1, unit_price: num(pedido.total), currency_id: 'ARS' }],
        external_reference: 'tienda-' + pedido.codigo,
        // Cupón "solo contado": en Mercado Pago se paga en 1 cuota
        ...(pedido.cupon_contado ? { payment_methods: { installments: 1 } } : {}),
        payer: { name: nombre, ...(email ? { email } : {}) },
        ...(volver ? { back_urls: { success: volver, pending: volver, failure: volver }, auto_return: 'approved' } : {}),
        // El link de pago dura lo mismo que el pedido
        expires: true, expiration_date_to: new Date(pedido.vence_en ? new Date(pedido.vence_en).getTime() : Date.now() + tienda.horasPagoOnline(c) * 3600 * 1000).toISOString().replace('Z', '-00:00'),
      });
      await pool.query('UPDATE tienda_pedidos SET mp_link = $1 WHERE id = $2', [pref.init_point, pedido.id]);
      return pref.init_point;
    } catch (e) {
      console.error('[tienda publica] mp:', e.message);
      await tienda.cancelar(pedido.id, 'No se pudo crear el pago en Mercado Pago').catch(() => {});
      throw new Error('No se pudo abrir el pago con Mercado Pago. Probá con otra forma de pago.');
    }
  }
  // GoCuotas: cobro en cuotas con debito (vuelve a la tienda; el resultado llega por el webhook firmado)
  if (pedido.pago === 'gocuotas') {
    try {
      const volver = (origen || (req.protocol + '://' + req.get('host') + '/')) + '?tienda=' + encodeURIComponent(req.params.slug) + '&pedido=' + pedido.codigo;
      const yo = (req.headers['x-forwarded-proto'] || req.protocol) + '://' + req.get('host');
      const link = await gocuotas.crearCheckout({ total: num(pedido.total), codigo: pedido.codigo, urlOk: volver, urlFalla: volver + '&gc=no',
        webhook: yo + '/api/tienda-publica/' + encodeURIComponent(req.params.slug) + '/gocuotas/aviso/' + pedido.codigo + '/' + gocuotas.firma(pedido.codigo), email, telefono });
      await pool.query('UPDATE tienda_pedidos SET mp_link = $1 WHERE id = $2', [link, pedido.id]);
      return link;
    } catch (e) {
      console.error('[tienda publica] gocuotas:', e.message);
      await tienda.cancelar(pedido.id, 'No se pudo crear el pago en GoCuotas').catch(() => {});
      throw new Error('No se pudo abrir el pago con GoCuotas. Probá con otra forma de pago.');
    }
  }
  return null;
}

// Abrir una gift card online (link que llega por WhatsApp). Sin la firma no se ve nada; no muestra telefonos ni DNI.
router.get('/:slug/regalo/:codigo/:firma', async (req, res) => {
  try {
    const codigo = String(req.params.codigo || '').toUpperCase().slice(0, 30);
    if (!tienda.firmaRegaloOk(codigo, req.params.firma)) return res.status(404).json({ error: 'No encontramos este regalo. Revisá el link.' });
    await tienda.asegurar();
    const g = (await pool.query(`SELECT g.codigo, g.monto_inicial, g.saldo, g.beneficiario_nombre, g.comprador_nombre, g.estado, COALESCE(g.anulada, FALSE) AS anulada, g.mensaje, g.diseno, g.creado_en, l.nombre AS local
      FROM gift_cards g LEFT JOIN locales l ON l.id = g.local_id WHERE UPPER(g.codigo) = $1`, [codigo])).rows[0];
    if (!g) return res.status(404).json({ error: 'No encontramos este regalo. Revisá el link.' });
    res.json({ codigo: g.codigo, monto: num(g.monto_inicial), saldo: num(g.saldo), para: g.beneficiario_nombre, de: String(g.comprador_nombre || '').trim().split(/\s+/)[0] || null,
      mensaje: g.mensaje || null, diseno: g.diseno || null, estado: g.anulada ? 'anulada' : g.estado, local: g.local || null, creado_en: g.creado_en });
  } catch (e) { res.status(500).json({ error: 'No se pudo abrir el regalo' }); }
});

// Comprar una gift card online (sector "¿Querés hacer un regalo?"). Es un pedido sin productos: cuando se
// acredita el pago se emite la gift card en Lumiere (Gift Cards del Punto de Venta) y se ve el codigo para regalarla.
router.post('/:slug/giftcards', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip;
  if (demasiados(ip)) return res.status(429).json({ error: 'Hiciste muchos pedidos seguidos. Esperá unos minutos o escribinos por WhatsApp.' });
  const c = req.tienda;
  const r = tienda.regalosDe(c);
  if (!r.activo || !r.giftcards) return res.status(400).json({ error: 'Las gift cards online no están disponibles' });
  const b = req.body || {};
  const monto = Math.round(Number(b.monto));
  if (!(r.montos.includes(monto) || (r.libre && monto >= r.minimo && monto <= r.maximo))) {
    return res.status(400).json({ error: r.libre ? 'El monto tiene que ser entre $' + r.minimo.toLocaleString('es-AR') + ' y $' + r.maximo.toLocaleString('es-AR') : 'Elegí uno de los montos' });
  }
  const para = String(b.para || '').trim().slice(0, 80);
  if (para.length < 2) return res.status(400).json({ error: 'Escribí para quién es la gift card' });
  const paraTel = String(b.para_telefono || '').replace(/[^0-9]/g, '').slice(0, 20) || null;
  const mensaje = String(b.mensaje || '').trim().slice(0, 300) || null;
  const nombre = String(b.nombre || '').trim().slice(0, 120);
  const telefono = String(b.telefono || '').trim().slice(0, 40);
  const email = String(b.email || '').trim().slice(0, 120) || null;
  if (nombre.length < 2) return res.status(400).json({ error: 'Escribí tu nombre' });
  if (telefono.replace(/[^0-9]/g, '').length < 8) return res.status(400).json({ error: 'Escribí tu WhatsApp (con código de área) para avisarte' });
  const pago = ['mp', 'transferencia', 'gocuotas'].includes(b.pago) ? b.pago : null;
  if (!pago || (pago === 'gocuotas' && !(c.pago_gocuotas && await gocuotas.conectado())) || (pago === 'mp' && !(c.pago_mp && await mpDisponible())) || (pago === 'transferencia' && !c.pago_transferencia)) return res.status(400).json({ error: 'Elegí cómo vas a pagar' });
  if (pago === 'gocuotas' && num(c.gocuotas_minimo) > 0 && monto < num(c.gocuotas_minimo)) return res.status(400).json({ error: 'GoCuotas está disponible en compras desde $' + Math.round(num(c.gocuotas_minimo)).toLocaleString('es-AR') + '. Elegí otra forma de pago.' });
  // Local donde se va a usar (su caja recibe la venta de la gift card)
  const locales = (await pool.query('SELECT id FROM locales WHERE COALESCE(activo, TRUE) ORDER BY id').catch(() => ({ rows: [{ id: 1 }] }))).rows.map(x => x.id);
  const localId = locales.includes(Number(b.local_id)) ? Number(b.local_id) : (locales[0] || 1);
  let pedido;
  try {
    const clienteId = clienteDeToken(req) || await clienteDe(pool, nombre, telefono, email);
    const codigo = crypto.randomBytes(4).toString('hex').toUpperCase();
    const horas = pago === 'transferencia' ? Math.min(168, Math.max(1, parseInt(c.horas_reserva) || 24)) : tienda.horasPagoOnline(c);
    pedido = (await pool.query(`INSERT INTO tienda_pedidos (codigo, cliente_id, nombre, telefono, email, entrega, local_id, pago, subtotal, total, estado, stock_apartado, vence_en, tipo, gc_para, gc_para_tel, gc_mensaje, gc_diseno)
      VALUES ($1, $2, $3, $4, $5, 'giftcard', $6, $7, $8, $8, 'pendiente_pago', FALSE, NOW() + ($9 || ' hours')::interval, 'giftcard', $10, $11, $12, $13) RETURNING *`,
      [codigo, clienteId, nombre, telefono, email, localId, pago, monto, String(horas), para, paraTel, mensaje, tienda.GC_DISENOS.includes(b.diseno) ? b.diseno : null])).rows[0];
  } catch (e) {
    console.error('[tienda publica] gift card:', e.message);
    return res.status(500).json({ error: 'No se pudo hacer el pedido. Probá de nuevo.' });
  }
  let link = null;
  try { link = await linkDePago(req, c, pedido, { nombre, email, telefono }, b.volver_a, 'Gift card $' + monto.toLocaleString('es-AR') + ' · ' + (c.titulo || 'Tienda'), 'Gift card para ' + para); }
  catch (e) { return res.status(502).json({ error: e.message }); }
  res.status(201).json({ codigo: pedido.codigo, total: monto, estado: pedido.estado, link_pago: link });
});

// ── Rifa ───────────────────────────────────────────────────────────────────────────────────
router.get('/:slug/rifa', async (req, res) => {
  try { res.json(await rifas.publica(await rifas.rifaVisible())); }
  catch (e) { console.error('[tienda publica] rifa:', e.message); res.json(null); }
});

// Comprar numeros: queda un pedido de la tienda (tipo 'rifa') que se paga como cualquier otro.
// Si el pago no llega a tiempo, el pedido se cancela solo y los numeros vuelven a estar libres.
router.post('/:slug/rifa/comprar', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip;
  if (demasiados(ip)) return res.status(429).json({ error: 'Hiciste muchos pedidos seguidos. Esperá unos minutos o escribinos por WhatsApp.' });
  const c = req.tienda, b = req.body || {};
  const nombre = String(b.nombre || '').trim().slice(0, 120);
  const telefono = String(b.telefono || '').trim().slice(0, 40);
  const email = String(b.email || '').trim().slice(0, 120) || null;
  if (nombre.length < 2) return res.status(400).json({ error: 'Escribí tu nombre y apellido' });
  if (telefono.replace(/[^0-9]/g, '').length < 8) return res.status(400).json({ error: 'Escribí tu WhatsApp (con código de área): por ahí te avisamos si ganás' });
  await rifas.asegurar();
  const rfPago = (await pool.query('SELECT acepta_mp FROM tienda_rifas WHERE id = $1', [parseInt(b.rifa_id) || 0])).rows[0];
  const pago = ['mp', 'transferencia'].includes(b.pago) ? b.pago : null;
  if (!pago || (pago === 'mp' && !(rfPago && rfPago.acepta_mp && c.pago_mp && await mpDisponible())) || (pago === 'transferencia' && !c.pago_transferencia)) return res.status(400).json({ error: pago === 'mp' ? 'Los números se pagan por transferencia' : 'Elegí cómo vas a pagar' });
  const client = await pool.connect();
  let pedido, reserva;
  try {
    await client.query('BEGIN');
    const clienteId = clienteDeToken(req) || await clienteDe(client, nombre, telefono, email);
    reserva = await rifas.reservar(client, { rifaId: parseInt(b.rifa_id), numeros: b.numeros, telefono, clienteId });
    const locales = (await client.query('SELECT id FROM locales WHERE COALESCE(activo, TRUE) ORDER BY id').catch(() => ({ rows: [{ id: 1 }] }))).rows.map(x => x.id);
    const localId = locales.includes(Number(b.local_id)) ? Number(b.local_id) : (locales[0] || 1);
    const codigo = crypto.randomBytes(4).toString('hex').toUpperCase();
    const horas = pago === 'transferencia' ? Math.min(48, Math.max(1, parseInt(c.horas_reserva) || 24)) : tienda.horasPagoOnline(c);
    pedido = (await client.query(`INSERT INTO tienda_pedidos (codigo, cliente_id, nombre, telefono, email, entrega, local_id, pago, subtotal, total, estado, stock_apartado, vence_en, tipo, rifa_id, nota)
      VALUES ($1, $2, $3, $4, $5, 'rifa', $6, $7, $8, $8, 'pendiente_pago', FALSE, NOW() + ($9 || ' hours')::interval, 'rifa', $10, $11) RETURNING *`,
      [codigo, clienteId, nombre, telefono, email, localId, pago, reserva.total, String(horas), reserva.rifa.id, '🎟️ Rifa: números ' + reserva.lista.join(', ')])).rows[0];
    for (const n of reserva.lista) await client.query('INSERT INTO tienda_rifa_numeros (rifa_id, numero, pedido_id) VALUES ($1, $2, $3)', [reserva.rifa.id, n, pedido.id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.st) return res.status(e.st).json({ error: e.message, tomados: e.tomados || undefined });
    // Dos compras del mismo numero al mismo tiempo: la segunda choca con la clave de la tabla
    if (e.code === '23505') return res.status(409).json({ error: 'Alguien compró ese número recién: elegí otro' });
    console.error('[tienda publica] rifa comprar:', e.message);
    return res.status(500).json({ error: 'No se pudo hacer la compra. Probá de nuevo.' });
  } finally { client.release(); }
  let link = null;
  try { link = await linkDePago(req, c, pedido, { nombre, email, telefono }, b.volver_a, reserva.rifa.titulo + ' · números ' + reserva.lista.join(', '), 'Números ' + reserva.lista.join(', ')); }
  catch (e) { return res.status(502).json({ error: e.message }); }
  res.status(201).json({ codigo: pedido.codigo, total: reserva.total, numeros: reserva.lista, estado: pedido.estado, link_pago: link });
});

// Aviso de GoCuotas con el resultado del pago (POST al webhook firmado de cada pedido).
// Solo se acepta con la firma del pedido y si el monto coincide con el total.
router.post('/:slug/gocuotas/aviso/:codigo/:firma', express.urlencoded({ extended: false }), async (req, res) => {
  try {
    const codigo = String(req.params.codigo || '').toUpperCase();
    if (!gocuotas.firmaOk(codigo, req.params.firma)) return res.status(403).json({ error: 'firma' });
    const b = req.body || {};
    const p = (await pool.query('SELECT * FROM tienda_pedidos WHERE codigo = $1', [codigo])).rows[0];
    if (!p || p.pago !== 'gocuotas') return res.json({ ok: true });
    const estado = String(b.status || '').toLowerCase();
    const monto = Number(b.amount_in_cents);
    // Rechazado por GoCuotas: queda anotado (el cliente puede pagar de otra forma si le escriben)
    if (!p.pagado && ['denied', 'rejected', 'declined', 'cancelled', 'canceled', 'failed', 'expired'].includes(estado)) {
      await pool.query(`UPDATE tienda_pedidos SET pago_rechazo = $1, pago_rechazo_en = NOW() WHERE id = $2 AND NOT pagado`, ['gc:' + estado, p.id]);
      return res.json({ ok: true });
    }
    if (estado !== 'approved' || p.pagado) return res.json({ ok: true });
    if (Number.isFinite(monto) && Math.abs(monto - Math.round(num(p.total) * 100)) > 1) { console.error('[gocuotas] monto distinto en', codigo, monto); return res.json({ ok: true }); }
    const ref = String(b.order_id || '').slice(0, 80) || null, cuotas = parseInt(b.number_of_installments) || null;
    // Se confirma con GoCuotas: si la orden existe y no figura aprobada (o es de otro pedido), no se marca pagado
    if (ref) {
      const o = await gocuotas.orden(ref);
      const ord = o && (o.order || o.data || o);
      if (ord && ord.status && (String(ord.status).toLowerCase() !== 'approved' || (ord.order_reference_id && ord.order_reference_id !== 'tienda-' + codigo))) {
        console.error('[gocuotas] aviso no coincide con la orden', codigo, ord.status, ord.order_reference_id); return res.json({ ok: true });
      }
    }
    if (p.estado === 'cancelado') {
      await pool.query(`UPDATE tienda_pedidos SET pagado = TRUE, pagado_en = COALESCE(pagado_en, NOW()), pago_ref = $1, motivo = 'Pagó con GoCuotas después de cancelarse: devolvele la plata o registrá la venta', actualizado_en = NOW() WHERE id = $2`, [ref, p.id]);
    } else {
      await pool.query(`UPDATE tienda_pedidos SET pagado = TRUE, pagado_en = COALESCE(pagado_en, NOW()), pago_ref = $1, estado = CASE WHEN estado = 'pendiente_pago' THEN 'confirmado' ELSE estado END,
        vence_en = NULL, nota = CASE WHEN $3::int IS NULL THEN nota ELSE TRIM(COALESCE(nota, '') || ' [GoCuotas: ' || $3::int || ' cuotas]') END, actualizado_en = NOW() WHERE id = $2`, [ref, p.id, cuotas]);
      if (p.tipo === 'giftcard') await tienda.emitirGiftCard(p.id);
      if (p.tipo === 'rifa') await rifas.alPagar(p.id);
    }
    res.json({ ok: true });
  } catch (e) { console.error('[gocuotas] aviso:', e.message); res.status(500).json({ error: 'No se pudo procesar' }); }
});

// Estado del pedido (si pago con Mercado Pago y todavia no se confirmo, se pregunta)
router.get('/:slug/pedidos/:codigo', async (req, res) => {
  try {
    let p = (await pool.query('SELECT * FROM tienda_pedidos WHERE codigo = $1', [String(req.params.codigo || '').toUpperCase()])).rows[0];
    if (!p) return res.status(404).json({ error: 'No encontramos ese pedido' });
    if (p.pago === 'mp' && !p.pagado && p.estado === 'pendiente_pago') p = await tienda.revisarPagoMP(p, true);
    if (p.tipo === 'giftcard' && p.pagado && !p.gc_codigo && p.estado !== 'cancelado') p = (await tienda.emitirGiftCard(p.id)) || p;
    if (p.tipo === 'rifa' && p.pagado && p.estado !== 'entregado' && p.estado !== 'cancelado') { await rifas.alPagar(p.id); p = (await pool.query('SELECT * FROM tienda_pedidos WHERE id = $1', [p.id])).rows[0]; }
    let rifaPed = null;
    if (p.tipo === 'rifa') {
      await rifas.asegurar();
      const rf = (await pool.query('SELECT id, titulo, premio, producto_id, sorteo_en, estado, ganador_numero FROM tienda_rifas WHERE id = $1', [p.rifa_id])).rows[0];
      const nums = (await pool.query('SELECT numero FROM tienda_rifa_numeros WHERE pedido_id = $1 ORDER BY numero', [p.id])).rows.map(x => x.numero);
      rifaPed = rf ? { titulo: rf.titulo, premio: rf.premio, foto: rf.producto_id, sorteo_en: rf.sorteo_en, estado: rf.estado, ganador_numero: rf.ganador_numero, numeros: nums.length ? nums : (String(p.nota || '').match(/\d+/g) || []).map(Number) } : null;
    }
    const items = (await pool.query('SELECT producto_id, variante_id, nombre, variante_valor, cantidad, precio, preventa FROM tienda_pedido_items WHERE pedido_id = $1 ORDER BY id', [p.id])).rows.map(i => ({ ...i, precio: num(i.precio) }));
    const loc = p.entrega === 'retiro' ? (await pool.query('SELECT nombre, direccion FROM locales WHERE id = $1', [p.local_id]).catch(() => ({ rows: [] }))).rows[0] : null;
    res.json({
      ruleta: await estadoRuleta(req.tienda, p),
      codigo: p.codigo, numero: p.numero || null, estado: p.estado, pagado: p.pagado, pago: p.pago, entrega: p.entrega, local_id: p.local_id || 1, local: loc || null, direccion: p.direccion, zona: p.zona,
      subtotal: num(p.subtotal), costo_envio: num(p.costo_envio), descuento: num(p.descuento), descuento_amiga: num(p.descuento_amiga), descuento_combo: num(p.descuento_combo), combos: p.combos || null, muestra: p.muestra || null, adviento_regalo: p.adviento_regalo || null, hw_regalo: p.hw_regalo || null, express_min: p.express_min || null, listo_express: tienda.listoExpress(p), descuento_pago: num(p.descuento_pago), descuento_pago_pct: p.descuento_pago_pct === null ? null : num(p.descuento_pago_pct), cupon: p.cupon || null, total: num(p.total), items, link_pago: p.estado === 'pendiente_pago' ? p.mp_link : null,
      pago_rechazado: !p.pagado && !!p.pago_rechazo, vence_en: p.vence_en, transferencia: p.pago === 'transferencia' && !p.pagado ? (req.tienda.transferencia_datos || '') : null, creado_en: p.creado_en,
      gc_usado: num(p.gc_usado_monto) > 0 ? { codigo: p.gc_usado_codigo, monto: num(p.gc_usado_monto) } : null,
      rifa: rifaPed,
      giftcard: p.tipo === 'giftcard' ? { para: p.gc_para, mensaje: p.gc_mensaje, diseno: p.gc_diseno || null, para_telefono: p.gc_para_tel, codigo: p.gc_codigo || null, firma: p.gc_codigo ? tienda.firmaRegalo(p.gc_codigo) : null, monto: num(p.total), de: p.nombre } : null,
    });
  } catch (e) { res.status(500).json({ error: 'No se pudo consultar el pedido' }); }
});

// "Pagalo con otro medio": si el pago online no salió, el cliente elige otro medio de la tienda. El pedido sin pagar se
// cancela (vuelve el stock y el uso del cupón) y la tienda le arma el carrito de nuevo con los mismos productos, así
// el total y las reglas de cada medio (descuentos, mínimo de GoCuotas, ofertas) se calculan como en cualquier compra.
router.post('/:slug/pedidos/:codigo/otro-pago', async (req, res) => {
  try {
    let p = (await pool.query('SELECT * FROM tienda_pedidos WHERE codigo = $1', [String(req.params.codigo || '').toUpperCase()])).rows[0];
    if (!p) return res.status(404).json({ error: 'No encontramos ese pedido' });
    if (p.tipo === 'giftcard' || p.tipo === 'rifa') return res.status(400).json({ error: p.tipo === 'rifa' ? 'Para pagar tus números de otra forma, escribinos por WhatsApp' : 'Para la gift card, escribinos y te ayudamos' });
    if (p.pago === 'mp' && !p.pagado && p.estado === 'pendiente_pago') p = await tienda.revisarPagoMP(p, true);
    if (p.pagado) return res.status(400).json({ error: 'Este pedido ya está pagado 🎉' });
    if (p.estado !== 'pendiente_pago' || !['mp', 'gocuotas', 'transferencia'].includes(p.pago)) return res.status(400).json({ error: 'Este pedido ya no se puede cambiar' });
    const items = (await pool.query('SELECT producto_id, variante_id, nombre, cantidad, preventa FROM tienda_pedido_items WHERE pedido_id = $1 ORDER BY id', [p.id])).rows;
    await tienda.cancelar(p.id, 'El cliente eligió pagar con otro medio (rehizo la compra)');
    res.json({ ok: true, items: items.map(i => ({ producto_id: i.producto_id, variante_id: i.variante_id, nombre: i.nombre, cantidad: i.cantidad, preventa: !!i.preventa })), cupon: p.cupon || null });
  } catch (e) { console.error('[tienda] otro pago:', e.message); res.status(500).json({ error: 'No se pudo cambiar la forma de pago' }); }
});

// ===================== Ruleta de premios =====================
// Se gira una vez por pedido, si la compra (productos menos descuento) llega al minimo y el pedido
// sigue en pie. Con Mercado Pago, recien cuando se acredita el pago.
const premioPublico = (x) => ({ id: x.id, texto: x.texto, tipo: x.tipo });
async function estadoRuleta(cfg, p) {
  const hecho = (await pool.query('SELECT premio_id, texto, tipo, valor, cupon FROM tienda_ruleta WHERE pedido_id = $1', [p.id]).catch(() => ({ rows: [] }))).rows[0];
  const r = tienda.ruletaDe(cfg);
  if (hecho) return { premios: r.premios.map(premioPublico), resultado: { id: hecho.premio_id, texto: hecho.texto, tipo: hecho.tipo, valor: num(hecho.valor), cupon: hecho.cupon } };
  if (!r.activo || p.tipo === 'giftcard' || p.estado === 'cancelado' || num(p.subtotal) - num(p.descuento) - num(p.descuento_combo) - num(p.descuento_amiga) < r.minimo) return null;
  if (p.pago === 'mp' && !p.pagado) return { premios: r.premios.map(premioPublico), espera: true, minimo: r.minimo };
  return { premios: r.premios.map(premioPublico), disponible: true, minimo: r.minimo };
}
router.post('/:slug/pedidos/:codigo/ruleta', async (req, res) => {
  const tablasCupon = await cuponesLib.asegurar();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // De a un giro por vez en todo el negocio, asi los topes ("1 cada 100") se respetan aunque giren dos a la vez
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('tienda_ruleta'))`);
    const p = (await client.query('SELECT * FROM tienda_pedidos WHERE codigo = $1 FOR UPDATE', [String(req.params.codigo || '').toUpperCase()])).rows[0];
    if (!p) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'No encontramos ese pedido' }); }
    const ya = (await client.query('SELECT premio_id, texto, tipo, valor, cupon FROM tienda_ruleta WHERE pedido_id = $1', [p.id])).rows[0];
    const r = tienda.ruletaDe(req.tienda);
    if (ya) { await client.query('ROLLBACK'); return res.json({ id: ya.premio_id, texto: ya.texto, tipo: ya.tipo, valor: num(ya.valor), cupon: ya.cupon }); }
    const est = await estadoRuleta(req.tienda, p);
    if (!est || !est.disponible) { await client.query('ROLLBACK'); return res.status(400).json({ error: est && est.espera ? 'Vas a poder girar la ruleta cuando se acredite el pago' : 'Esta compra no tiene ruleta' }); }
    // Topes ("como maximo 1 cada N giros"): cuantos giros hubo desde la ultima vez que salio cada uno
    const bloqueados = [];
    for (const x of r.premios.filter(x => x.cada > 1 && x.chance > 0)) {
      const desde = (await client.query(`SELECT COUNT(*)::int AS n FROM tienda_ruleta WHERE creado_en > COALESCE((SELECT MAX(creado_en) FROM tienda_ruleta WHERE premio_id = $1), '-infinity')`, [x.id])).rows[0].n;
      const salio = (await client.query('SELECT 1 FROM tienda_ruleta WHERE premio_id = $1 LIMIT 1', [x.id])).rows.length;
      if (salio && desde < x.cada - 1) bloqueados.push(x.id);
    }
    const premio = tienda.elegirPremio(r.premios, bloqueados);
    let cupon = null;
    if (premio.tipo === 'cupon') {
      for (let i = 0; i < 5 && !cupon; i++) {
        const cod = 'RULETA-' + crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 5);
        const ok = await client.query(`INSERT INTO cupones (codigo, descripcion, tipo, valor, canal, max_usos, fecha_vencimiento, activo)
          SELECT $1::text, $2::text, '%', $3, 'Ruleta tienda', 1, CURRENT_DATE + 30, FALSE WHERE NOT EXISTS (SELECT 1 FROM cupones WHERE codigo = $1::text) RETURNING codigo`,
          [cod, 'Ruleta de la tienda (pedido ' + p.codigo + '): ' + premio.texto, premio.valor]);
        if (ok.rows.length) cupon = cod;
      }
      if (!cupon) throw new Error('no se pudo crear el cupon');
      // El cupon es solo de quien hizo la compra (su ficha y, por si acaso, su WhatsApp)
      if (tablasCupon) {
        const d = await cuponesLib.duenoPara(client, { cliente_id: p.cliente_id, telefono: p.telefono });
        await client.query('UPDATE cupones SET cliente_id = $1, dueno_dni = $2, dueno_tel = $3 WHERE codigo = $4', [d.cliente_id, d.dueno_dni, d.dueno_tel, cupon]);
      }
    }
    await client.query('INSERT INTO tienda_ruleta (pedido_id, premio_id, texto, tipo, valor, cupon) VALUES ($1, $2, $3, $4, $5, $6)', [p.id, premio.id, premio.texto, premio.tipo, premio.valor, cupon]);
    await client.query('COMMIT');
    res.json({ id: premio.id, texto: premio.texto, tipo: premio.tipo, valor: premio.valor, cupon });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[tienda publica] ruleta:', e.message);
    res.status(500).json({ error: 'No se pudo girar la ruleta. Probá de nuevo.' });
  } finally { client.release(); }
});

// ===================== Mi cuenta (clientas) =====================
// Misma cuenta que el portal de clientes: DNI + contraseña sobre la ficha de Lumiere, asi ven
// sus puntos y premios. La llave (token) dice de que negocio es.
// La cuenta de la tienda queda abierta un año y se renueva sola cada vez que el cliente entra (ver GET /cuenta)
const firmar = (req, id) => jwt.sign({ id, tipo: 'cliente', neg: req.negTienda.id }, process.env.JWT_SECRET, { expiresIn: '365d' });
// "Ver como cliente" (desde Lumiere): llave de 30 minutos marcada vista, que solo deja mirar
function esVista(req) {
  const t = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (!t) return false;
  try { return !!jwt.verify(t, process.env.JWT_SECRET).vista; } catch (e) { return false; }
}
function clienteDeToken(req) {
  const t = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (!t) return null;
  try { const d = jwt.verify(t, process.env.JWT_SECRET); return d.tipo === 'cliente' && d.neg === req.negTienda.id ? d.id : null; } catch (e) { return null; }
}
const conCuenta = (req, res, next) => { const id = clienteDeToken(req); if (!id) return res.status(401).json({ error: 'Volvé a ingresar a tu cuenta', sesion: true }); req.clienteId = id; next(); };

// Restockearme: "todavía tengo" y, si quiere contestar, cuánto le queda (mucho / mitad / poco). Pospone el aviso según la
// respuesta y queda guardado para estimar cuánto dura de verdad cada producto (estadística privada en Lumiere).
router.post('/:slug/cuenta/restock', conCuenta, async (req, res) => {
  try {
    if (esVista(req)) return res.json({ ok: true, vista: true });
    const productoId = parseInt(req.body && req.body.producto_id), dias = Math.min(2000, Math.max(0, parseInt(req.body && req.body.dias) || 0));
    if (!productoId) return res.status(400).json({ error: 'Falta el producto' });
    const queda = ['mucho', 'mitad', 'poco'].includes(req.body && req.body.queda) ? req.body.queda : null;
    // Cuánto falta para que se termine, según lo que contestó (sin respuesta, 2 semanas)
    const posponer = queda === 'mucho' ? Math.max(14, Math.round(dias * 1.5)) : queda === 'mitad' ? Math.max(10, dias) : queda === 'poco' ? Math.max(5, Math.round(dias * 0.25)) : 14;
    await pool.query(`INSERT INTO tienda_restock (cliente_id, producto_id, dias, queda, posponer_hasta) VALUES ($1, $2, $3, $4, NOW() + ($5 || ' days')::interval)`,
      [req.clienteId, productoId, dias, queda, String(posponer)]);
    res.json({ ok: true, hasta: new Date(Date.now() + posponer * 864e5).toISOString() });
  } catch (e) { console.error('[tienda] restock:', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});

const digitos = (x) => cuentas.soloNumeros(x).slice(-8);
// Mismo telefono aunque se escriba con 0, 15 o sin codigo de area: se comparan los ultimos 6 numeros
const mismoTelefono = (a, b) => cuentas.soloNumeros(a).length >= 8 && cuentas.soloNumeros(b).length >= 8 && cuentas.soloNumeros(a).slice(-6) === cuentas.soloNumeros(b).slice(-6);

// ── Halloween: "¿Dulce o truco?" ──────────────────────────────────────────────────────────────
// Una calabaza por cliente (con su cuenta) por temporada, más una extra por cada compra online hecha durante Halloween
// y por cada amiga que crea su cuenta con su link (hasta HW_AMIGAS_MAX). Premios: cupón personal (vale hasta el fin
// de Halloween), puntos, regalo con la compra o "truco".
// En la vista previa (link privado, antes de las fechas) se juega "de mentira": no se guarda ni se da nada.
const temporadaHw = (hw) => 'hw-' + hw.desde.slice(0, 10);
const HW_AMIGAS_MAX = 2;
const premioHw = (r, hw) => ({ id: r.premio_id, texto: r.texto, tipo: r.tipo, valor: num(r.valor), cupon: r.cupon, regalo: r.regalo || null, usado: !!r.pedido_id,
  contado: r.tipo === 'cupon' && !!(hw.premios.find(x => x.id === r.premio_id) || {}).contado, cupon_usado: !!r.cupon_usado });
async function calabazasHw(db, clienteId, hw) {
  const temp = temporadaHw(hw);
  const jugadas = (await db.query(`SELECT th.premio_id, th.texto, th.tipo, th.valor, th.cupon, th.regalo, th.pedido_id, COALESCE(cu.usos, 0) > 0 AS cupon_usado
    FROM tienda_halloween th LEFT JOIN cupones cu ON cu.codigo = th.cupon WHERE th.cliente_id = $1 AND th.temporada = $2 ORDER BY th.id`, [clienteId, temp])).rows;
  const compras = (await db.query(`SELECT COUNT(*)::int AS n FROM tienda_pedidos WHERE cliente_id = $1 AND creado_en >= $2::timestamptz AND estado NOT IN ('cancelado', 'pendiente_pago')`,
    [clienteId, new Date(tienda.msAR(hw.desde)).toISOString()])).rows[0].n;
  const amigas = (await db.query('SELECT COUNT(*)::int AS n FROM tienda_hw_amigas WHERE referente_id = $1 AND temporada = $2', [clienteId, temp])).rows[0].n;
  const total = 1 + compras + Math.min(amigas, HW_AMIGAS_MAX);
  return { jugadas, compras, amigas, amigas_max: HW_AMIGAS_MAX, quedan: Math.max(0, total - jugadas.length) };
}
// Calendario de Adviento con cuenta: álbum de sellos (solo cuenta la ventana de hoy, abierta hoy), premios por constancia
// (puntos al llegar a N sellos) y estrella fugaz (puntos una vez por día)
const advVigente = (c) => { const a = tienda.advientoDe(c), hoy = tienda.advientoHoy(a); return { a, hoy, ok: a.activo && hoy >= 1 && hoy <= 25 }; };
const hoyAR = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
async function advMio(db, clienteId, a) {
  const [s, h, e] = await Promise.all([
    db.query('SELECT dia FROM tienda_adv_sellos WHERE cliente_id = $1 AND anio = $2 ORDER BY dia', [clienteId, a.anio]),
    db.query('SELECT dias, puntos FROM tienda_adv_hitos WHERE cliente_id = $1 AND anio = $2 ORDER BY dias', [clienteId, a.anio]),
    db.query('SELECT 1 FROM tienda_adv_estrellas WHERE cliente_id = $1 AND fecha = $2', [clienteId, hoyAR()]),
  ]);
  return { sellos: s.rows.map(x => x.dia), ganados: h.rows, estrella_hoy: e.rows.length > 0 };
}
// Foto del regalo de un día del calendario (solo de los días que ya se abrieron)
router.get('/:slug/adviento/regalo-foto/:dia', async (req, res) => {
  try {
    const c = req.tienda, a = tienda.advientoDe(c), hoy = tienda.advientoHoy(a), dia = parseInt(req.params.dia);
    const vista = !!a.token && String(req.query.adviento || '') === a.token;
    if (!(dia >= 1 && dia <= 25) || (!vista && (!a.activo || dia > hoy))) return res.status(404).end();
    const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec((a.dias[dia - 1] || {}).regalo_foto || '');
    if (!m) return res.status(404).end();
    res.set('Content-Type', m[1]).set('Cache-Control', 'public, max-age=600').send(Buffer.from(m[2], 'base64'));
  } catch (e) { res.status(500).end(); }
});
router.get('/:slug/adviento/mio', conCuenta, async (req, res) => {
  try { await tienda.asegurar(); const { a } = advVigente(req.tienda); res.json(await advMio(pool, req.clienteId, a)); }
  catch (e) { res.status(500).json({ error: 'No se pudo leer tu álbum' }); }
});
// Sorteos del día del calendario: solo los que la dueña ya confirmó, y solo para las clientas que participaron (compraron ese día
// desde el mínimo) o ganaron. Cada una ve si ganó o no; nunca se muestra quién ganó a las demás.
const DIA_AR_T = (col) => `((${col} AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'America/Argentina/Buenos_Aires')::date`;
router.get('/:slug/adviento/sorteos', conCuenta, async (req, res) => {
  try {
    await tienda.asegurar();
    const a = tienda.advientoDe(req.tienda);
    const filas = (await pool.query('SELECT dia, premio, minimo, ganador FROM adviento_sorteos WHERE anio = $1 AND confirmado_en IS NOT NULL ORDER BY dia', [a.anio]).catch(() => ({ rows: [] }))).rows;
    if (!filas.length) return res.json({ sorteos: [] });
    const cl = (await pool.query('SELECT telefono FROM clientes WHERE id = $1', [req.clienteId])).rows[0] || {};
    const tel = String(cl.telefono || '').replace(/\D/g, '').slice(-8);
    const sorteos = [];
    for (const f of filas) {
      const g = f.ganador || {};
      // Las ganadoras sorteadas antes de guardar el cliente se reconocen por el teléfono
      const gano = g.cliente_id ? Number(g.cliente_id) === Number(req.clienteId) : (!!tel && String(g.telefono || '').replace(/\D/g, '').slice(-8) === tel);
      let participo = gano;
      if (!participo) {
        const fecha = a.anio + '-12-' + String(f.dia).padStart(2, '0'), min = Number(f.minimo) || 0;
        participo = (await pool.query(`SELECT 1 FROM ventas v WHERE v.cliente_id = $1 AND ${DIA_AR_T('v.creado_en')} = $2::date AND COALESCE(v.anulada, FALSE) = FALSE AND COALESCE(v.canal, '') <> 'prueba' AND v.total >= $3 LIMIT 1`, [req.clienteId, fecha, min]).catch(() => ({ rows: [] }))).rows.length > 0;
        if (!participo) participo = (await pool.query(`SELECT 1 FROM tienda_pedidos tp WHERE tp.cliente_id = $1 AND ${DIA_AR_T('tp.creado_en')} = $2::date AND tp.estado <> 'cancelado' AND COALESCE(tp.tipo, '') NOT IN ('giftcard', 'rifa') AND (tp.pagado_en IS NOT NULL OR tp.venta_id IS NOT NULL) AND tp.total >= $3 LIMIT 1`, [req.clienteId, fecha, min]).catch(() => ({ rows: [] }))).rows.length > 0;
      }
      if (participo) sorteos.push({ dia: f.dia, premio: f.premio || '', gano });
    }
    res.json({ sorteos });
  } catch (e) { console.error('[adviento sorteos]', e.message); res.status(500).json({ error: 'No se pudieron leer tus sorteos' }); }
});
router.post('/:slug/adviento/sello', conCuenta, async (req, res) => {
  try {
    await tienda.asegurar();
    const { a, hoy, ok } = advVigente(req.tienda);
    if (!ok || !a.constancia.activo) return res.status(400).json({ error: 'El álbum de sellos no está activo' });
    if (parseInt((req.body || {}).dia) !== hoy) return res.status(400).json({ error: 'Solo se sella la ventana de hoy' });
    const nuevo = (await pool.query('INSERT INTO tienda_adv_sellos (cliente_id, anio, dia) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING dia', [req.clienteId, a.anio, hoy])).rows.length > 0;
    const total = parseInt((await pool.query('SELECT COUNT(*) AS n FROM tienda_adv_sellos WHERE cliente_id = $1 AND anio = $2', [req.clienteId, a.anio])).rows[0].n) || 0;
    const premios = [];
    for (const h of a.constancia.hitos.filter(x => x.dias <= total)) {
      const r = await pool.query('INSERT INTO tienda_adv_hitos (cliente_id, anio, dias, puntos) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING dias', [req.clienteId, a.anio, h.dias, h.puntos]);
      if (r.rows.length) { await pool.query('UPDATE clientes SET puntos = COALESCE(puntos, 0) + $1 WHERE id = $2', [h.puntos, req.clienteId]); premios.push(h); }
    }
    res.json({ nuevo, premios, ...(await advMio(pool, req.clienteId, a)) });
  } catch (e) { console.error('[adviento sello]', e.message); res.status(500).json({ error: 'No se pudo sumar el sello' }); }
});
router.post('/:slug/adviento/estrella', conCuenta, async (req, res) => {
  try {
    await tienda.asegurar();
    const { a, ok } = advVigente(req.tienda);
    if (!ok) return res.status(400).json({ error: 'El calendario no está activo' });
    const r = await pool.query('INSERT INTO tienda_adv_estrellas (cliente_id, fecha, puntos) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING puntos', [req.clienteId, hoyAR(), a.estrella_puntos]);
    if (r.rows.length && a.estrella_puntos > 0) await pool.query('UPDATE clientes SET puntos = COALESCE(puntos, 0) + $1 WHERE id = $2', [a.estrella_puntos, req.clienteId]);
    res.json({ puntos: r.rows.length ? a.estrella_puntos : 0, ya: !r.rows.length });
  } catch (e) { console.error('[adviento estrella]', e.message); res.status(500).json({ error: 'No se pudo pedir el deseo' }); }
});
router.get('/:slug/halloween/mio', conCuenta, async (req, res) => {
  try {
    const hw = tienda.halloweenDe(req.tienda);
    const k = await calabazasHw(pool, req.clienteId, hw);
    // El premio "principal": un regalo que todavía no usó (va solo en su próximo pedido) o el último que sacó
    const r = k.jugadas.find(x => x.tipo === 'regalo' && !x.pedido_id) || k.jugadas[k.jugadas.length - 1];
    const codigo = await tienda.codigoAmiga(pool, req.clienteId).catch(() => null);
    res.json({ jugado: !!r, premio: r ? premioHw(r, hw) : null, premios: k.jugadas.map(x => premioHw(x, hw)), quedan: hw.juego ? k.quedan : 0, juego: hw.juego, compras: k.compras, amigas: k.amigas, amigas_max: k.amigas_max, codigo, hasta: hw.hasta });
  } catch (e) { console.error('[tienda publica] halloween mio:', e.message); res.status(500).json({ error: 'No se pudo leer' }); }
});
router.post('/:slug/halloween/jugar', conCuenta, async (req, res) => {
  const hw = tienda.halloweenDe(req.tienda);
  const enCurso = tienda.halloweenVigente(hw), vista = !enCurso && !!hw.token && String((req.body || {}).vista || '') === hw.token;
  if (!hw.juego || (!enCurso && !vista)) return res.status(400).json({ error: 'El juego de Halloween no está activo' });
  if (vista) { const p = tienda.elegirPremio(hw.premios); return res.json({ id: p.id, texto: p.texto, tipo: p.tipo, valor: p.valor, cupon: p.tipo === 'cupon' ? 'HW-PRUEBA' : null, regalo: p.regalo || null, contado: !!p.contado, prueba: true, hasta: hw.hasta }); }
  const tablasCupon = await cuponesLib.asegurar();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('tienda_halloween'), $1)`, [req.clienteId]);
    const temp = temporadaHw(hw);
    const k = await calabazasHw(client, req.clienteId, hw);
    if (k.quedan <= 0) { await client.query('ROLLBACK'); return res.json({ ...premioHw(k.jugadas[k.jugadas.length - 1], hw), ya: true, quedan: 0, hasta: hw.hasta }); }
    // Nunca junta más del tope en códigos sin usar: si un descuento lo pasaría, esa calabaza no lo puede dar
    const libre = k.jugadas.filter(x => x.tipo === 'cupon' && !x.cupon_usado).reduce((t, x) => t + num(x.valor), 0);
    const premio = tienda.elegirPremio(hw.premios, hw.premios.filter(x => x.tipo === 'cupon' && libre + x.valor > hw.tope).map(x => x.id));
    let cupon = null;
    if (premio.tipo === 'cupon') {
      const vence = hw.hasta.slice(0, 10);
      for (let i = 0; i < 5 && !cupon; i++) {
        const cod = 'HW-' + crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 5);
        const ok = await client.query(`INSERT INTO cupones (codigo, descripcion, tipo, valor, canal, max_usos, fecha_vencimiento, activo)
          SELECT $1::text, $2::text, '%', $3, 'Halloween tienda', 1, $4::date, TRUE WHERE NOT EXISTS (SELECT 1 FROM cupones WHERE codigo = $1::text) RETURNING codigo`,
          [cod, '¿Dulce o truco? (Halloween): ' + premio.texto, premio.valor, vence]);
        if (ok.rows.length) cupon = cod;
      }
      if (!cupon) throw new Error('no se pudo crear el cupon');
      // Solo lo puede usar ella
      if (tablasCupon) {
        const d = await cuponesLib.duenoPara(client, { cliente_id: req.clienteId });
        await client.query('UPDATE cupones SET cliente_id = $1, dueno_dni = $2, dueno_tel = $3, solo_contado = $5 WHERE codigo = $4', [d.cliente_id, d.dueno_dni, d.dueno_tel, cupon, !!premio.contado]);
      }
    } else if (premio.tipo === 'puntos') {
      await client.query('UPDATE clientes SET puntos = COALESCE(puntos, 0) + $1 WHERE id = $2', [premio.valor, req.clienteId]);
    }
    await client.query('INSERT INTO tienda_halloween (cliente_id, temporada, premio_id, texto, tipo, valor, cupon, regalo) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [req.clienteId, temp, premio.id, premio.texto, premio.tipo, premio.valor, cupon, premio.tipo === 'regalo' ? premio.regalo || premio.texto : null]);
    await client.query('COMMIT');
    res.json({ id: premio.id, texto: premio.texto, tipo: premio.tipo, valor: premio.valor, cupon, regalo: premio.tipo === 'regalo' ? premio.regalo || premio.texto : null, contado: !!premio.contado, quedan: k.quedan - 1, hasta: hw.hasta });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[tienda publica] halloween:', e.message);
    res.status(500).json({ error: 'No se pudo jugar. Probá de nuevo.' });
  } finally { client.release(); }
});

router.post('/:slug/cuenta/ingresar', async (req, res) => {
  try {
    const { dni, password } = req.body || {};
    const k = 'tienda:' + req.negTienda.id + ':' + (cuentas.soloNumeros(dni) || 'vacio');
    if (cuentas.bloqueado(k)) return res.status(429).json({ error: 'Demasiados intentos. Esperá 15 minutos y volvé a probar.' });
    const c = (await cuentas.buscarPorDni(dni)).rows[0];
    if (!c || !c.password_hash) { cuentas.sumarIntento(k); return res.status(401).json({ error: c ? 'Todavía no creaste tu cuenta con ese DNI. Tocá "Crear mi cuenta".' : 'El DNI o la contraseña no son correctos' }); }
    if (!(await bcrypt.compare(String(password || ''), c.password_hash))) { cuentas.sumarIntento(k); return res.status(401).json({ error: 'El DNI o la contraseña no son correctos' }); }
    cuentas.intentos.delete(k);
    res.json({ token: firmar(req, c.id), cliente: { nombre: c.nombre, telefono: c.telefono, email: c.email || c.portal_email } });
  } catch (e) { console.error('[tienda] ingresar:', e.message); res.status(500).json({ error: 'No pudimos ingresar. Probá de nuevo.' }); }
});

// Crear la cuenta. Si el DNI ya esta en Lumiere (compro en el local), para proteger sus puntos
// tiene que coincidir el WhatsApp o el mail que figuran en su ficha. Si es nueva, se crea la ficha.
// Mientras escribe el DNI para crear la cuenta: si ya es cliente de Lumiere, si ya tiene cuenta, o si es nueva.
// Se muestra solo el primer nombre y el final del WhatsApp (para que sepa cual usar). Con limite por IP.
const consultasDni = new Map();
router.post('/:slug/cuenta/dni', async (req, res) => {
  try {
    const ip = req.ip || 'x', ahora = Date.now();
    const l = (consultasDni.get(ip) || []).filter(t => ahora - t < 10 * 60 * 1000); l.push(ahora); consultasDni.set(ip, l);
    if (l.length > 30) return res.status(429).json({ error: 'Demasiadas consultas. Esperá unos minutos.' });
    const dni = cuentas.soloNumeros((req.body || {}).dni);
    if (dni.length < 7 || dni.length > 11) return res.json({ estado: 'incompleto' });
    const c = (await cuentas.buscarPorDni(dni)).rows[0];
    if (!c) return res.json({ estado: 'nueva' });
    if (c.password_hash) return res.json({ estado: 'con_cuenta', nombre: String(c.nombre || '').trim().split(/\s+/)[0] || null });
    const tel = digitos(c.telefono);
    res.json({ estado: 'clienta', nombre: String(c.nombre || '').trim().split(/\s+/)[0] || null, tel_final: tel.length >= 8 ? tel.slice(-2) : null,
      falta: { email: !(c.email || c.portal_email), cumple: !c.fecha_nacimiento, telefono: tel.length < 8 } });
  } catch (e) { res.status(500).json({ error: 'No se pudo consultar' }); }
});

// Fecha de nacimiento valida (AAAA-MM-DD, entre 10 y 110 años)
function fechaNacimiento(x) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(x || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1) return null;
  // Año 1904 = "solo el cumpleaños" (el cliente no cargo el año; el dia y el mes alcanzan para saludarla)
  if (+m[1] === 1904) return m[0];
  const edad = (Date.now() - d.getTime()) / (365.25 * 864e5);
  return edad >= 10 && edad <= 110 ? m[0] : null;
}

router.post('/:slug/cuenta/crear', async (req, res) => {
  let candado = null;
  try {
    const b = req.body || {};
    const dni = cuentas.soloNumeros(b.dni), password = String(b.password || ''), nombre = String(b.nombre || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const telefono = String(b.telefono || '').trim().slice(0, 40), email = String(b.email || '').trim().toLowerCase().slice(0, 120) || null;
    const nacimiento = fechaNacimiento(b.fecha_nacimiento);
    const localCliente = Number(b.local_id) === 2 ? 2 : 1;
    if (dni.length < 7 || dni.length > 11) return res.status(400).json({ error: 'Escribí tu DNI (solo números)' });
    if (password.length < 6) return res.status(400).json({ error: 'La contraseña tiene que tener al menos 6 caracteres' });
    if (digitos(telefono).length < 8) return res.status(400).json({ error: 'Escribí tu WhatsApp con código de área' });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'Escribí tu email' });
    // El cumpleaños no frena la cuenta: si no lo cargó, se lo pedimos despues en "Mi cuenta"
    const k = 'tienda-crear:' + req.negTienda.id + ':' + dni;
    if (cuentas.bloqueado(k)) return res.status(429).json({ error: 'Demasiados intentos. Esperá 15 minutos y volvé a probar.' });
    // Un DNI = una sola cuenta: de a una alta por DNI a la vez (si dos se crean en el mismo momento,
    // la segunda espera y ve que ya existe)
    candado = await pool.connect();
    await candado.query('BEGIN');
    await candado.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['cuenta-dni:' + dni]);
    let c = (await cuentas.buscarPorDni(dni)).rows[0];
    if (c) {
      if (c.password_hash) return res.status(400).json({ error: 'Ese DNI ya tiene una cuenta (puede ser del portal de clientes). Ingresá con tu contraseña.' });
      const telOk = mismoTelefono(c.telefono, telefono);
      const mailOk = !!email && [c.email, c.portal_email].some(m => m && String(m).trim().toLowerCase() === email);
      if (!telOk && !mailOk) {
        cuentas.sumarIntento(k);
        return res.status(400).json({ error: (c.telefono || c.email) ? 'Ese DNI ya está en nuestra base con otro WhatsApp o mail. Escribí el que nos diste en el local (o pedí que lo actualicen).' : 'Ese DNI ya está en nuestra base pero sin WhatsApp ni mail. Para proteger tus puntos, pedí en el local que los carguen en tu ficha y volvé a intentar.', verificar: true });
      }
      // Ya era cliente: se completan los datos que le falten (no se pisa lo que cargaron en el local)
      await pool.query(`UPDATE clientes SET password_hash = $1, portal_registrado_en = NOW(), portal_email = COALESCE(portal_email, $2::text),
        email = COALESCE(NULLIF(email, ''), $2::text), telefono = COALESCE(NULLIF(telefono, ''), $3::text), fecha_nacimiento = COALESCE(fecha_nacimiento, $5::date) WHERE id = $4`,
        [await bcrypt.hash(password, 10), email, telefono, c.id, nacimiento]);
    } else {
      if (nombre.length < 3 || !/\S+\s+\S+/.test(nombre)) return res.status(400).json({ error: 'Escribí tu nombre y apellido' });
      // Puede que ya este en Lumiere sin DNI (por ejemplo, por un pedido web): se completa esa ficha
      const porTel = (await pool.query(`SELECT * FROM clientes WHERE RIGHT(REGEXP_REPLACE(COALESCE(telefono, ''), '[^0-9]', '', 'g'), 6) = $1
        AND LENGTH(REGEXP_REPLACE(COALESCE(telefono, ''), '[^0-9]', '', 'g')) >= 8 AND COALESCE(cuit_dni, '') = '' AND password_hash IS NULL ORDER BY id LIMIT 1`, [cuentas.soloNumeros(telefono).slice(-6)])).rows[0];
      const hash = await bcrypt.hash(password, 10);
      if (porTel) {
        await pool.query(`UPDATE clientes SET cuit_dni = $1, password_hash = $2, portal_registrado_en = NOW(), portal_email = $3::text, email = COALESCE(NULLIF(email, ''), $3::text),
          fecha_nacimiento = COALESCE(fecha_nacimiento, $5::date), nombre = CASE WHEN LENGTH(COALESCE(nombre, '')) < 3 THEN $6 ELSE nombre END WHERE id = $4`, [dni, hash, email, porTel.id, nacimiento, nombre]);
        c = porTel;
      } else {
        c = (await pool.query(`INSERT INTO clientes (nombre, telefono, email, cuit_dni, password_hash, portal_email, portal_registrado_en, local_id, fecha_nacimiento) VALUES ($1, $2, $3::text, $4, $5, $3::text, NOW(), $6, $7::date) RETURNING *`,
          [nombre, telefono, email, dni, hash, localCliente, nacimiento])).rows[0];
      }
    }
    cuentas.intentos.delete(k);
    // Halloween: si llegó con el link de una amiga, a la amiga le toca otra calabaza
    const hwA = String(b.hw_amiga || '').trim().slice(0, 30), hw = tienda.halloweenDe(req.tienda);
    if (hwA && hw.juego && tienda.halloweenVigente(hw)) {
      const ref = (await pool.query('SELECT id FROM clientes WHERE UPPER(codigo_amiga) = UPPER($1)', [hwA]).catch(() => ({ rows: [] }))).rows[0];
      if (ref && ref.id !== c.id) await pool.query('INSERT INTO tienda_hw_amigas (temporada, referente_id, invitada_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [temporadaHw(hw), ref.id, c.id]).catch(() => {});
    }
    const f = (await pool.query('SELECT nombre, telefono, email FROM clientes WHERE id = $1', [c.id])).rows[0];
    res.status(201).json({ token: firmar(req, c.id), cliente: f });
  } catch (e) { console.error('[tienda] crear cuenta:', e.message); if (!res.headersSent) res.status(500).json({ error: 'No pudimos crear la cuenta. Probá de nuevo.' }); }
  finally { if (candado) { try { await candado.query('COMMIT'); } catch (x) {} candado.release(); } }
});

// ===================== Favoritos, "avisame cuando llegue" y carrito guardado =====================
router.get('/:slug/cuenta/favoritos', conCuenta, async (req, res) => {
  try { res.json((await pool.query('SELECT producto_id FROM tienda_favoritos WHERE cliente_id = $1 ORDER BY creado_en DESC', [req.clienteId])).rows.map(r => r.producto_id)); }
  catch (e) { res.status(500).json({ error: 'No se pudieron cargar tus favoritos' }); }
});
// Reemplaza la lista de favoritos (la tienda manda la lista completa)
router.put('/:slug/cuenta/favoritos', conCuenta, async (req, res) => {
  const client = await pool.connect();
  try {
    const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(x => parseInt(x)).filter(x => x > 0))].slice(0, 300);
    await client.query('BEGIN');
    await client.query('DELETE FROM tienda_favoritos WHERE cliente_id = $1 AND NOT (producto_id = ANY($2::int[]))', [req.clienteId, ids]);
    if (ids.length) await client.query(`INSERT INTO tienda_favoritos (cliente_id, producto_id) SELECT $1, x FROM unnest($2::int[]) x JOIN productos p ON p.id = x ON CONFLICT DO NOTHING`, [req.clienteId, ids]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { try { await client.query('ROLLBACK'); } catch (x) {} res.status(500).json({ error: 'No se pudo guardar' }); }
  finally { client.release(); }
});
// "Avisame cuando llegue": deja el WhatsApp para que la tienda le avise cuando vuelve el stock
const pedidosAviso = new Map();
router.post('/:slug/avisame', async (req, res) => {
  try {
    const ip = req.ip || 'x', ahora = Date.now();
    const l = (pedidosAviso.get(ip) || []).filter(t => ahora - t < 10 * 60 * 1000); l.push(ahora); pedidosAviso.set(ip, l);
    if (l.length > 15) return res.status(429).json({ error: 'Demasiados pedidos. Probá en un rato.' });
    const b = req.body || {};
    const productoId = parseInt(b.producto_id);
    const clienteId = clienteDeToken(req);
    const nombre = String(b.nombre || '').trim().slice(0, 80), telefono = String(b.telefono || '').trim().slice(0, 40);
    if (nombre.length < 2) return res.status(400).json({ error: 'Escribí tu nombre' });
    if (cuentas.soloNumeros(telefono).length < 8) return res.status(400).json({ error: 'Escribí tu WhatsApp con código de área' });
    const p = (await pool.query('SELECT id, nombre FROM productos WHERE id = $1 AND activo = TRUE', [productoId])).rows[0];
    if (!p) return res.status(400).json({ error: 'No encontramos ese producto' });
    const ya = (await pool.query(`SELECT 1 FROM tienda_avisos WHERE producto_id = $1 AND avisado_en IS NULL AND RIGHT(REGEXP_REPLACE(telefono, '[^0-9]', '', 'g'), 8) = $2`, [p.id, cuentas.soloNumeros(telefono).slice(-8)])).rows.length;
    if (!ya) await pool.query('INSERT INTO tienda_avisos (producto_id, cliente_id, nombre, telefono, local_id) VALUES ($1, $2, $3, $4, $5)', [p.id, clienteId, nombre, telefono, Number(b.local_id) === 2 ? 2 : 1]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar. Probá de nuevo.' }); }
});
// Carrito del cliente con cuenta (para que la tienda le pueda recordar si lo deja sin terminar)
router.put('/:slug/cuenta/carrito', conCuenta, async (req, res) => {
  try {
    const items = (Array.isArray(req.body && req.body.items) ? req.body.items : []).slice(0, 50).map(i => ({
      producto_id: parseInt(i.producto_id), variante_id: parseInt(i.variante_id) || null, nombre: String(i.nombre || '').slice(0, 120), variante: i.variante ? String(i.variante).slice(0, 60) : null,
      cantidad: Math.min(99, Math.max(1, parseInt(i.cantidad) || 1)), precio: Math.max(0, num(i.precio)), preventa: !!i.preventa,
    })).filter(i => i.producto_id > 0);
    if (!items.length) { await pool.query('DELETE FROM tienda_carritos WHERE cliente_id = $1', [req.clienteId]); return res.json({ ok: true }); }
    const subtotal = items.reduce((t, i) => t + i.precio * i.cantidad, 0);
    await pool.query(`INSERT INTO tienda_carritos (cliente_id, items, subtotal, local_id, actualizado_en) VALUES ($1, $2, $3, $4, NOW())
      ON CONFLICT (cliente_id) DO UPDATE SET items = EXCLUDED.items, subtotal = EXCLUDED.subtotal, local_id = EXCLUDED.local_id, actualizado_en = NOW(),
        recordado_en = CASE WHEN tienda_carritos.items::text = EXCLUDED.items::text THEN tienda_carritos.recordado_en ELSE NULL END`,
      [req.clienteId, JSON.stringify(items), subtotal, Number(req.body.local_id) === 2 ? 2 : 1]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar el carrito' }); }
});

router.get('/:slug/cuenta', conCuenta, async (req, res) => {
  try {
    const d = await cuentas.datosDeCliente(req.clienteId);
    if (!d) return res.status(401).json({ error: 'Volvé a ingresar a tu cuenta', sesion: true });
    const marca = (req.tienda && req.tienda.titulo) || ((await pool.query('SELECT nombre_negocio FROM configuracion_negocio LIMIT 1').catch(() => ({ rows: [] }))).rows[0] || {}).nombre_negocio || '';
    const cfgAmiga = tienda.referidosDe(req.tienda);
    const amiga = cfgAmiga.activo ? await (async () => {
      const codigo = await tienda.codigoAmiga(pool, req.clienteId).catch(() => null);
      const st = (await pool.query('SELECT COUNT(*)::int AS n, COALESCE(SUM(puntos), 0)::int AS pts FROM tienda_referidos WHERE referente_id = $1', [req.clienteId]).catch(() => ({ rows: [{}] }))).rows[0] || {};
      return codigo ? { codigo, pct: cfgAmiga.pct, puntos: cfgAmiga.puntos, invitadas: st.n || 0, ganados: st.pts || 0 } : null;
    })() : null;
    // Misiones: primero (si cumplio alguna, acredita los puntos antes de leer sus datos)
    const vista = esVista(req);
    const misiones = await misionesLib.misionesDeCliente(req.tienda, req.clienteId, vista).catch(e => { console.error('[tienda] misiones:', e.message); return []; });
    const dd = misiones.some(m => m.recien) ? await cuentas.datosDeCliente(req.clienteId) : d;
    const [logros, premios, canjes, pedidos] = await Promise.all([
      logrosLib.logrosDeCliente(req.clienteId, [d.nivel, nivelPorGasto(d.gastado, d.umbrales)].sort((x, y) => NIVELES.indexOf(y) - NIVELES.indexOf(x))[0], marca).catch(e => { console.error('[tienda] logros:', e.message); return []; }),
      cuentas.premiosDeCliente(req.clienteId).catch(() => []),
      cuentas.canjesDeCliente(req.clienteId).catch(() => []),
      // Con transferencia sin pagar, el pedido trae los datos para transferir (cuando el local marca el pago, ya no)
      pool.query(`SELECT codigo, numero, estado, total, creado_en, entrega, tipo, pago, pagado, vence_en, pide_cancelar_en, pide_cancelar_resuelto,
          (SELECT string_agg(i.cantidad || ' × ' || i.nombre || COALESCE(' (' || i.variante_valor || ')', ''), ', ' ORDER BY i.id) FROM tienda_pedido_items i WHERE i.pedido_id = tienda_pedidos.id) AS resumen
        FROM tienda_pedidos WHERE cliente_id = $1 ORDER BY creado_en DESC LIMIT 20`, [req.clienteId])
        .then(r => r.rows.map(x => ({ ...x, transferencia: x.pago === 'transferencia' && !x.pagado && x.estado !== 'cancelado' ? (req.tienda.transferencia_datos || '') : null }))).catch(() => []),
    ]);
    // Los canjes que son codigos de descuento: si todavia se pueden usar
    const cods = canjes.map(c => c.codigo).filter(Boolean);
    const cups = cods.length ? (await pool.query('SELECT codigo, tipo, valor, fecha_vencimiento, valido_desde, usos, max_usos, activo FROM cupones WHERE codigo = ANY($1)', [cods]).catch(() => ({ rows: [] }))).rows : [];
    const canjesInfo = canjes.slice(0, 20).map(c => {
      const cu = cups.find(x => x.codigo === c.codigo);
      if (!cu) return c;
      const usable = cu.activo && !(cu.max_usos && (cu.usos || 0) >= cu.max_usos) && !cuponesLib.fechasCupon(cu);
      return { ...c, cupon: { tipo: cu.tipo === '%' ? '%' : '$', valor: parseFloat(cu.valor) || 0, vence: cu.fecha_vencimiento, usable } };
    });
    // Sus códigos personales (ruleta, Halloween, etc.: los atados a su ficha o a su WhatsApp), con su estado y vencimiento.
    // Los de canje de puntos ya van en "canjes".
    const tel8 = String(d.telefono || '').replace(/\D/g, '').slice(-8);
    const codigos = (await pool.query(`SELECT codigo, descripcion, tipo, valor, canal, fecha_vencimiento, valido_desde, usos, max_usos, activo, creado_en, regalo_producto_nombre
        FROM cupones WHERE (cliente_id = $1 OR ($2 <> '' AND dueno_tel = $2)) AND NOT (codigo = ANY($3)) ORDER BY creado_en DESC LIMIT 30`, [req.clienteId, tel8.length === 8 ? tel8 : '', cods])
      .catch(() => ({ rows: [] }))).rows.map(cu => {
        const usado = !!(cu.max_usos && (cu.usos || 0) >= cu.max_usos), f = cuponesLib.fechasCupon(cu);
        const estado = usado ? 'usado' : f && /vencido/i.test(f) ? 'vencido' : !cu.activo ? (cu.canal === 'Ruleta tienda' ? 'se_activa' : 'inactivo') : f ? 'pronto' : 'para_usar';
        return { codigo: cu.codigo, que: cu.descripcion || cu.canal || 'Código de descuento', canal: cu.canal, tipo: cu.tipo === '%' ? '%' : cu.tipo === 'regalo' ? 'regalo' : '$', valor: parseFloat(cu.valor) || 0,
          regalo: cu.regalo_producto_nombre || null, vence: cu.fecha_vencimiento, desde: cu.valido_desde, estado };
      }).filter(x => x.estado !== 'inactivo');
    // Restockearme: productos que dijo que todavía tiene (no se le avisan hasta esa fecha)
    const restockPospuestos = (await pool.query(`SELECT DISTINCT ON (producto_id) producto_id, posponer_hasta FROM tienda_restock WHERE cliente_id = $1 ORDER BY producto_id, creado_en DESC`, [req.clienteId])
      .catch(() => ({ rows: [] }))).rows.filter(r => r.posponer_hasta && new Date(r.posponer_hasta) > new Date()).map(r => ({ producto_id: r.producto_id, hasta: r.posponer_hasta }));
    // Cada vez que entra se renueva la llave (si ya tiene mas de un dia): mientras use la tienda, no se sale
    let tokenNuevo = null;
    try { const t = jwt.decode(String(req.headers.authorization || '').replace(/^Bearer /, '')); if (t && !t.vista && t.iat && Date.now() / 1000 - t.iat > 86400) tokenNuevo = firmar(req, req.clienteId); } catch (e) {}
    const competencia = await require('../lib/competencia').deClienta(req.clienteId).catch(e => { console.error('[tienda] competencia:', e.message); return null; });
    const regaloCumple = await tienda.regaloCumple(pool, req.tienda, req.clienteId, vista).catch(e => { console.error('[tienda] cumple:', e.message); return null; });
    res.json({ ...dd, vista: vista || undefined, competencia, regalo_cumple: regaloCumple, misiones, compras: (dd.compras || []).slice(0, 15), premios: premios.map(p => ({ ...p, descuento_pct: cuentas.descuentoDePremio(p) })), canjes: canjesInfo, codigos, restock_pospuestos: restockPospuestos, pedidos, logros, amiga, falta_cumple: !((await pool.query('SELECT fecha_nacimiento FROM clientes WHERE id = $1', [req.clienteId]).catch(() => ({ rows: [] }))).rows[0] || {}).fecha_nacimiento, perfil_piel: ((await pool.query('SELECT perfil_piel FROM clientes WHERE id = $1', [req.clienteId]).catch(() => ({ rows: [] }))).rows[0] || {}).perfil_piel || null, turnos: await turnosDeClienta(req.clienteId), token_nuevo: tokenNuevo });
  } catch (e) { console.error('[tienda] cuenta:', e.message); res.status(500).json({ error: 'No pudimos cargar tu cuenta' }); }
});

// Turnos de diagnostico del cliente (los que vienen y lo que le recomendaron en los que ya fue)
async function turnosDeClienta(clienteId) {
  return (await pool.query(`SELECT t.id, to_char(t.fecha, 'YYYY-MM-DD') AS fecha, t.hora, t.estado, t.resultado, t.atendido_por, l.nombre AS local, l.direccion
    FROM tienda_turnos t LEFT JOIN locales l ON l.id = t.local_id WHERE t.cliente_id = $1 AND t.estado <> 'cancelado' ORDER BY t.fecha DESC, t.hora DESC LIMIT 10`, [clienteId]).catch(() => ({ rows: [] }))).rows;
}
const PIELES = ['grasa', 'seca', 'mixta', 'sensible', 'normal'];
const NECESIDADES = ['acne', 'puntos', 'manchas', 'antiedad', 'rojeces', 'hidratacion', 'poros', 'ojeras'];
const EDADES = ['menos18', '18a25', '26a35', '36a45', '46a55', 'mas55'];
router.put('/:slug/cuenta/perfil', conCuenta, async (req, res) => {
  try {
    const b = req.body || {};
    const pieles = [...new Set((Array.isArray(b.pieles) ? b.pieles : []).filter(p => PIELES.includes(p)))].slice(0, 3);
    const perfil = { piel: PIELES.includes(b.piel) ? b.piel : pieles[0] || null, pieles, nec: [...new Set((Array.isArray(b.nec) ? b.nec : []).filter(n => NECESIDADES.includes(n)))].slice(0, 3), ...(EDADES.includes(b.edad) ? { edad: b.edad } : {}) };
    await pool.query('UPDATE clientes SET perfil_piel = $1 WHERE id = $2', [perfil.piel || perfil.nec.length ? JSON.stringify(perfil) : null, req.clienteId]);
    res.json({ perfil_piel: perfil.piel || perfil.nec.length ? perfil : null });
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar' }); }
});

// Diagnostico de piel: locales con horario y, para el local elegido, los dias y horas libres
async function localesDiagnostico(k) {
  const todos = (await pool.query('SELECT id, nombre, direccion FROM locales WHERE COALESCE(activo, TRUE) ORDER BY id').catch(() => ({ rows: [] }))).rows;
  return todos.filter(l => k.franjas.some(f => !f.local || f.local === l.id));
}
router.get('/:slug/diagnostico', async (req, res) => {
  try {
    const k = tienda.diagnosticoDe(req.tienda);
    if (!k.activo) return res.json({ activo: false });
    const locales = await localesDiagnostico(k);
    const localId = locales.some(l => l.id === Number(req.query.local)) ? Number(req.query.local) : null;
    res.json({ activo: true, titulo: k.titulo, texto: k.texto, minutos: k.minutos, locales, local_id: localId, dias: localId ? await tienda.horariosDiagnostico(pool, k, localId) : [] });
  } catch (e) { console.error('[tienda] diagnostico:', e.message); res.status(500).json({ error: 'No pudimos cargar los horarios' }); }
});
router.post('/:slug/diagnostico', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip;
  if (demasiados(ip)) return res.status(429).json({ error: 'Probaste muchas veces seguidas. Esperá unos minutos o escribinos por WhatsApp.' });
  const k = tienda.diagnosticoDe(req.tienda), b = req.body || {};
  if (!k.activo) return res.status(400).json({ error: 'Los turnos no están disponibles en este momento' });
  const nombre = String(b.nombre || '').trim().slice(0, 120), telefono = String(b.telefono || '').trim().slice(0, 40);
  if (nombre.length < 2) return res.status(400).json({ error: 'Escribí tu nombre' });
  if (telefono.replace(/[^0-9]/g, '').length < 8) return res.status(400).json({ error: 'Escribí tu WhatsApp (con código de área) para confirmarte el turno' });
  const localId = Number(b.local_id), fecha = String(b.fecha || ''), hora = String(b.hora || '');
  if (!(await localesDiagnostico(k)).some(l => l.id === localId)) return res.status(400).json({ error: 'Elegí el local' });
  const piel = PIELES.includes(b.piel) ? b.piel : null;
  const nec = [...new Set((Array.isArray(b.nec) ? b.nec : []).filter(n => NECESIDADES.includes(n)))].slice(0, 3);
  const nota = String(b.nota || '').trim().slice(0, 400) || null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Un turno por vez en cada local: asi dos clientes no se quedan con el ultimo lugar del mismo horario
    await client.query('SELECT pg_advisory_xact_lock(7311, $1)', [localId]);
    const dias = await tienda.horariosDiagnostico(client, k, localId);
    if (!dias.some(d => d.fecha === fecha && d.horas.includes(hora))) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Ese horario se acaba de ocupar. Elegí otro, porfa.', ocupado: true }); }
    const dig = telefono.replace(/[^0-9]/g, '').slice(-8);
    const ya = (await client.query(`SELECT to_char(fecha, 'DD/MM') AS f, hora FROM tienda_turnos WHERE RIGHT(REGEXP_REPLACE(telefono, '[^0-9]', '', 'g'), 8) = $1
      AND estado IN ('reservado', 'confirmado') AND fecha >= CURRENT_DATE LIMIT 1`, [dig])).rows[0];
    if (ya) { await client.query('ROLLBACK'); return res.status(409).json({ error: `Ya tenés un turno el ${ya.f} a las ${ya.hora}. Si querés cambiarlo, escribinos por WhatsApp.` }); }
    const clienteId = clienteDeToken(req) || await clienteDe(client, nombre, telefono, null);
    const t = (await client.query(`INSERT INTO tienda_turnos (cliente_id, nombre, telefono, local_id, fecha, hora, piel, nec, nota) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [clienteId, nombre, telefono, localId, fecha, hora, piel, nec.length ? JSON.stringify(nec) : null, nota])).rows[0];
    // Si todavia no tenia perfil de piel, queda con lo que conto
    if (piel || nec.length) await client.query(`UPDATE clientes SET perfil_piel = $1 WHERE id = $2 AND perfil_piel IS NULL`, [JSON.stringify({ piel, nec }), clienteId]);
    await client.query('COMMIT');
    const l = (await pool.query('SELECT nombre, direccion FROM locales WHERE id = $1', [localId])).rows[0] || {};
    res.status(201).json({ id: t.id, fecha, hora, minutos: k.minutos, local: l.nombre || '', direccion: l.direccion || '' });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[tienda] turno:', e.message);
    res.status(500).json({ error: 'No se pudo reservar. Probá de nuevo.' });
  } finally { client.release(); }
});
// Mis pedidos: la clienta cancela sola un pedido que todavía no pagó (o que quedó con el pago trabado/rechazado) y que
// el local no armó; vuelve el stock, el cupón y la gift card. Si ya lo pagó, en vez de cancelar pide la cancelación:
// le llega al local como aviso en el pedido y queda también como pedido de arrepentimiento (Res. 424/2020).
const sePuedeCancelar = (p) => !p.pagado && ['pendiente_pago', 'confirmado'].includes(p.estado);
router.post('/:slug/cuenta/pedidos/:codigo/cancelar', conCuenta, async (req, res) => {
  try {
    await tienda.asegurar();
    let p = (await pool.query('SELECT * FROM tienda_pedidos WHERE codigo = $1 AND cliente_id = $2', [String(req.params.codigo || '').toUpperCase(), req.clienteId])).rows[0];
    if (!p) return res.status(404).json({ error: 'No encontramos ese pedido' });
    // Por si el pago de Mercado Pago entró recién: se revisa antes de cancelar
    if (p.pago === 'mp' && !p.pagado && p.estado === 'pendiente_pago') p = await tienda.revisarPagoMP(p, true).catch(() => p) || p;
    if (p.pagado) return res.status(400).json({ error: 'Este pedido ya está pagado: podés pedir la cancelación y te escribimos', pagado: true });
    if (!sePuedeCancelar(p)) return res.status(400).json({ error: 'Este pedido ya no se puede cancelar desde acá. Escribinos y te ayudamos' });
    const ok = await tienda.cancelar(p.id, 'La clienta lo canceló desde Mi cuenta');
    if (!ok) return res.status(400).json({ error: 'Este pedido ya no se puede cancelar' });
    res.json({ ok: true });
  } catch (e) { console.error('[tienda] cancelar pedido cliente:', e.message); res.status(500).json({ error: 'No se pudo cancelar. Probá de nuevo o escribinos' }); }
});
router.post('/:slug/cuenta/pedidos/:codigo/pedir-cancelar', conCuenta, async (req, res) => {
  try {
    await tienda.asegurar();
    const p = (await pool.query('SELECT * FROM tienda_pedidos WHERE codigo = $1 AND cliente_id = $2', [String(req.params.codigo || '').toUpperCase(), req.clienteId])).rows[0];
    if (!p) return res.status(404).json({ error: 'No encontramos ese pedido' });
    if (p.estado === 'cancelado') return res.status(400).json({ error: 'Este pedido ya está cancelado' });
    if (p.pide_cancelar_en && !p.pide_cancelar_resuelto) return res.json({ ok: true, ya: true });
    const motivo = String((req.body || {}).motivo || '').trim().slice(0, 500) || null;
    await pool.query('UPDATE tienda_pedidos SET pide_cancelar_en = NOW(), pide_cancelar_motivo = $1, pide_cancelar_resuelto = NULL WHERE id = $2', [motivo, p.id]);
    // También en la lista de arrepentimientos (con su constancia)
    let codigo = null;
    for (let i = 0; i < 5 && !codigo; i++) {
      const c = 'ARR-' + Math.random().toString(36).slice(2, 8).toUpperCase();
      const r = await pool.query('INSERT INTO tienda_arrepentimientos (codigo, nombre, contacto, pedido, motivo) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (codigo) DO NOTHING RETURNING codigo',
        [c, p.nombre || 'Cliente', p.telefono || p.email || '-', p.codigo, motivo]).catch(() => ({ rows: [] }));
      if (r.rows.length) codigo = c;
    }
    res.json({ ok: true, codigo });
  } catch (e) { console.error('[tienda] pedir cancelar:', e.message); res.status(500).json({ error: 'No se pudo enviar. Probá de nuevo o escribinos' }); }
});

// El cliente cancela su turno desde Mi cuenta
router.post('/:slug/cuenta/turnos/:id/cancelar', conCuenta, async (req, res) => {
  try {
    const r = await pool.query(`UPDATE tienda_turnos SET estado = 'cancelado', actualizado_en = NOW() WHERE id = $1 AND cliente_id = $2 AND estado IN ('reservado', 'confirmado') RETURNING id`, [parseInt(req.params.id), req.clienteId]);
    if (!r.rows.length) return res.status(404).json({ error: 'No encontramos ese turno' });
    res.json({ turnos: await turnosDeClienta(req.clienteId) });
  } catch (e) { res.status(500).json({ error: 'No se pudo cancelar' }); }
});

router.put('/:slug/cuenta/cumple', conCuenta, async (req, res) => {
  try {
    const nac = fechaNacimiento((req.body || {}).fecha_nacimiento);
    if (!nac) return res.status(400).json({ error: 'Elegí el día y el mes de tu cumpleaños' });
    await pool.query('UPDATE clientes SET fecha_nacimiento = $1::date WHERE id = $2', [nac, req.clienteId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar' }); }
});

router.post('/:slug/cuenta/canjear', conCuenta, async (req, res) => {
  try { res.json(await cuentas.canjearPremio(req.clienteId, parseInt(req.body && req.body.premio_id))); }
  catch (e) {
    if (e instanceof cuentas.ErrorCanje) return res.status(e.codigo).json({ error: e.message });
    console.error('[tienda] canjear:', e.message); res.status(500).json({ error: 'No se pudo canjear' });
  }
});

// ===================== Invitá a una amiga =====================
const intentosAmiga = new Map();
router.get('/:slug/amiga/:codigo', async (req, res) => {
  try {
    const cfg = tienda.referidosDe(req.tienda);
    if (!cfg.activo) return res.json({ ok: false });
    const ref = (await pool.query('SELECT nombre FROM clientes WHERE UPPER(codigo_amiga) = UPPER($1)', [String(req.params.codigo || '').slice(0, 30)])).rows[0];
    res.json(ref ? { ok: true, nombre: String(ref.nombre || '').trim().split(/\s+/)[0] || 'Tu amiga', pct: cfg.pct } : { ok: false });
  } catch (e) { res.json({ ok: false }); }
});
router.post('/:slug/amiga/validar', async (req, res) => {
  try {
    const ip = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip;
    const r0 = intentosAmiga.get(ip); const ahora = Date.now();
    if (r0 && ahora - r0.desde < 10 * 60000 && r0.n > 40) return res.status(429).json({ ok: false, motivo: 'Esperá unos minutos' });
    if (intentosAmiga.size > 5000) intentosAmiga.clear();
    intentosAmiga.set(ip, r0 && ahora - r0.desde < 10 * 60000 ? { ...r0, n: r0.n + 1 } : { n: 1, desde: ahora });
    const b = req.body || {};
    const a = await tienda.amigaParaUsar(pool, req.tienda, b.codigo, b.telefono, clienteDeToken(req));
    res.json(a.error ? { ok: false, motivo: a.error } : { ok: true, nombre: a.nombre, pct: a.pct });
  } catch (e) { res.json({ ok: false, motivo: 'No se pudo revisar' }); }
});

// ===================== Reseñas =====================
// Solo opina quien compro el producto (en el local o en la web, con su ficha de cliente).
// Quedan pendientes hasta que la tienda las aprueba en Lumiere.
const nombreCorto = (n) => { const p = String(n || '').trim().split(/\s+/).filter(Boolean); return p.length ? p[0] + (p[1] ? ' ' + p[1][0].toUpperCase() + '.' : '') : 'Cliente'; };
async function compradosPor(clienteId) {
  return (await pool.query(`SELECT producto_id, MAX(f) AS fecha FROM (
      SELECT vi.producto_id, v.creado_en AS f FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id WHERE v.cliente_id = $1 AND ${VENTA_VALIDA}
      UNION ALL
      SELECT i.producto_id, p.creado_en FROM tienda_pedidos p JOIN tienda_pedido_items i ON i.pedido_id = p.id WHERE p.cliente_id = $1 AND p.estado = 'entregado'
    ) x WHERE producto_id IS NOT NULL AND f > NOW() - INTERVAL '18 months' GROUP BY producto_id ORDER BY MAX(f) DESC LIMIT 60`, [clienteId])).rows;
}
router.get('/:slug/resenas/:productoId', async (req, res) => {
  try {
    const r = await pool.query(`SELECT r.id, r.estrellas, r.texto, r.creado_en, (r.foto IS NOT NULL) AS foto, c.nombre, c.perfil_piel->>'piel' AS piel FROM tienda_resenas r LEFT JOIN clientes c ON c.id = r.cliente_id
      WHERE r.producto_id = $1 AND r.estado = 'aprobada' ORDER BY (r.foto IS NOT NULL) DESC, r.creado_en DESC LIMIT 60`, [parseInt(req.params.productoId) || 0]);
    const n = r.rows.length, prom = n ? Math.round(r.rows.reduce((t, x) => t + x.estrellas, 0) / n * 10) / 10 : 0;
    const dist = [5, 4, 3, 2, 1].map(e => r.rows.filter(x => x.estrellas === e).length);
    res.json({ prom, n, dist, lista: r.rows.map(x => ({ id: x.id, estrellas: x.estrellas, texto: x.texto, fecha: x.creado_en, foto: x.foto, nombre: nombreCorto(x.nombre), piel: x.piel || null })) });
  } catch (e) { res.json({ prom: 0, n: 0, dist: [0, 0, 0, 0, 0], lista: [] }); }
});
router.get('/:slug/resena-foto/:id', async (req, res) => {
  try {
    const r = (await pool.query(`SELECT foto, foto_tipo FROM tienda_resenas WHERE id = $1 AND estado = 'aprobada' AND foto IS NOT NULL`, [parseInt(req.params.id) || 0])).rows[0];
    if (!r) return res.status(404).end();
    res.set('Content-Type', r.foto_tipo || 'image/jpeg').set('Cache-Control', 'public, max-age=86400').send(r.foto);
  } catch (e) { res.status(404).end(); }
});
// Lo que compro y todavia no reseño, y sus reseñas (con el estado)
// Tu año (Wrapped) de la clienta: en diciembre el año que termina; en enero, el que pasó
router.get('/:slug/cuenta/wrapped', conCuenta, async (req, res) => {
  try {
    const hoy = new Date(Date.now() - 3 * 3600000), anio = hoy.getUTCMonth() === 0 ? hoy.getUTCFullYear() - 1 : hoy.getUTCFullYear();
    const d = await require('./wrapped').datosClienta(req.clienteId, anio, req.negTienda && req.negTienda.id);
    if (!d) return res.status(401).json({ error: 'Volvé a ingresar a tu cuenta', sesion: true });
    res.json({ ...d, negocio: (req.tienda && req.tienda.titulo) || d.negocio });
  } catch (e) { console.error('[wrapped tienda]', e.message); res.status(500).json({ error: 'No pudimos armar tu resumen del año' }); }
});
router.get('/:slug/cuenta/resenas', conCuenta, async (req, res) => {
  try {
    const [compras, mias] = await Promise.all([compradosPor(req.clienteId),
      pool.query(`SELECT r.id, r.producto_id, r.estrellas, r.texto, r.estado, r.puntos_dados, (r.foto IS NOT NULL) AS foto, p.nombre FROM tienda_resenas r JOIN productos p ON p.id = r.producto_id
        WHERE r.cliente_id = $1 ORDER BY r.creado_en DESC`, [req.clienteId]).then(r => r.rows)]);
    const hechas = new Set(mias.map(x => x.producto_id));
    const ids = compras.map(x => x.producto_id).filter(id => !hechas.has(id));
    // Solo lo que esta publicado en la tienda (ahi es donde se ve la reseña)
    const prods = ids.length ? (await pool.query(`SELECT p.id, p.nombre, EXISTS (SELECT 1 FROM producto_imagenes i WHERE i.producto_id = p.id) AS foto FROM productos p
      JOIN tienda_productos tp ON tp.producto_id = p.id AND tp.publicado WHERE p.id = ANY($1::int[]) AND p.activo = TRUE`, [ids])).rows : [];
    res.json({ para_resenar: ids.map(id => prods.find(p => p.id === id)).filter(Boolean), mias });
  } catch (e) { console.error('[tienda] resenas cuenta:', e.message); res.status(500).json({ error: 'No se pudieron cargar tus reseñas' }); }
});
const envioResenas = new Map();
router.post('/:slug/cuenta/resenas', conCuenta, async (req, res) => {
  try {
    const ahora = Date.now(), l = (envioResenas.get(req.clienteId) || []).filter(t => ahora - t < 3600 * 1000); l.push(ahora); envioResenas.set(req.clienteId, l);
    if (l.length > 20) return res.status(429).json({ error: 'Demasiadas reseñas seguidas. Probá en un rato.' });
    const b = req.body || {};
    const productoId = parseInt(b.producto_id), estrellas = parseInt(b.estrellas), texto = String(b.texto || '').trim().replace(/\s+\n/g, '\n').slice(0, 1000);
    if (!(estrellas >= 1 && estrellas <= 5)) return res.status(400).json({ error: 'Elegí de 1 a 5 estrellas' });
    if (texto.length < 10) return res.status(400).json({ error: 'Contanos un poquito más (al menos 10 letras)' });
    if (!(await compradosPor(req.clienteId)).some(x => x.producto_id === productoId)) return res.status(403).json({ error: 'Solo podés opinar de productos que compraste' });
    let foto = null, tipo = null;
    if (b.foto) {
      const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.foto));
      if (!m) return res.status(400).json({ error: 'La foto tiene que ser JPG, PNG o WebP' });
      foto = Buffer.from(m[2], 'base64'); tipo = m[1];
      if (foto.length > 700 * 1024) return res.status(400).json({ error: 'La foto es muy pesada' });
    }
    // Si la edita, vuelve a quedar pendiente de aprobación. La foto se mantiene si no manda otra (salvo que la saque).
    await pool.query(`INSERT INTO tienda_resenas (producto_id, cliente_id, estrellas, texto, foto, foto_tipo) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (producto_id, cliente_id) DO UPDATE SET estrellas = EXCLUDED.estrellas, texto = EXCLUDED.texto, estado = 'pendiente', creado_en = NOW(), revisado_en = NULL,
        foto = CASE WHEN EXCLUDED.foto IS NOT NULL THEN EXCLUDED.foto WHEN $7 THEN NULL ELSE tienda_resenas.foto END,
        foto_tipo = CASE WHEN EXCLUDED.foto IS NOT NULL THEN EXCLUDED.foto_tipo WHEN $7 THEN NULL ELSE tienda_resenas.foto_tipo END`,
      [productoId, req.clienteId, estrellas, texto, foto, tipo, !!b.quitar_foto]);
    res.json({ ok: true });
  } catch (e) { console.error('[tienda] resena:', e.message); res.status(500).json({ error: 'No se pudo guardar tu reseña. Probá de nuevo.' }); }
});

// ===================== Recomendaciones (lo que compran juntas) =====================
// Para uno o varios productos: lo que los clientes llevaron en la misma compra, o la misma
// cliente en los 3 meses siguientes. Se cuenta cada cliente una vez. Queda en memoria 6 horas.
const cacheRec = new Map();
router.get('/:slug/recomendados', async (req, res) => {
  try {
    const ids = [...new Set(String(req.query.ids || '').split(',').map(x => parseInt(x)).filter(x => x > 0))].slice(0, 20);
    if (!ids.length) return res.json([]);
    const clave = req.negTienda.id + ':' + ids.slice().sort((a, b) => a - b).join(',');
    const c = cacheRec.get(clave);
    if (c && Date.now() - c.t < 6 * 3600 * 1000) return res.json(c.d);
    const r = await pool.query(`
      WITH base AS (
        SELECT DISTINCT v.id, v.cliente_id, v.creado_en FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id
        WHERE vi.producto_id = ANY($1::int[]) AND v.creado_en > NOW() - INTERVAL '18 months' AND ${VENTA_VALIDA})
      SELECT vi.producto_id AS id, COUNT(DISTINCT COALESCE('c' || v.cliente_id::text, 'v' || v.id::text))::int AS n
      FROM ventas v JOIN venta_items vi ON vi.venta_id = v.id
      JOIN base b ON v.id = b.id OR (b.cliente_id IS NOT NULL AND v.cliente_id = b.cliente_id AND v.creado_en BETWEEN b.creado_en AND b.creado_en + INTERVAL '90 days')
      JOIN tienda_productos tp ON tp.producto_id = vi.producto_id AND tp.publicado
      WHERE NOT (vi.producto_id = ANY($1::int[])) AND ${VENTA_VALIDA}
      GROUP BY vi.producto_id HAVING COUNT(DISTINCT COALESCE('c' || v.cliente_id::text, 'v' || v.id::text)) >= 2
      ORDER BY n DESC LIMIT 24`, [ids]);
    if (cacheRec.size > 2000) cacheRec.clear();
    cacheRec.set(clave, { t: Date.now(), d: r.rows });
    res.json(r.rows);
  } catch (e) { console.error('[tienda] recomendados:', e.message); res.json([]); }
});

// ---- Amigo invisible ----
// Una clienta arma el grupo (nombre, presupuesto y fecha), lo comparte con un link y cada amiga se suma solo con su nombre.
// Cada una tiene su link privado (token) para armar su lista de deseos con productos de la tienda y, después del sorteo,
// ver a quién le tocó. El sorteo es una ronda (cada una le regala a la siguiente de una lista mezclada): nadie se toca a
// sí misma y nadie (ni la que organiza) ve el resultado de las demás. No se pide teléfono ni mail.
const intentosAmigo = new Map();
const demasiadosAmigo = (ip) => {
  const ahora = Date.now();
  const lista = (intentosAmigo.get(ip) || []).filter(t => ahora - t < 10 * 60 * 1000);
  lista.push(ahora); intentosAmigo.set(ip, lista);
  return lista.length > 30;
};
const ipDe = (req) => req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip;
const AMIGO_MAX = 40;
const tokenAmigo = () => crypto.randomBytes(12).toString('hex');
const codigoAmigo = () => { const l = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; return Array.from(crypto.randomBytes(6), x => l[x % l.length]).join(''); };
const nombreAmigo = (x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 40);
const amigoActivo = (req, res) => { if (!tienda.amigoDe(req.tienda).activo) { res.status(404).json({ error: 'El amigo invisible no está disponible en esta tienda' }); return false; } return true; };
async function grupoAmigo(codigo) {
  return (await pool.query('SELECT * FROM tienda_amigos WHERE codigo = $1', [String(codigo || '').toUpperCase().slice(0, 12)])).rows[0] || null;
}
// Lo que ve cada una: el grupo, quiénes están, su propia lista y (después del sorteo) a quién le tocó con su lista
async function vistaAmigo(g, token, admin) {
  const parts = (await pool.query('SELECT id, nombre, token, deseos, nota, asignado_id, organiza, visto_en FROM tienda_amigos_part WHERE grupo_id = $1 ORDER BY id', [g.id])).rows;
  const yo = token ? parts.find(x => x.token === String(token)) : null;
  const esAdmin = !!admin && String(admin) === g.admin_token;
  const amiga = g.sorteado_en && yo && yo.asignado_id ? parts.find(x => x.id === yo.asignado_id) : null;
  return {
    codigo: g.codigo, nombre: g.nombre, presupuesto: g.presupuesto !== null ? num(g.presupuesto) : null, fecha: g.fecha ? new Date(g.fecha).toISOString().slice(0, 10) : null,
    sorteado: !!g.sorteado_en, admin: esAdmin,
    participantes: parts.map(x => ({ id: x.id, nombre: x.nombre, organiza: x.organiza, es_yo: !!yo && x.id === yo.id, con_lista: (x.deseos || []).length > 0 || !!x.nota, ...(esAdmin && g.sorteado_en ? { vio: !!x.visto_en } : {}) })),
    yo: yo ? { id: yo.id, nombre: yo.nombre, deseos: (yo.deseos || []).map(Number), nota: yo.nota || '' } : null,
    amiga: amiga ? { nombre: amiga.nombre, deseos: (amiga.deseos || []).map(Number), nota: amiga.nota || '' } : null,
  };
}
router.post('/:slug/amigo', async (req, res) => {
  if (!amigoActivo(req, res)) return;
  if (demasiadosAmigo(ipDe(req))) return res.status(429).json({ error: 'Probaste muchas veces seguidas. Esperá unos minutos.' });
  const b = req.body || {};
  const nombre = String(b.nombre || '').replace(/\s+/g, ' ').trim().slice(0, 60), yo = nombreAmigo(b.organiza);
  if (nombre.length < 2) return res.status(400).json({ error: 'Ponele un nombre al grupo (ej: Las chicas del trabajo)' });
  if (yo.length < 2) return res.status(400).json({ error: 'Escribí tu nombre' });
  const pres = num(b.presupuesto) > 0 ? Math.min(Math.round(num(b.presupuesto)), 100000000) : null;
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(b.fecha || '')) ? b.fecha : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let g = null;
    for (let i = 0; i < 8 && !g; i++) g = (await client.query(`INSERT INTO tienda_amigos (codigo, admin_token, nombre, presupuesto, fecha) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (codigo) DO NOTHING RETURNING *`,
      [codigoAmigo(), tokenAmigo(), nombre, pres, fecha])).rows[0];
    if (!g) throw new Error('sin codigo');
    const token = tokenAmigo();
    await client.query('INSERT INTO tienda_amigos_part (grupo_id, nombre, token, organiza) VALUES ($1, $2, $3, TRUE)', [g.id, yo, token]);
    await client.query('COMMIT');
    res.json({ codigo: g.codigo, admin: g.admin_token, token });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[tienda] amigo crear:', e.message);
    res.status(500).json({ error: 'No se pudo crear el grupo. Probá de nuevo.' });
  } finally { client.release(); }
});
router.get('/:slug/amigo/:codigo', async (req, res) => {
  if (!amigoActivo(req, res)) return;
  try {
    const g = await grupoAmigo(req.params.codigo);
    if (!g) return res.status(404).json({ error: 'No encontramos ese grupo. Revisá el link.' });
    const v = await vistaAmigo(g, req.query.t, req.query.a);
    // La primera vez que ve a quién le tocó queda anotado (la que organiza ve quiénes ya lo vieron, no a quién)
    if (v.amiga && req.query.visto) await pool.query('UPDATE tienda_amigos_part SET visto_en = COALESCE(visto_en, NOW()) WHERE token = $1', [String(req.query.t)]);
    res.json(v);
  } catch (e) { console.error('[tienda] amigo ver:', e.message); res.status(500).json({ error: 'No se pudo abrir el grupo' }); }
});
router.post('/:slug/amigo/:codigo/unirse', async (req, res) => {
  if (!amigoActivo(req, res)) return;
  if (demasiadosAmigo(ipDe(req))) return res.status(429).json({ error: 'Probaste muchas veces seguidas. Esperá unos minutos.' });
  const nombre = nombreAmigo((req.body || {}).nombre);
  if (nombre.length < 2) return res.status(400).json({ error: 'Escribí tu nombre' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const g = (await client.query('SELECT * FROM tienda_amigos WHERE codigo = $1 FOR UPDATE', [String(req.params.codigo || '').toUpperCase().slice(0, 12)])).rows[0];
    if (!g) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'No encontramos ese grupo. Revisá el link.' }); }
    if (g.sorteado_en) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Este grupo ya hizo el sorteo: pedile a quien lo armó que te sume en otro.' }); }
    const parts = (await client.query('SELECT nombre FROM tienda_amigos_part WHERE grupo_id = $1', [g.id])).rows;
    if (parts.length >= AMIGO_MAX) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'El grupo ya está completo (' + AMIGO_MAX + ' personas)' }); }
    if (parts.some(x => x.nombre.toLowerCase() === nombre.toLowerCase())) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Ya hay una "' + nombre + '" en el grupo. Sumá tu apellido o un apodo así no se confunden.' }); }
    const token = tokenAmigo();
    await client.query('INSERT INTO tienda_amigos_part (grupo_id, nombre, token) VALUES ($1, $2, $3)', [g.id, nombre, token]);
    await client.query('COMMIT');
    res.json({ token, ...(await vistaAmigo(g, token)) });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[tienda] amigo unirse:', e.message);
    res.status(500).json({ error: 'No se pudo sumar. Probá de nuevo.' });
  } finally { client.release(); }
});
// Su lista de deseos: productos publicados de la tienda (hasta 12) y una nota (ej: "piel grasa, nada con perfume")
router.put('/:slug/amigo/:codigo/yo', async (req, res) => {
  if (!amigoActivo(req, res)) return;
  try {
    const b = req.body || {};
    const g = await grupoAmigo(req.params.codigo);
    if (!g) return res.status(404).json({ error: 'No encontramos ese grupo' });
    const ids = [...new Set((Array.isArray(b.deseos) ? b.deseos : []).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 12);
    const ok = ids.length ? (await pool.query('SELECT producto_id FROM tienda_productos WHERE publicado AND producto_id = ANY($1::int[])', [ids])).rows.map(x => Number(x.producto_id)) : [];
    const r = await pool.query('UPDATE tienda_amigos_part SET deseos = $3, nota = $4 WHERE grupo_id = $1 AND token = $2 RETURNING id',
      [g.id, String(b.t || ''), ids.filter(x => ok.includes(x)), String(b.nota || '').trim().slice(0, 300) || null]);
    if (!r.rows.length) return res.status(403).json({ error: 'Tu link no es de este grupo' });
    res.json(await vistaAmigo(g, b.t, b.a));
  } catch (e) { console.error('[tienda] amigo lista:', e.message); res.status(500).json({ error: 'No se pudo guardar tu lista' }); }
});
// Solo la que lo armó: sacar a alguien (antes del sorteo) y hacer el sorteo
router.delete('/:slug/amigo/:codigo/part/:id', async (req, res) => {
  if (!amigoActivo(req, res)) return;
  try {
    const g = await grupoAmigo(req.params.codigo);
    if (!g || String((req.body || {}).a || req.query.a || '') !== g.admin_token) return res.status(403).json({ error: 'Solo quien armó el grupo puede sacar gente' });
    if (g.sorteado_en) return res.status(400).json({ error: 'El sorteo ya se hizo' });
    await pool.query('DELETE FROM tienda_amigos_part WHERE id = $1 AND grupo_id = $2 AND NOT organiza', [Number(req.params.id), g.id]);
    res.json(await vistaAmigo(g, req.query.t, g.admin_token));
  } catch (e) { console.error('[tienda] amigo sacar:', e.message); res.status(500).json({ error: 'No se pudo' }); }
});
router.post('/:slug/amigo/:codigo/sortear', async (req, res) => {
  if (!amigoActivo(req, res)) return;
  const b = req.body || {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const g = (await client.query('SELECT * FROM tienda_amigos WHERE codigo = $1 FOR UPDATE', [String(req.params.codigo || '').toUpperCase().slice(0, 12)])).rows[0];
    if (!g || String(b.a || '') !== g.admin_token) { await client.query('ROLLBACK'); return res.status(403).json({ error: 'Solo quien armó el grupo puede hacer el sorteo' }); }
    if (g.sorteado_en) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'El sorteo ya se hizo' }); }
    const ids = (await client.query('SELECT id FROM tienda_amigos_part WHERE grupo_id = $1', [g.id])).rows.map(x => x.id);
    if (ids.length < 3) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Tienen que ser al menos 3 para sortear' }); }
    // Mezcla (Fisher-Yates con números al azar seguros) y ronda: cada una le regala a la siguiente
    for (let i = ids.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [ids[i], ids[j]] = [ids[j], ids[i]]; }
    for (let i = 0; i < ids.length; i++) await client.query('UPDATE tienda_amigos_part SET asignado_id = $2 WHERE id = $1', [ids[i], ids[(i + 1) % ids.length]]);
    await client.query('UPDATE tienda_amigos SET sorteado_en = NOW() WHERE id = $1', [g.id]);
    await client.query('COMMIT');
    res.json(await vistaAmigo({ ...g, sorteado_en: new Date() }, b.t, b.a));
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[tienda] amigo sortear:', e.message);
    res.status(500).json({ error: 'No se pudo hacer el sorteo. Probá de nuevo.' });
  } finally { client.release(); }
});

module.exports = router;
