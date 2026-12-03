// "Tu año en Lumiere" (estilo Wrapped): los números lindos del año para armar un carrusel de Instagram.
// No muestra plata: solo cantidades (productos, compras, clientes) y los favoritos del año.
const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { esVentaWeb } = require('../lib/tiendaWeb');

const esJefe = (req) => req.usuario && ['jefe', 'admin', 'administrativo'].includes(req.usuario.rol);
// Fechas guardadas en UTC: se pasan a hora argentina para saber el mes, el día y la hora
const AR = (col) => `(((${col}) AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'America/Argentina/Buenos_Aires')`;
const VALIDA = `COALESCE(v.anulada, FALSE) = FALSE
  AND (COALESCE(v.es_preventa, FALSE) = FALSE OR v.estado_pago = 'confirmada')
  AND COALESCE(v.canal, '') <> 'prueba'`;
const n = (x) => Number(x) || 0;

router.get('/', async (req, res) => {
  if (!esJefe(req)) return res.status(403).json({ error: 'Solo el dueño o la administración puede ver el resumen del año' });
  try {
    const anio = Math.min(2100, Math.max(2020, parseInt(req.query.anio) || new Date().getFullYear()));
    const params = [anio];
    let filtroLocal = '';
    const local = parseInt(req.query.local_id);
    if (local) { params.push(local); filtroLocal = ` AND v.local_id = $2`; }
    const base = `FROM ventas v WHERE ${VALIDA} AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $1${filtroLocal}`;
    const web = await esVentaWeb('v');
    const q = (sql) => pool.query(sql, params).then(r => r.rows);
    const [tot, items, top, marcas, cats, meses, dias, horas, diaTop, nuevos, conf] = await Promise.all([
      q(`SELECT COUNT(*)::int AS compras, COUNT(DISTINCT v.cliente_id)::int AS clientes, COUNT(*) FILTER (WHERE ${web})::int AS online ${base}`),
      q(`SELECT COALESCE(SUM(i.cantidad), 0)::int AS unidades, COUNT(DISTINCT i.producto_id)::int AS distintos
         FROM venta_items i JOIN ventas v ON v.id = i.venta_id WHERE ${VALIDA} AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $1${filtroLocal}`),
      q(`SELECT p.id, p.nombre, p.marca, SUM(i.cantidad)::int AS unidades
         FROM venta_items i JOIN ventas v ON v.id = i.venta_id JOIN productos p ON p.id = i.producto_id
         WHERE ${VALIDA} AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $1${filtroLocal}
         GROUP BY p.id, p.nombre, p.marca ORDER BY SUM(i.cantidad) DESC, p.nombre LIMIT 5`),
      q(`SELECT TRIM(p.marca) AS nombre, SUM(i.cantidad)::int AS unidades
         FROM venta_items i JOIN ventas v ON v.id = i.venta_id JOIN productos p ON p.id = i.producto_id
         WHERE ${VALIDA} AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $1${filtroLocal} AND COALESCE(TRIM(p.marca), '') <> ''
         GROUP BY TRIM(p.marca) ORDER BY SUM(i.cantidad) DESC LIMIT 3`),
      q(`SELECT TRIM(p.categoria) AS nombre, SUM(i.cantidad)::int AS unidades
         FROM venta_items i JOIN ventas v ON v.id = i.venta_id JOIN productos p ON p.id = i.producto_id
         WHERE ${VALIDA} AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $1${filtroLocal} AND COALESCE(TRIM(p.categoria), '') <> ''
         GROUP BY TRIM(p.categoria) ORDER BY SUM(i.cantidad) DESC LIMIT 3`),
      q(`SELECT EXTRACT(MONTH FROM ${AR('v.creado_en')})::int AS mes, COUNT(*)::int AS compras ${base} GROUP BY 1 ORDER BY 2 DESC LIMIT 1`),
      q(`SELECT EXTRACT(ISODOW FROM ${AR('v.creado_en')})::int AS dia, COUNT(*)::int AS compras ${base} GROUP BY 1 ORDER BY 2 DESC LIMIT 1`),
      q(`SELECT EXTRACT(HOUR FROM ${AR('v.creado_en')})::int AS hora, COUNT(*)::int AS compras ${base} GROUP BY 1 ORDER BY 2 DESC LIMIT 1`),
      q(`SELECT to_char(${AR('v.creado_en')}, 'YYYY-MM-DD') AS fecha, COUNT(*)::int AS compras ${base} GROUP BY 1 ORDER BY 2 DESC LIMIT 1`),
      pool.query(`SELECT COUNT(*)::int AS n FROM clientes WHERE EXTRACT(YEAR FROM ${AR('creado_en')}) = $1`, [anio]).then(r => r.rows).catch(() => [{ n: 0 }]),
      pool.query(`SELECT nombre_negocio, logo_url FROM configuracion_negocio LIMIT 1`).then(r => r.rows).catch(() => []),
    ]);
    // Fotos de los 5 más vendidos (las mismas de la tienda), para dibujarlas en las imágenes
    const ids = top.map(x => x.id);
    const fotos = ids.length ? await pool.query(`SELECT producto_id, imagen FROM producto_imagenes WHERE producto_id = ANY($1::int[])`, [ids])
      .then(r => Object.fromEntries(r.rows.filter(x => /^data:image\//.test(x.imagen || '')).map(x => [x.producto_id, x.imagen]))).catch(() => ({})) : {};
    const t = tot[0] || {};
    res.json({
      anio, tipo: 'negocio',
      negocio: (conf[0] && conf[0].nombre_negocio) || (req.negocio && req.negocio.nombre) || '',
      logo: (conf[0] && conf[0].logo_url) || null,
      compras: n(t.compras), clientes: n(t.clientes), online: n(t.online),
      unidades: n(items[0] && items[0].unidades), productos_distintos: n(items[0] && items[0].distintos),
      clientes_nuevos: n(nuevos[0] && nuevos[0].n),
      top: top.map(x => ({ id: x.id, nombre: x.nombre, marca: x.marca || '', unidades: n(x.unidades), foto: fotos[x.id] || null })),
      marcas, categorias: cats,
      mes_top: meses[0] || null, dia_top: dias[0] || null, hora_top: horas[0] || null, fecha_top: diaTop[0] || null,
    });
  } catch (e) {
    console.error('[wrapped]', e.message);
    res.status(500).json({ error: 'No se pudo armar el resumen del año' });
  }
});

// ---- El año de una clienta ----
// Lo que compró en el año (en los locales y online): cuántos productos, sus favoritos, su marca, su mes,
// la primera compra y si está entre las que más compraron. Tampoco muestra plata.
async function datosClienta(clienteId, anio) {
  const p = [clienteId, anio];
  const base = `FROM ventas v WHERE ${VALIDA} AND v.cliente_id = $1 AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $2`;
  const items = `FROM venta_items i JOIN ventas v ON v.id = i.venta_id JOIN productos p ON p.id = i.producto_id
    WHERE ${VALIDA} AND v.cliente_id = $1 AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $2`;
  const q = (sql) => pool.query(sql, p).then(r => r.rows);
  const [cli, tot, uni, top, marcas, cats, meses, rank] = await Promise.all([
    pool.query('SELECT nombre FROM clientes WHERE id = $1', [clienteId]).then(r => r.rows),
    q(`SELECT COUNT(*)::int AS compras, COUNT(DISTINCT ${AR('v.creado_en')}::date)::int AS dias, MIN(to_char(${AR('v.creado_en')}, 'YYYY-MM-DD')) AS primera ${base}`),
    q(`SELECT COALESCE(SUM(i.cantidad), 0)::int AS unidades, COUNT(DISTINCT i.producto_id)::int AS distintos ${items}`),
    q(`SELECT p.id, p.nombre, p.marca, SUM(i.cantidad)::int AS unidades ${items} GROUP BY p.id, p.nombre, p.marca ORDER BY SUM(i.cantidad) DESC, MAX(v.creado_en) DESC LIMIT 3`),
    q(`SELECT TRIM(p.marca) AS nombre, SUM(i.cantidad)::int AS unidades ${items} AND COALESCE(TRIM(p.marca), '') <> '' GROUP BY TRIM(p.marca) ORDER BY SUM(i.cantidad) DESC LIMIT 3`),
    q(`SELECT TRIM(p.categoria) AS nombre, SUM(i.cantidad)::int AS unidades ${items} AND COALESCE(TRIM(p.categoria), '') <> '' GROUP BY TRIM(p.categoria) ORDER BY SUM(i.cantidad) DESC LIMIT 3`),
    q(`SELECT EXTRACT(MONTH FROM ${AR('v.creado_en')})::int AS mes, COUNT(*)::int AS compras ${base} GROUP BY 1 ORDER BY 2 DESC, 1 DESC LIMIT 1`),
    // en qué puesto está entre las clientas que compraron en el año (por cantidad de compras)
    pool.query(`WITH c AS (SELECT v.cliente_id, COUNT(*) AS n FROM ventas v WHERE ${VALIDA} AND v.cliente_id IS NOT NULL AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $2 GROUP BY v.cliente_id)
      SELECT (SELECT COUNT(*) FROM c)::int AS total, (SELECT COUNT(*) FROM c WHERE n > COALESCE((SELECT n FROM c WHERE cliente_id = $1), 0))::int AS antes`, p).then(r => r.rows),
  ]);
  if (!cli.length) return null;
  const t = tot[0] || {}, r = rank[0] || {};
  const ids = top.map(x => x.id);
  const fotos = ids.length ? await pool.query('SELECT producto_id, imagen FROM producto_imagenes WHERE producto_id = ANY($1::int[])', [ids])
    .then(x => Object.fromEntries(x.rows.filter(y => /^data:image\//.test(y.imagen || '')).map(y => [y.producto_id, y.imagen]))).catch(() => ({})) : {};
  const conf = await pool.query('SELECT nombre_negocio FROM configuracion_negocio LIMIT 1').then(x => x.rows[0] || {}).catch(() => ({}));
  const pct = n(t.compras) && n(r.total) >= 10 ? Math.max(1, Math.ceil((n(r.antes) + 1) / n(r.total) * 100)) : null;
  return {
    anio, tipo: 'clienta', negocio: conf.nombre_negocio || '', nombre: String(cli[0].nombre || '').trim().split(/\s+/)[0] || '',
    compras: n(t.compras), dias: n(t.dias), primera: t.primera || null,
    unidades: n(uni[0] && uni[0].unidades), productos_distintos: n(uni[0] && uni[0].distintos),
    top: top.map(x => ({ id: x.id, nombre: x.nombre, marca: x.marca || '', unidades: n(x.unidades), foto: fotos[x.id] || null })),
    marcas, categorias: cats, mes_top: meses[0] || null,
    top_pct: pct && pct <= 30 ? pct : null,
  };
}

// Para elegir una clienta: las que más compraron en el año (o las que coinciden con la búsqueda)
router.get('/clientas', async (req, res) => {
  if (!esJefe(req)) return res.status(403).json({ error: 'Sin permiso' });
  try {
    const anio = Math.min(2100, Math.max(2020, parseInt(req.query.anio) || new Date().getFullYear()));
    const b = String(req.query.q || '').trim();
    const params = [anio];
    let filtro = '';
    if (b) { params.push('%' + b + '%'); filtro = ` AND (c.nombre ILIKE $2 OR c.telefono ILIKE $2 OR c.cuit_dni ILIKE $2)`; }
    const r = await pool.query(`SELECT c.id, c.nombre, c.telefono, COUNT(*)::int AS compras FROM ventas v JOIN clientes c ON c.id = v.cliente_id
      WHERE ${VALIDA} AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $1${filtro} GROUP BY c.id, c.nombre, c.telefono ORDER BY COUNT(*) DESC, c.nombre LIMIT 30`, params);
    res.json(r.rows);
  } catch (e) { console.error('[wrapped clientas]', e.message); res.status(500).json({ error: 'No se pudo buscar' }); }
});
router.get('/clienta/:id', async (req, res) => {
  if (!esJefe(req)) return res.status(403).json({ error: 'Sin permiso' });
  try {
    const anio = Math.min(2100, Math.max(2020, parseInt(req.query.anio) || new Date().getFullYear()));
    const d = await datosClienta(parseInt(req.params.id), anio);
    if (!d) return res.status(404).json({ error: 'No encontramos a esa clienta' });
    res.json(d);
  } catch (e) { console.error('[wrapped clienta]', e.message); res.status(500).json({ error: 'No se pudo armar su resumen' }); }
});

module.exports = router;
module.exports.datosClienta = datosClienta;
