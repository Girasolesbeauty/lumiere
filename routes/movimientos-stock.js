// Movimientos de stock: todo lo que entro y salio de cada producto en cada local, anotado solo
// por la base de datos (ver lib/stockRegistro.js). Lo ve el jefe o quien tenga el permiso.
const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { puede } = require('../lib/quien');

const fecha = (f) => /^\d{4}-\d{2}-\d{2}$/.test(String(f || '')) ? String(f) : null;

router.get('/', async (req, res) => {
  try {
    if (!(await puede(req, 'movimientos_stock.ver'))) return res.status(403).json({ error: 'No tenés permiso para ver los movimientos de stock' });
    const { t: hay, v: hayVar } = (await pool.query(`SELECT to_regclass('stock_movimientos') AS t, to_regclass('producto_variantes') AS v`)).rows[0];
    if (!hay) return res.json({ movimientos: [], desde_registro: null });
    const w = [], p = [];
    const add = (sql, v) => { p.push(v); w.push(sql.replace('$?', '$' + p.length)); };
    if (parseInt(req.query.producto_id) > 0) add('m.producto_id = $?', parseInt(req.query.producto_id));
    if (['1', '2'].includes(String(req.query.local_id))) add('m.local_id = $?', parseInt(req.query.local_id));
    if (parseInt(req.query.usuario_id) > 0) add('m.usuario_id = $?', parseInt(req.query.usuario_id));
    const d = fecha(req.query.desde), h = fecha(req.query.hasta);
    if (d) add(`(m.creado_en AT TIME ZONE 'America/Argentina/Buenos_Aires')::date >= $?`, d);
    if (h) add(`(m.creado_en AT TIME ZONE 'America/Argentina/Buenos_Aires')::date <= $?`, h);
    if (req.query.tipo === 'ajustes') w.push(`(m.ruta ~ '(ajustar-stock|ajustes-pendientes|controles-inventario|/productos/[0-9]+$|producto-variantes|SISTEMA)')`);
    if (req.query.tipo === 'salidas') w.push('m.diferencia < 0');
    if (req.query.tipo === 'entradas') w.push('m.diferencia > 0');
    const limite = Math.min(Math.max(parseInt(req.query.limite) || 300, 1), 2000);
    const r = await pool.query(`SELECT m.*, p.nombre AS producto_nombre, p.marca, u.nombre AS usuario_nombre, ${hayVar ? 'v.valor' : 'NULL'} AS variante_valor
      FROM stock_movimientos m
      LEFT JOIN productos p ON p.id = m.producto_id
      LEFT JOIN usuarios u ON u.id = m.usuario_id
      ${hayVar ? 'LEFT JOIN producto_variantes v ON v.id = m.variante_id' : ''}
      ${w.length ? 'WHERE ' + w.join(' AND ') : ''}
      ORDER BY m.creado_en DESC, m.id DESC LIMIT ${limite}`, p);
    const desde = (await pool.query('SELECT MIN(creado_en) AS d FROM stock_movimientos')).rows[0].d;
    res.json({ movimientos: r.rows, desde_registro: desde });
  } catch (e) {
    console.error('[movimientos stock]', e.message);
    res.status(500).json({ error: 'No se pudieron leer los movimientos de stock' });
  }
});

module.exports = router;
