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
      // Clientas nuevas: no cuenta la carga inicial (cuando el negocio empezó a usar Lumiere y pasó sus clientas, todas quedan con la misma fecha)
      pool.query(`SELECT COUNT(*)::int AS n FROM clientes WHERE EXTRACT(YEAR FROM ${AR('creado_en')}) = $1 AND creado_en > (SELECT MIN(creado_en) FROM clientes) + INTERVAL '15 days'`, [anio]).then(r => r.rows).catch(() => [{ n: 0 }]),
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
      logo: (conf[0] && conf[0].logo_url) || null, ...marcaDe(req.negocio && req.negocio.id),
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
// Lo suyo del año (en los locales y online): sus productos (con foto), su marca y categoría, su local,
// su nivel y sus puntos, su tipo de piel, sus reseñas y algo para recomendarle. Tampoco muestra plata.
// Ojo: Lumiere puede tener datos desde hace poco (ej. desde julio): no se habla de "tu primera compra"
// ni de "desde cuándo es clienta", porque puede serlo de mucho antes.
async function datosClienta(clienteId, anio, negocioId) {
  const p = [clienteId, anio];
  const base = `FROM ventas v WHERE ${VALIDA} AND v.cliente_id = $1 AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $2`;
  const items = `FROM venta_items i JOIN ventas v ON v.id = i.venta_id JOIN productos p ON p.id = i.producto_id
    WHERE ${VALIDA} AND v.cliente_id = $1 AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $2`;
  const q = (sql) => pool.query(sql, p).then(r => r.rows);
  const opc = (pr) => pr.catch(() => []);
  const web = await esVentaWeb('v').catch(() => 'FALSE');
  const [cli, tot, uni, top, marcas, cats, meses, rank, lugares, resenas] = await Promise.all([
    pool.query('SELECT * FROM clientes WHERE id = $1', [clienteId]).then(r => r.rows),
    q(`SELECT COUNT(*)::int AS compras, COUNT(DISTINCT ${AR('v.creado_en')}::date)::int AS dias ${base}`),
    q(`SELECT COALESCE(SUM(i.cantidad), 0)::int AS unidades, COUNT(DISTINCT i.producto_id)::int AS distintos ${items}`),
    q(`SELECT p.id, p.nombre, p.marca, p.categoria, SUM(i.cantidad)::int AS unidades, COUNT(DISTINCT v.id)::int AS veces ${items}
       GROUP BY p.id, p.nombre, p.marca, p.categoria ORDER BY SUM(i.cantidad) DESC, MAX(v.creado_en) DESC LIMIT 4`),
    q(`SELECT TRIM(p.marca) AS nombre, SUM(i.cantidad)::int AS unidades ${items} AND COALESCE(TRIM(p.marca), '') <> '' GROUP BY TRIM(p.marca) ORDER BY SUM(i.cantidad) DESC LIMIT 3`),
    q(`SELECT TRIM(p.categoria) AS nombre, SUM(i.cantidad)::int AS unidades ${items} AND COALESCE(TRIM(p.categoria), '') <> '' GROUP BY TRIM(p.categoria) ORDER BY SUM(i.cantidad) DESC LIMIT 3`),
    q(`SELECT EXTRACT(MONTH FROM ${AR('v.creado_en')})::int AS mes, COUNT(*)::int AS compras ${base} GROUP BY 1 ORDER BY 2 DESC, 1 DESC LIMIT 1`),
    // en qué puesto está entre las clientas que compraron en el año (por cantidad de compras)
    pool.query(`WITH c AS (SELECT v.cliente_id, COUNT(*) AS n FROM ventas v WHERE ${VALIDA} AND v.cliente_id IS NOT NULL AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $2 GROUP BY v.cliente_id)
      SELECT (SELECT COUNT(*) FROM c)::int AS total, (SELECT COUNT(*) FROM c WHERE n > COALESCE((SELECT n FROM c WHERE cliente_id = $1), 0))::int AS antes`, p).then(r => r.rows),
    // dónde compra: online o en qué local
    opc(q(`SELECT CASE WHEN ${web} THEN 'online' ELSE COALESCE(l.nombre, '') END AS lugar, COUNT(*)::int AS compras
       FROM ventas v LEFT JOIN locales l ON l.id = v.local_id WHERE ${VALIDA} AND v.cliente_id = $1 AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $2 GROUP BY 1 ORDER BY 2 DESC`)),
    opc(q(`SELECT COUNT(*)::int AS n FROM tienda_resenas WHERE cliente_id = $1 AND EXTRACT(YEAR FROM ${AR('creado_en')}) = $2`)),
  ]);
  if (!cli.length) return null;
  const c = cli[0], t = tot[0] || {}, r = rank[0] || {};
  // Algo para recomendarle: lo más vendido del año en su categoría favorita (con stock) que ella todavía no compró
  const catFav = cats[0] && cats[0].nombre;
  const reco = catFav ? await opc(pool.query(`SELECT p.id, p.nombre, p.marca FROM venta_items i JOIN ventas v ON v.id = i.venta_id JOIN productos p ON p.id = i.producto_id
      WHERE ${VALIDA} AND EXTRACT(YEAR FROM ${AR('v.creado_en')}) = $2 AND TRIM(p.categoria) = $3 AND COALESCE(p.activo, TRUE)
        AND COALESCE(p.stock, 0) + COALESCE(p.stock_rg, 0) + COALESCE(p.stock_ush, 0) > 0
        AND p.id NOT IN (SELECT i2.producto_id FROM venta_items i2 JOIN ventas v2 ON v2.id = i2.venta_id WHERE v2.cliente_id = $1)
      GROUP BY p.id, p.nombre, p.marca ORDER BY SUM(i.cantidad) DESC LIMIT 1`, [clienteId, anio, catFav]).then(x => x.rows)) : [];
  const ids = [...top.map(x => x.id), ...reco.map(x => x.id)];
  const fotos = ids.length ? await pool.query('SELECT producto_id, imagen FROM producto_imagenes WHERE producto_id = ANY($1::int[]) ORDER BY actualizado_en', [ids])
    .then(x => Object.fromEntries(x.rows.filter(y => /^data:image\//.test(y.imagen || '')).map(y => [y.producto_id, y.imagen]))).catch(() => ({})) : {};
  const conf = await pool.query('SELECT nombre_negocio FROM configuracion_negocio LIMIT 1').then(x => x.rows[0] || {}).catch(() => ({}));
  const pct = n(t.compras) && n(r.total) >= 10 ? Math.max(1, Math.ceil((n(r.antes) + 1) / n(r.total) * 100)) : null;
  let piel = null; try { const pp = typeof c.perfil_piel === 'string' ? JSON.parse(c.perfil_piel) : c.perfil_piel; piel = (pp && pp.piel) || null; } catch (e) { /* sin perfil */ }
  return {
    anio, tipo: 'clienta', negocio: conf.nombre_negocio || '', ...marcaDe(negocioId),
    nombre: String(c.nombre || '').trim().split(/\s+/)[0] || '',
    compras: n(t.compras), dias: n(t.dias),
    unidades: n(uni[0] && uni[0].unidades), productos_distintos: n(uni[0] && uni[0].distintos),
    top: top.map(x => ({ id: x.id, nombre: x.nombre, marca: x.marca || '', categoria: x.categoria || '', unidades: n(x.unidades), veces: n(x.veces), foto: fotos[x.id] || null })),
    marcas, categorias: cats, mes_top: meses[0] || null,
    lugares: lugares.filter(x => x.lugar).map(x => ({ lugar: x.lugar, compras: n(x.compras) })),
    nivel: c.nivel || null, puntos: n(c.puntos), piel, resenas: n(resenas[0] && resenas[0].n),
    reco: reco[0] ? { id: reco[0].id, nombre: reco[0].nombre, marca: reco[0].marca || '', foto: fotos[reco[0].id] || null } : null,
    top_pct: pct && pct <= 30 ? pct : null,
  };
}
// La marca de Girasoles (negocio 1) tiene su flor y su logo propios; los demás negocios usan su logo cargado
const marcaDe = (negocioId) => Number(negocioId || 1) === 1 ? { flor: '/logos/girasoles-flor.svg', logo_marca: '/logos/girasoles-logo.svg' } : {};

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
    const d = await datosClienta(parseInt(req.params.id), anio, req.negocio && req.negocio.id);
    if (!d) return res.status(404).json({ error: 'No encontramos a esa clienta' });
    res.json(d);
  } catch (e) { console.error('[wrapped clienta]', e.message); res.status(500).json({ error: 'No se pudo armar su resumen' }); }
});

module.exports = router;
module.exports.datosClienta = datosClienta;
