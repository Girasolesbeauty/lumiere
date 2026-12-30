const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { recalcularNivel } = require('../lib/niveles');

const { quien, puede } = require('../lib/quien');

// El permiso se controla aca, con la sesion: antes se usaba lo que mandaba la pantalla
// ("usuario_rol", "puede_anular") y si no mandaba nada, cualquiera podia anular.
// Quien anula tambien sale de la sesion (queda registrado en la anulacion).
const validar = async (req) => {
  const { motivo } = req.body || {};
  if (!motivo || !String(motivo).trim()) return 'El motivo es obligatorio';
  if (!(await puede(req, 'ventas.anular'))) return 'No tenés permiso para anular';
  const yo = await quien(req);
  req.body.usuario_id = yo.id;
  req.body.usuario_nombre = yo.nombre;
  return null;
};

const registrarAnulacion = async (client, tipo, refId, refCodigo, motivo, usuarioId, usuarioNombre, detalle) => {
  await client.query(
    `INSERT INTO anulaciones (tipo, referencia_id, referencia_codigo, motivo, usuario_id, usuario_nombre, detalle_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tipo, refId, refCodigo || null, motivo.trim(), usuarioId || null, usuarioNombre || null, detalle ? JSON.stringify(detalle) : null]
  );
};

router.post('/venta/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const err = await validar(req); if (err) return res.status(err.startsWith('No tenés permiso') ? 403 : 400).json({ error: err });
    await client.query('BEGIN');
    const { motivo, usuario_id, usuario_nombre } = req.body;
    const ventaRes = await client.query('SELECT * FROM ventas WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (ventaRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Venta no encontrada' }); }
    const venta = ventaRes.rows[0];
    if (venta.anulada) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Esta venta ya fue anulada' }); }

    const items = await client.query('SELECT * FROM venta_items WHERE venta_id = $1', [venta.id]);
    for (const it of items.rows) {
      if (!it.producto_id) continue; // linea de ajuste, no tiene stock
      if (venta.es_preventa === true && venta.estado_pago === 'reservado') {
        if (venta.preventa_local === 2) {
          await client.query('UPDATE productos SET reservado_ush = GREATEST(COALESCE(reservado_ush,0)-$1,0) WHERE id=$2', [it.cantidad, it.producto_id]);
        } else {
          await client.query('UPDATE productos SET reservado_rg = GREATEST(COALESCE(reservado_rg,0)-$1,0) WHERE id=$2', [it.cantidad, it.producto_id]);
        }
      } else {
        // Vuelve al stock del LOCAL donde se desconto (antes sumaba solo al "stock" total y el
        // local seguia viendolo agotado). Una preventa entregada descuenta del local de la preventa.
        const localStock = venta.es_preventa === true ? venta.preventa_local : venta.local_id;
        const col = Number(localStock) === 2 ? 'stock_ush' : 'stock_rg';
        if (it.variante_id) {
          await client.query(`UPDATE producto_variantes SET ${col} = COALESCE(${col}, 0) + $1 WHERE id = $2`, [it.cantidad, it.variante_id]);
        } else {
          await client.query(
            `UPDATE productos SET ${col} = COALESCE(${col}, 0) + $1, stock = COALESCE(stock_rg, 0) + COALESCE(stock_ush, 0) + $1 WHERE id = $2`,
            [it.cantidad, it.producto_id]);
        }
      }
    }

    await client.query(
      `UPDATE movimientos_caja SET anulado = TRUE, anulado_en = NOW(), anulado_por = $1, motivo_anulacion = $2
       WHERE referencia = $3 AND anulado = FALSE`,
      [usuario_nombre || null, motivo.trim(), venta.numero_factura]
    );

    // Si esa venta habia acreditado efectivo en Caja automaticamente, revertirlo tambien
    await client.query(
      `UPDATE movimientos_caja_efectivo SET anulado = TRUE
       WHERE concepto = $1 AND tipo = 'ingreso' AND (anulado = FALSE OR anulado IS NULL)`,
      ['Venta ' + venta.numero_factura]
    );

    // Si se habia vendido en cuenta corriente, esa deuda se cancela
    const hayCC = await client.query(`SELECT to_regclass('cc_movimientos') AS t`);
    if (hayCC.rows[0].t) {
      await client.query(`UPDATE cc_movimientos SET anulado = TRUE, nota = COALESCE(nota || ' · ', '') || 'Venta anulada' WHERE venta_id = $1 AND anulado = FALSE`, [venta.id]);
    }

    if (venta.cliente_id && parseFloat(venta.total) > 0) {
      const puntosDevolver = Math.floor(parseFloat(venta.total) / 100);
      await client.query(
        'UPDATE clientes SET puntos = GREATEST(puntos - $1, 0), total_compras = GREATEST(total_compras - $2, 0) WHERE id = $3',
        [puntosDevolver, parseFloat(venta.total), venta.cliente_id]
      );
    }
    // Pedido online de un dia de puntos extra (ej. domingo): tambien se sacan los puntos extra que se le dieron
    const hayTienda = await client.query(`SELECT to_regclass('tienda_pedidos') AS t, (SELECT 1 FROM information_schema.columns WHERE table_name = 'tienda_pedidos' AND column_name = 'puntos_extra_dados' AND table_schema = ANY(current_schemas(false)) LIMIT 1) AS c`);
    if (hayTienda.rows[0].t && hayTienda.rows[0].c) {
      const extras = (await client.query(`SELECT id, cliente_id, puntos_extra_dados FROM tienda_pedidos WHERE venta_id = $1 AND COALESCE(puntos_extra_dados, 0) > 0 FOR UPDATE`, [venta.id])).rows;
      for (const x of extras) {
        await client.query('UPDATE tienda_pedidos SET puntos_extra_dados = 0 WHERE id = $1', [x.id]);
        const cli = x.cliente_id || venta.cliente_id;
        if (cli) await client.query('UPDATE clientes SET puntos = GREATEST(COALESCE(puntos, 0) - $1, 0) WHERE id = $2', [x.puntos_extra_dados, cli]);
      }
    }

    const montoGC = parseFloat(venta.monto_gift_card) || 0;
    if (montoGC > 0) {
      const movGC = await client.query(
        `SELECT gift_card_id FROM gift_card_movimientos WHERE venta_id = $1 AND tipo = 'canje' LIMIT 1`,
        [venta.id]
      );
      if (movGC.rows.length > 0) {
        const gcId = movGC.rows[0].gift_card_id;
        await client.query('UPDATE gift_cards SET saldo = saldo + $1, estado = $2 WHERE id = $3',
          [montoGC, 'activa', gcId]);
        await client.query(
          `INSERT INTO gift_card_movimientos (gift_card_id, tipo, importe, saldo_resultante, venta_id, usuario_id)
           SELECT $1, 'devolucion', $2, saldo, $3, $4 FROM gift_cards WHERE id = $1`,
          [gcId, montoGC, venta.id, usuario_id || null]
        );
      }
    }

    await client.query(
      `UPDATE ventas SET anulada = TRUE, anulada_en = NOW(), anulada_por = $1, motivo_anulacion = $2 WHERE id = $3`,
      [usuario_nombre || null, motivo.trim(), venta.id]
    );
    // Sin esta venta, lo que compro en total baja: se recalcula el nivel
    if (venta.cliente_id) await recalcularNivel(client, venta.cliente_id);

    await registrarAnulacion(client, 'venta', venta.id, venta.numero_factura, motivo, usuario_id, usuario_nombre, { total: venta.total });
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al anular venta: ' + error.message });
  } finally { client.release(); }
});

router.post('/giftcard/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const err = await validar(req); if (err) return res.status(err.startsWith('No tenés permiso') ? 403 : 400).json({ error: err });
    await client.query('BEGIN');
    const { motivo, usuario_id, usuario_nombre } = req.body;
    const gcRes = await client.query('SELECT * FROM gift_cards WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (gcRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Gift card no encontrada' }); }
    const gc = gcRes.rows[0];
    if (gc.anulada) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Ya esta anulada' }); }

    await client.query(
      `UPDATE movimientos_caja SET anulado = TRUE, anulado_en = NOW(), anulado_por = $1, motivo_anulacion = $2
       WHERE referencia = $3 AND tipo = 'I' AND anulado = FALSE`,
      [usuario_nombre || null, motivo.trim(), gc.codigo]
    );

    await client.query(
      `UPDATE gift_cards SET anulada = TRUE, anulada_en = NOW(), anulada_por = $1, motivo_anulacion = $2, saldo = 0, estado = 'cancelada' WHERE id = $3`,
      [usuario_nombre || null, motivo.trim(), gc.id]
    );

    await registrarAnulacion(client, 'giftcard', gc.id, gc.codigo, motivo, usuario_id, usuario_nombre, { monto_inicial: gc.monto_inicial, saldo_al_anular: gc.saldo });
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al anular gift card: ' + error.message });
  } finally { client.release(); }
});

router.post('/movimiento/:id', async (req, res) => {
  try {
    const err = await validar(req); if (err) return res.status(err.startsWith('No tenés permiso') ? 403 : 400).json({ error: err });
    const { motivo, usuario_id, usuario_nombre } = req.body;

    // Buscar en ambas tablas
    let mov = null;
    let tabla = null;
    const res1 = await pool.query('SELECT * FROM movimientos_caja_efectivo WHERE id = $1', [req.params.id]);
    if (res1.rows.length > 0) { mov = res1.rows[0]; tabla = 'movimientos_caja_efectivo'; }
    else {
      const res2 = await pool.query('SELECT * FROM movimientos_caja WHERE id = $1', [req.params.id]);
      if (res2.rows.length > 0) { mov = res2.rows[0]; tabla = 'movimientos_caja'; }
    }

    if (!mov) return res.status(404).json({ error: 'Movimiento no encontrado' });
    if (mov.anulado) return res.status(400).json({ error: 'Ya esta anulado' });

    // Anular en la tabla donde se encontro
    await pool.query(
      `UPDATE ${tabla} SET anulado = TRUE, anulado_en = NOW(), anulado_por = $1, motivo_anulacion = $2 WHERE id = $3`,
      [usuario_nombre || null, motivo.trim(), req.params.id]
    );

    // Tambien anular en la otra tabla si existe con la misma referencia
    const otraTabla = tabla === 'movimientos_caja_efectivo' ? 'movimientos_caja' : 'movimientos_caja_efectivo';
    if (mov.referencia) {
      await pool.query(
        `UPDATE ${otraTabla} SET anulado = TRUE, anulado_en = NOW(), anulado_por = $1, motivo_anulacion = $2 WHERE referencia = $3 AND anulado = FALSE`,
        [usuario_nombre || null, motivo.trim(), mov.referencia]
      ).catch(() => {});
    }

    await pool.query(
      `INSERT INTO anulaciones (tipo, referencia_id, referencia_codigo, motivo, usuario_id, usuario_nombre, detalle_json)
       VALUES ('movimiento_caja', $1, $2, $3, $4, $5, $6)`,
      [mov.id, mov.referencia, motivo.trim(), usuario_id || null, usuario_nombre || null, JSON.stringify({ importe: mov.importe, tipo: mov.tipo })]
    );
    res.json({ ok: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al anular movimiento' });
  }
});

router.post('/ajuste-stock/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const err = await validar(req); if (err) return res.status(err.startsWith('No tenés permiso') ? 403 : 400).json({ error: err });
    await client.query('BEGIN');
    const { motivo, usuario_id, usuario_nombre } = req.body;
    const ajRes = await client.query('SELECT * FROM ajustes_stock WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (ajRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Ajuste no encontrado' }); }
    const aj = ajRes.rows[0];
    // Un ajuste se revierte una sola vez (antes se podia revertir varias veces y el stock se movia cada vez)
    if (/^REVERSION: /.test(aj.motivo || '')) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Esto ya es una reversión: no se puede revertir' }); }
    const yaRev = await client.query(`SELECT 1 FROM anulaciones WHERE tipo = 'ajuste_stock' AND referencia_id = $1 LIMIT 1`, [aj.id]);
    if (yaRev.rows.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Este ajuste ya fue revertido' }); }

    // El ajuste se hizo sobre el stock de UN local: la reversion va sobre ese mismo local.
    // (Antes tocaba solo el stock total y el del local quedaba con el ajuste puesto.)
    const col = Number(aj.local_id) === 2 ? 'stock_ush' : 'stock_rg';
    const otra = col === 'stock_ush' ? 'stock_rg' : 'stock_ush';
    const stockActual = (await client.query(`SELECT COALESCE(${col}, 0) AS s FROM productos WHERE id = $1 FOR UPDATE`, [aj.producto_id])).rows[0]?.s || 0;
    const nuevoStock = stockActual - aj.diferencia;
    if (nuevoStock < 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No se puede revertir, dejaria stock negativo' }); }

    await client.query(`UPDATE productos SET ${col} = $1, stock = COALESCE(${otra}, 0) + $1 WHERE id = $2`, [nuevoStock, aj.producto_id]);
    await client.query(
      `INSERT INTO ajustes_stock (producto_id, stock_anterior, stock_nuevo, diferencia, motivo, usuario_id, usuario_nombre, local_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [aj.producto_id, stockActual, nuevoStock, -aj.diferencia, 'REVERSION: ' + motivo.trim(), usuario_id || null, usuario_nombre || null, aj.local_id || 1]
    );
    await registrarAnulacion(client, 'ajuste_stock', aj.id, null, motivo, usuario_id, usuario_nombre, { producto_id: aj.producto_id, diferencia_original: aj.diferencia });
    await client.query('COMMIT');
    res.json({ ok: true, nuevo_stock: nuevoStock });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al revertir ajuste: ' + error.message });
  } finally { client.release(); }
});

router.post('/orden-ingreso/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const err = await validar(req); if (err) return res.status(err.startsWith('No tenés permiso') ? 403 : 400).json({ error: err });
    await client.query('BEGIN');
    const { motivo, usuario_id, usuario_nombre } = req.body;
    const ordRes = await client.query('SELECT * FROM ordenes_ingreso WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (ordRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Orden no encontrada' }); }
    const ord = ordRes.rows[0];
    if (ord.estado === 'anulada') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Ya esta anulada' }); }
    if (ord.estado === 'recibida' || ord.estado === 'pagada') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No se puede anular una orden ya recibida/pagada. Tene que ajustar el stock manualmente.' });
    }

    const items = await client.query('SELECT * FROM ordenes_ingreso_items WHERE orden_id = $1', [ord.id]);
    for (const it of items.rows) {
      if (it.producto_id) {
        await client.query(
          'UPDATE productos SET stock_transito_rg = GREATEST(COALESCE(stock_transito_rg,0) - $1, 0), stock_transito_ush = GREATEST(COALESCE(stock_transito_ush,0) - $2, 0) WHERE id = $3',
          [it.cantidad_rg || 0, it.cantidad_ush || 0, it.producto_id]
        );
      }
    }
    await client.query("UPDATE ordenes_ingreso SET estado = 'anulada' WHERE id = $1", [ord.id]);
    await registrarAnulacion(client, 'orden_ingreso', ord.id, ord.numero_factura, motivo, usuario_id, usuario_nombre, { total: ord.total });
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al anular orden: ' + error.message });
  } finally { client.release(); }
});

router.get('/', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM anulaciones ORDER BY creado_en DESC LIMIT 200');
    res.json(result.rows);
  } catch (error) { res.status(500).json({ error: 'Error al obtener anulaciones' }); }
});

module.exports = router;