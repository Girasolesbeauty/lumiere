const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { porNegocio } = require('../lib/contexto');
const multer = require('multer');
const { analizarFactura } = require('./facturas-proveedor');
const { recalcularTransito, revisarTransitoUnaVez } = require('../lib/transito');
const { quien, esJefe } = require('../lib/quien');
const subirFactura = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

// Fecha estimada de ingreso de la orden (la tienda online la muestra en los productos en preventa)
const conFechaEstimada = porNegocio(false);
const fechaOk = (f) => /^\d{4}-\d{2}-\d{2}$/.test(String(f || '')) ? String(f) : null;
router.use(async (req, res, next) => {
  if (!conFechaEstimada.get()) {
    try { await pool.query('ALTER TABLE ordenes_ingreso ADD COLUMN IF NOT EXISTS fecha_estimada DATE'); conFechaEstimada.set(true); } catch (e) {}
  }
  await revisarTransitoUnaVez();
  next();
});

// Listar ordenes (incluye si cada local ya termino de recibir su parte, para no mostrar "Recibir" cuando ya esta hecho)
router.get('/', async (req, res) => {
  try {
    const { estado } = req.query;
    let query = `SELECT o.*, p.nombre as proveedor_nombre, p.dias_pago,
                   COALESCE(bool_or(oi.cantidad_rg > 0), false) AS rg_tiene_items,
                   COALESCE(bool_or(oi.cantidad_ush > 0), false) AS ush_tiene_items,
                   COALESCE(bool_and(CASE WHEN oi.cantidad_rg > 0 THEN oi.revisado_rg ELSE true END), true) AS rg_completo,
                   COALESCE(bool_and(CASE WHEN oi.cantidad_ush > 0 THEN oi.revisado_ush ELSE true END), true) AS ush_completo
                 FROM ordenes_ingreso o
                 LEFT JOIN proveedores p ON o.proveedor_id = p.id
                 LEFT JOIN ordenes_ingreso_items oi ON oi.orden_id = o.id`;
    const params = [];
    if (estado) { params.push(estado); query += ` WHERE o.estado = $${params.length}`; }
    query += ' GROUP BY o.id, p.nombre, p.dias_pago ORDER BY o.creado_en DESC';
    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener ordenes' });
  }
});

// Obtener orden con items
// Para recomendar cuanto mandar a cada local al cargar un ingreso: stock, lo que esta en camino (y lo
// reservado por preventas) y las unidades vendidas en los ultimos 60 dias en cada local.
router.get('/reparto', async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(x => parseInt(x)).filter(x => x > 0).slice(0, 300);
    if (!ids.length) return res.json([]);
    const { VENTA_VALIDA } = require('../lib/niveles');
    const [prods, ventas] = await Promise.all([
      pool.query(`SELECT id, COALESCE(stock_rg, 0) AS s1, COALESCE(stock_ush, 0) AS s2, COALESCE(stock_transito_rg, 0) AS t1, COALESCE(stock_transito_ush, 0) AS t2,
        COALESCE(reservado_rg, 0) AS r1, COALESCE(reservado_ush, 0) AS r2 FROM productos WHERE id = ANY($1::int[])`, [ids]),
      pool.query(`SELECT vi.producto_id, v.local_id, SUM(vi.cantidad)::int AS n FROM venta_items vi JOIN ventas v ON v.id = vi.venta_id
        WHERE vi.producto_id = ANY($1::int[]) AND v.creado_en > NOW() - INTERVAL '60 days' AND ${VENTA_VALIDA} GROUP BY vi.producto_id, v.local_id`, [ids]),
    ]);
    const n = (x) => parseInt(x) || 0;
    res.json(prods.rows.map(p => {
      const v = (l) => n((ventas.rows.find(x => x.producto_id === p.id && Number(x.local_id) === l) || {}).n);
      return { producto_id: p.id, stock: { 1: n(p.s1), 2: n(p.s2) }, transito: { 1: n(p.t1), 2: n(p.t2) }, reservado: { 1: n(p.r1), 2: n(p.r2) }, ventas60: { 1: v(1), 2: v(2) } };
    }));
  } catch (e) { console.error('[ordenes] reparto:', e.message); res.status(500).json({ error: 'No se pudo calcular el reparto' }); }
});

router.get('/:id', async (req, res) => {
  try {
    const orden = await pool.query(
      `SELECT o.*, p.nombre as proveedor_nombre, cp.nombre as cuenta_nombre
       FROM ordenes_ingreso o
       LEFT JOIN proveedores p ON o.proveedor_id = p.id
       LEFT JOIN cuentas_pago cp ON o.cuenta_pago_id = cp.id
       WHERE o.id = $1`, [req.params.id]
    );
    const items = await pool.query(
      'SELECT * FROM ordenes_ingreso_items WHERE orden_id = $1 ORDER BY es_extra, id', [req.params.id]
    );
    res.json({ ...orden.rows[0], items: items.rows });
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener orden' });
  }
});

// Cambiar la fecha estimada de ingreso (vacia = sin fecha)
router.put('/:id/fecha-estimada', async (req, res) => {
  try {
    const f = fechaOk(req.body && req.body.fecha_estimada);
    if (req.body && req.body.fecha_estimada && !f) return res.status(400).json({ error: 'Fecha no válida' });
    const r = await pool.query('UPDATE ordenes_ingreso SET fecha_estimada = $1 WHERE id = $2 RETURNING id, fecha_estimada', [f, req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No se encontró la orden' });
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar la fecha' }); }
});

// Items de una orden (compatibilidad con frontend existente)
router.get('/:id/items', async (req, res) => {
  try {
    const items = await pool.query(
      'SELECT * FROM ordenes_ingreso_items WHERE orden_id = $1 ORDER BY es_extra, id', [req.params.id]
    );
    res.json(items.rows);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener items' });
  }
});

// Crear orden (carga de stock en transito, ya dividido RG/USH)
router.post('/', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { proveedor_id, fecha_factura, numero_factura, total, forma_pago, cuenta_pago_id, notas, items, fecha_estimada } = req.body;

    const provRes = await client.query('SELECT dias_pago FROM proveedores WHERE id = $1', [proveedor_id]);
    const dias = provRes.rows[0]?.dias_pago || 30;
    const fechaVenc = new Date(fecha_factura || new Date());
    fechaVenc.setDate(fechaVenc.getDate() + dias);

    const orden = await client.query(
      `INSERT INTO ordenes_ingreso (proveedor_id, fecha_factura, fecha_vencimiento, numero_factura, total, forma_pago, cuenta_pago_id, notas)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [proveedor_id, fecha_factura || new Date().toISOString().split('T')[0], fechaVenc.toISOString().split('T')[0], numero_factura, total || 0, forma_pago, cuenta_pago_id, notas]
    );

    const ordenId = orden.rows[0].id;
    if (fechaOk(fecha_estimada)) await client.query('UPDATE ordenes_ingreso SET fecha_estimada = $1 WHERE id = $2', [fechaOk(fecha_estimada), ordenId]);

    for (const item of items) {
      const cantRg = parseInt(item.cantidad_rg) || 0;
      const cantUsh = parseInt(item.cantidad_ush) || 0;
      const cantTotal = parseInt(item.cantidad_total) || (cantRg + cantUsh);
      await client.query(
        `INSERT INTO ordenes_ingreso_items
          (orden_id, producto_id, producto_nombre, cantidad_total, cantidad_rg, cantidad_ush, costo_unitario, en_transito_ush)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [ordenId, item.producto_id, item.producto_nombre, cantTotal, cantRg, cantUsh, item.costo_unitario || 0, cantUsh]
      );
      // Sumar al stock en transito del producto (por local)
      if (item.producto_id) {
        await client.query(
          `UPDATE productos SET
             stock_transito_rg = COALESCE(stock_transito_rg,0) + $1,
             stock_transito_ush = COALESCE(stock_transito_ush,0) + $2
           WHERE id = $3`,
          [cantRg, cantUsh, item.producto_id]
        );
      }
      // Si el item vino de una factura cargada (tiene el nombre tal cual aparecia ahi),
      // guardamos la vinculacion para que la proxima factura de este proveedor la reconozca sola.
      // Si la factura traia ademas el codigo interno del proveedor, se guarda con esa clave
      // (mas confiable: el proveedor repite siempre el mismo codigo aunque la descripcion
      // varie un poco de una factura a otra); si no hay codigo, se guarda por nombre.
      if (item.producto_id && item.codigo_factura) {
        await client.query(
          `INSERT INTO proveedor_producto_alias (proveedor_id, nombre_factura, codigo_factura, producto_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (proveedor_id, codigo_factura) WHERE codigo_factura IS NOT NULL
           DO UPDATE SET producto_id = EXCLUDED.producto_id, nombre_factura = EXCLUDED.nombre_factura`,
          [proveedor_id, item.nombre_factura || item.codigo_factura, item.codigo_factura, item.producto_id]
        );
      } else if (item.producto_id && item.nombre_factura) {
        await client.query(
          `INSERT INTO proveedor_producto_alias (proveedor_id, nombre_factura, producto_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (proveedor_id, nombre_factura) WHERE codigo_factura IS NULL
           DO UPDATE SET producto_id = EXCLUDED.producto_id`,
          [proveedor_id, item.nombre_factura, item.producto_id]
        );
      }
    }

    await client.query('COMMIT');
    res.json(orden.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Error al crear orden: ' + error.message });
  } finally {
    client.release();
  }
});

// Quitar un solo local (rg o ush) de todos los items de una orden, revirtiendo el stock que ese
// local haya sumado (en transito o ya recibido), sin tocar el otro local. Uso: cuando un local
// no usa este flujo y ya cargo el stock a mano en Inventario, para no duplicarlo. Solo el jefe.
router.put('/:id/quitar-local', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const { local } = req.body;
    if (!(await esJefe(req, client))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Solo el jefe puede hacer esto' });
    }
    if (local !== 'rg' && local !== 'ush') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Local invalido' });
    }

    const itemsRes = await client.query('SELECT * FROM ordenes_ingreso_items WHERE orden_id = $1', [id]);
    for (const item of itemsRes.rows) {
      const cantLocal = local === 'rg' ? (item.cantidad_rg || 0) : (item.cantidad_ush || 0);
      const otroLocalCant = local === 'rg' ? (item.cantidad_ush || 0) : (item.cantidad_rg || 0);
      if (cantLocal <= 0) continue;

      if (item.producto_id) {
        if (local === 'rg') {
          if (item.revisado_rg) {
            await client.query(
              `UPDATE productos SET stock_rg = COALESCE(stock_rg,0) - $1 WHERE id = $2`,
              [item.recibido_rg || 0, item.producto_id]
            );
          } else {
            await client.query(
              `UPDATE productos SET stock_transito_rg = GREATEST(COALESCE(stock_transito_rg,0) - $1, 0) WHERE id = $2`,
              [item.cantidad_rg, item.producto_id]
            );
          }
        } else {
          if (item.revisado_ush) {
            await client.query(
              `UPDATE productos SET stock_ush = COALESCE(stock_ush,0) - $1 WHERE id = $2`,
              [item.recibido_ush || 0, item.producto_id]
            );
          } else {
            await client.query(
              `UPDATE productos SET stock_transito_ush = GREATEST(COALESCE(stock_transito_ush,0) - $1, 0) WHERE id = $2`,
              [item.cantidad_ush, item.producto_id]
            );
          }
        }
      }

      if (otroLocalCant > 0) {
        // El item tambien tiene cantidad para el otro local: solo se limpia este lado, el item sigue.
        if (local === 'rg') {
          await client.query(
            `UPDATE ordenes_ingreso_items SET cantidad_rg = 0, recibido_rg = 0, revisado_rg = FALSE, cantidad_total = $1 WHERE id = $2`,
            [otroLocalCant, item.id]
          );
        } else {
          await client.query(
            `UPDATE ordenes_ingreso_items SET cantidad_ush = 0, recibido_ush = 0, revisado_ush = FALSE, en_transito_ush = 0, cantidad_total = $1 WHERE id = $2`,
            [otroLocalCant, item.id]
          );
        }
      } else {
        // El item era solo de este local: se elimina directamente.
        await client.query('DELETE FROM ordenes_ingreso_items WHERE id = $1', [item.id]);
      }
    }

    const restantes = await client.query(
      'SELECT COALESCE(SUM(costo_unitario * cantidad_total), 0) AS total FROM ordenes_ingreso_items WHERE orden_id = $1',
      [id]
    );
    await client.query('UPDATE ordenes_ingreso SET total = $1 WHERE id = $2', [restantes.rows[0].total, id]);

    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Error al quitar el local: ' + error.message });
  } finally {
    client.release();
  }
});

// Eliminar una orden completa: revierte todo el stock que haya sumado (ambos locales, en transito
// o ya recibido) y borra la orden. No se puede deshacer. Solo el jefe.
router.delete('/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    if (!(await esJefe(req, client))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Solo el jefe puede eliminar una orden' });
    }

    const itemsRes = await client.query('SELECT * FROM ordenes_ingreso_items WHERE orden_id = $1', [id]);
    for (const item of itemsRes.rows) {
      if (!item.producto_id) continue;
      // Si el item ya fue recibido (revisado_rg/ush = true), esa mercaderia llego de verdad y
      // esta fisicamente en el local -- borrar el registro administrativo de la orden NO debe
      // restarle stock real al producto. Solo se libera el "en transito" de lo que todavia NO
      // se habia confirmado como recibido (eso si es correcto revertirlo, porque nunca llego).
      if ((item.cantidad_rg || 0) > 0 && !item.revisado_rg) {
        await client.query(
          `UPDATE productos SET stock_transito_rg = GREATEST(COALESCE(stock_transito_rg,0) - $1, 0) WHERE id = $2`,
          [item.cantidad_rg, item.producto_id]
        );
      }
      if ((item.cantidad_ush || 0) > 0 && !item.revisado_ush) {
        await client.query(
          `UPDATE productos SET stock_transito_ush = GREATEST(COALESCE(stock_transito_ush,0) - $1, 0) WHERE id = $2`,
          [item.cantidad_ush, item.producto_id]
        );
      }
    }

    await client.query('DELETE FROM ordenes_ingreso_items WHERE orden_id = $1', [id]);
    await client.query('DELETE FROM ordenes_ingreso WHERE id = $1', [id]);

    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Error al eliminar la orden: ' + error.message });
  } finally {
    client.release();
  }
});

// Agregar item EXTRA (regalo del proveedor, no estaba en el pedido) - ya llego fisico
router.post('/:ordenId/item-extra', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { producto_id, producto_nombre, cantidad, local, costo_unitario } = req.body;
    const cant = parseInt(cantidad) || 0;
    if (cant <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Cantidad invalida' });
    }
    if (cant > 100000) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Cantidad invalida' }); }
    const esRg = local === 'rg';
    const yo = await quien(req, client);
    const r0 = await client.query(
      `INSERT INTO ordenes_ingreso_items
        (orden_id, producto_id, producto_nombre, cantidad_total, cantidad_rg, cantidad_ush,
         costo_unitario, recibido_rg, recibido_ush, es_extra, revisado_rg, revisado_ush)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE,$10,$11) RETURNING id`,
      [
        req.params.ordenId, producto_id || null, producto_nombre, cant,
        esRg ? cant : 0, esRg ? 0 : cant, costo_unitario || 0,
        esRg ? cant : 0, esRg ? 0 : cant,
        esRg, !esRg
      ]
    );
    await client.query(`UPDATE ordenes_ingreso_items SET ${esRg ? 'recibido_por_rg' : 'recibido_por_ush'} = $1, ${esRg ? 'fecha_recepcion_rg' : 'fecha_recepcion_ush'} = NOW() WHERE id = $2`, [yo.nombre, r0.rows[0].id]);
    if (producto_id) {
      if (esRg) {
        await client.query('UPDATE productos SET stock_rg = COALESCE(stock_rg,0) + $1 WHERE id = $2', [cant, producto_id]);
      } else {
        await client.query('UPDATE productos SET stock_ush = COALESCE(stock_ush,0) + $1 WHERE id = $2', [cant, producto_id]);
      }
    }
    // Si el extra trae costo (no es un regalo), también actualiza el costo del producto
    if (producto_id && parseFloat(costo_unitario) > 0) await client.query('UPDATE productos SET costo = $1 WHERE id = $2', [parseFloat(costo_unitario), producto_id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Error al agregar item extra: ' + error.message });
  } finally {
    client.release();
  }
});

// Confirmar recepcion de item por local, con cantidad real contada y nota de inconsistencia
router.put('/:ordenId/items/:itemId/recibir', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { local, cantidad, nota } = req.body;
    const cant = parseInt(cantidad);
    if (!Number.isInteger(cant) || cant < 0 || cant > 100000) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Cantidad invalida' });
    }
    if (local !== 'rg' && local !== 'ush') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Local invalido' }); }
    // Quien recibe sale de la sesion (no de lo que manda la pantalla)
    const usuario_nombre = (await quien(req, client)).nombre;
    // FOR UPDATE: si llegan dos "Recibir" juntos (doble clic, reintento), el segundo espera al primero
    // y ve lo que ya se cargo, asi nunca se suma dos veces
    const itemRes = await client.query('SELECT * FROM ordenes_ingreso_items WHERE id = $1 AND orden_id = $2 FOR UPDATE', [req.params.itemId, req.params.ordenId]);
    const item = itemRes.rows[0];
    if (!item) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Item no encontrado' });
    }

    if (local === 'rg') {
      // Idempotente: solo se suma al stock real la DIFERENCIA contra lo que ya estaba
      // cargado antes -- asi, si "Recibir" se toca dos veces con el mismo numero (doble
      // clic, reintento de red, etc), no se duplica el stock. Si se corrige de 2 a 3,
      // solo se suma 1, no los 3 de nuevo.
      const diffRg = cant - (item.recibido_rg || 0);
      await client.query(
        'UPDATE ordenes_ingreso_items SET recibido_rg = $1, revisado_rg = TRUE, nota_inconsistencia = COALESCE($2, nota_inconsistencia), recibido_por_rg = $3, fecha_recepcion_rg = NOW() WHERE id = $4',
        [cant, nota || null, usuario_nombre || null, req.params.itemId]
      );
      if (item.producto_id && diffRg !== 0) {
        // Sin piso en 0: si se corrige para abajo, se resta exactamente lo que se habia sumado de mas
        await client.query('UPDATE productos SET stock_rg = COALESCE(stock_rg,0) + $1 WHERE id = $2', [diffRg, item.producto_id]);
      }
    } else {
      const diffUsh = cant - (item.recibido_ush || 0);
      await client.query(
        'UPDATE ordenes_ingreso_items SET recibido_ush = $1, revisado_ush = TRUE, nota_inconsistencia = COALESCE($2, nota_inconsistencia), recibido_por_ush = $3, fecha_recepcion_ush = NOW() WHERE id = $4',
        [cant, nota || null, usuario_nombre || null, req.params.itemId]
      );
      if (item.producto_id && diffUsh !== 0) {
        await client.query('UPDATE productos SET stock_ush = COALESCE(stock_ush,0) + $1 WHERE id = $2', [diffUsh, item.producto_id]);
      }
    }

    // Lo que sigue "en camino" sale de las órdenes: al confirmar un renglón deja de estar en camino todo lo que se
    // esperaba de él en este local, aunque haya llegado menos (antes la diferencia quedaba en camino para siempre)
    if (item.producto_id) await recalcularTransito(client, [item.producto_id]);

    // Al recibir, el costo de la factura pasa a ser el costo del producto (el de la última compra)
    if (item.producto_id && cant > 0 && parseFloat(item.costo_unitario) > 0) {
      await client.query('UPDATE productos SET costo = $1 WHERE id = $2', [item.costo_unitario, item.producto_id]);
    }

    const itemsRes = await client.query('SELECT * FROM ordenes_ingreso_items WHERE orden_id = $1', [req.params.ordenId]);
    const completa = itemsRes.rows.every(i => {
      // Un item con cantidad 0 en los dos locales es un dato raro (no deberia pasar) --
      // por seguridad, no lo damos por "hecho" solo, exigimos que se haya revisado al menos
      // uno de los dos lados para que cuente como resuelto.
      if ((i.cantidad_rg || 0) === 0 && (i.cantidad_ush || 0) === 0) return i.revisado_rg || i.revisado_ush;
      return (i.cantidad_rg > 0 ? i.revisado_rg : true) && (i.cantidad_ush > 0 ? i.revisado_ush : true);
    });
    if (completa) {
      await client.query("UPDATE ordenes_ingreso SET estado = 'recibida' WHERE id = $1", [req.params.ordenId]);
    }

    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Error al confirmar recepcion: ' + error.message });
  } finally {
    client.release();
  }
});

// ── Cambiar el reparto entre locales al recibir ─────────────────────────────────────────────
// La vendedora que recibe puede quedarse con mas unidades de las que le tocaban (se le restan al
// otro local, de lo que todavia no recibio) o dejarle unidades al otro local. Solo se mueve lo que
// el otro local todavia no recibio. Queda registrado quien lo hizo, cuando y cuanto.
async function nombreDeLocal(db, n) {
  try { const r = (await db.query('SELECT nombre FROM locales WHERE id = $1', [n])).rows[0]; if (r && r.nombre) return r.nombre; } catch (e) {}
  return 'Local ' + n;
}
router.put('/:ordenId/items/:itemId/repartir', async (req, res) => {
  const client = await pool.connect();
  const fallar = async (st, msg) => { await client.query('ROLLBACK'); return res.status(st).json({ error: msg }); };
  try {
    await client.query('BEGIN');
    const local = req.body.local, unidades = parseInt(req.body.unidades);
    if (local !== 'rg' && local !== 'ush') return fallar(400, 'Local invalido');
    if (!Number.isInteger(unidades) || unidades === 0 || Math.abs(unidades) > 100000) return fallar(400, 'Cantidad invalida');
    await client.query(`CREATE TABLE IF NOT EXISTS ordenes_ingreso_repartos (id SERIAL PRIMARY KEY, orden_id INTEGER, item_id INTEGER, producto_id INTEGER,
      desde_local SMALLINT, hacia_local SMALLINT, unidades INTEGER, usuario_id INTEGER, usuario_nombre TEXT, creado_en TIMESTAMP DEFAULT NOW())`);
    const item = (await client.query('SELECT * FROM ordenes_ingreso_items WHERE id = $1 AND orden_id = $2 FOR UPDATE', [req.params.itemId, req.params.ordenId])).rows[0];
    if (!item) return fallar(404, 'Item no encontrado');
    if (!item.producto_id) return fallar(400, 'Este renglón no está vinculado a un producto');
    const yo = await quien(req, client);
    const otro = local === 'rg' ? 'ush' : 'rg';
    const C = (l) => 'cantidad_' + l, R = (l) => 'revisado_' + l;
    const nLoc = local === 'rg' ? 1 : 2, nOtro = local === 'rg' ? 2 : 1;
    const [nomLoc, nomOtro] = [await nombreDeLocal(client, nLoc), await nombreDeLocal(client, nOtro)];

    // Renglones del mismo producto que el otro local todavia no recibio: este mismo renglon y
    // los de la orden "hermana" (al cargar una factura se arma una orden por local)
    const o = (await client.query('SELECT id, proveedor_id, numero_factura FROM ordenes_ingreso WHERE id = $1', [item.orden_id])).rows[0];
    const hermanas = String((o && o.numero_factura) || '').trim()
      ? (await client.query(`SELECT id FROM ordenes_ingreso WHERE proveedor_id IS NOT DISTINCT FROM $1 AND TRIM(numero_factura) = TRIM($2) AND COALESCE(estado, '') <> 'anulada'`, [o.proveedor_id, o.numero_factura])).rows.map(x => x.id)
      : [item.orden_id];
    const delOtro = (await client.query(`SELECT * FROM ordenes_ingreso_items WHERE orden_id = ANY($1) AND producto_id = $2 AND NOT COALESCE(${R(otro)}, FALSE)
      AND (id = $3 OR COALESCE(${C(otro)}, 0) > 0) ORDER BY (id = $3) DESC, id FOR UPDATE`, [hermanas, item.producto_id, item.id])).rows;

    const cambiarItem = async (it, campos) => {
      const n = { ...it, ...campos };
      n.cantidad_total = (parseInt(n.cantidad_rg) || 0) + (parseInt(n.cantidad_ush) || 0);
      if (n.cantidad_total <= 0 && !(it.recibido_rg > 0 || it.recibido_ush > 0) && it.id !== item.id) {
        await client.query('DELETE FROM ordenes_ingreso_items WHERE id = $1', [it.id]);
      } else {
        await client.query('UPDATE ordenes_ingreso_items SET cantidad_rg = $1, cantidad_ush = $2, cantidad_total = $3, en_transito_ush = $2 WHERE id = $4',
          [n.cantidad_rg || 0, n.cantidad_ush || 0, n.cantidad_total, it.id]);
      }
      Object.assign(it, n);
    };

    if (unidades > 0) {
      // Me quedo con mas: salen de lo que el otro local todavia no recibio
      const disponible = delOtro.reduce((t, it) => t + (parseInt(it[C(otro)]) || 0), 0);
      if (unidades > disponible) return fallar(400, disponible > 0
        ? `${nomOtro} tiene ${disponible} u. pendientes de este producto: no se pueden pasar ${unidades}`
        : `${nomOtro} no tiene unidades pendientes de este producto para pasarte`);
      let falta = unidades;
      for (const it of delOtro) {
        if (!falta) break;
        const saco = Math.min(falta, parseInt(it[C(otro)]) || 0);
        if (!saco) continue;
        falta -= saco;
        if (it.id === item.id) await cambiarItem(item, { [C(otro)]: (item[C(otro)] || 0) - saco, [C(local)]: (item[C(local)] || 0) + saco });
        else { await cambiarItem(it, { [C(otro)]: (it[C(otro)] || 0) - saco }); await cambiarItem(item, { [C(local)]: (item[C(local)] || 0) + saco }); }
      }
    } else {
      // Le dejo unidades al otro local: salen de lo que me tocaba (todavia sin recibir)
      const doy = -unidades;
      if (item[R(local)]) return fallar(400, 'Este producto ya lo recibiste: para pasarle unidades a ' + nomOtro + ' usá un traspaso');
      if (doy > (parseInt(item[C(local)]) || 0)) return fallar(400, `Te tocaban ${item[C(local)] || 0} u.: no podés pasar ${doy}`);
      // Van al renglon del otro local que todavia no recibio (en esta orden o en la hermana); si no hay, a este mismo renglon
      const destino = delOtro.find(it => it.id !== item.id && (parseInt(it[C(otro)]) || 0) > 0) || item;
      if (destino.id === item.id && item[R(otro)]) return fallar(400, nomOtro + ' ya recibió este producto: usá un traspaso');
      if (destino.id === item.id) await cambiarItem(item, { [C(local)]: item[C(local)] - doy, [C(otro)]: (item[C(otro)] || 0) + doy });
      else { await cambiarItem(item, { [C(local)]: item[C(local)] - doy }); await cambiarItem(destino, { [C(otro)]: (destino[C(otro)] || 0) + doy }); }
    }

    // Las preventas de clientas del otro local se cubren con lo que le llega: no se le puede sacar eso
    await recalcularTransito(client, [item.producto_id]);
    const pr = (await client.query('SELECT COALESCE(stock_transito_rg,0) AS t1, COALESCE(stock_transito_ush,0) AS t2, COALESCE(reservado_rg,0) AS r1, COALESCE(reservado_ush,0) AS r2 FROM productos WHERE id = $1', [item.producto_id])).rows[0];
    if (pr && (pr.t1 < pr.r1 || pr.t2 < pr.r2)) return fallar(400, 'No se puede: hay preventas de clientas que se cubren con estas unidades');

    const desde = unidades > 0 ? nOtro : nLoc, hacia = unidades > 0 ? nLoc : nOtro, cuantas = Math.abs(unidades);
    await client.query(`INSERT INTO ordenes_ingreso_repartos (orden_id, item_id, producto_id, desde_local, hacia_local, unidades, usuario_id, usuario_nombre)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [item.orden_id, item.id, item.producto_id, desde, hacia, cuantas, yo.id, yo.nombre]);
    const nombres = { [nLoc]: nomLoc, [nOtro]: nomOtro };
    const texto = `⇄ ${cuantas} u. pasaron de ${nombres[desde]} a ${nombres[hacia]}${yo.nombre ? ' (' + yo.nombre + ')' : ''}`;
    await client.query(`UPDATE ordenes_ingreso_items SET nota_inconsistencia = CASE WHEN COALESCE(nota_inconsistencia, '') = '' THEN $1 ELSE nota_inconsistencia || ' · ' || $1 END WHERE id = $2`, [texto, item.id]);
    await client.query(`UPDATE ordenes_ingreso o SET total = COALESCE((SELECT SUM(costo_unitario * cantidad_total) FROM ordenes_ingreso_items i WHERE i.orden_id = o.id), 0) WHERE o.id = ANY($1)`, [hermanas]);
    await client.query('COMMIT');
    const items = (await pool.query('SELECT * FROM ordenes_ingreso_items WHERE orden_id = $1 ORDER BY es_extra, id', [req.params.ordenId])).rows;
    res.json({ ok: true, mensaje: texto, items });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[repartir]', error);
    res.status(500).json({ error: 'No se pudo cambiar el reparto: ' + error.message });
  } finally {
    client.release();
  }
});

// Cuanto le queda pendiente al otro local de cada producto de la orden (para ofrecer el cambio de reparto)
router.get('/:id/pendiente-otro-local', async (req, res) => {
  try {
    const local = req.query.local === 'ush' ? 'ush' : 'rg', otro = local === 'rg' ? 'ush' : 'rg';
    const o = (await pool.query('SELECT id, proveedor_id, numero_factura FROM ordenes_ingreso WHERE id = $1', [req.params.id])).rows[0];
    if (!o) return res.status(404).json({ error: 'Orden no encontrada' });
    const hermanas = String(o.numero_factura || '').trim()
      ? (await pool.query(`SELECT id FROM ordenes_ingreso WHERE proveedor_id IS NOT DISTINCT FROM $1 AND TRIM(numero_factura) = TRIM($2) AND COALESCE(estado, '') <> 'anulada'`, [o.proveedor_id, o.numero_factura])).rows.map(x => x.id)
      : [o.id];
    const r = await pool.query(`SELECT producto_id, SUM(COALESCE(cantidad_${otro}, 0))::int AS pendiente FROM ordenes_ingreso_items
      WHERE orden_id = ANY($1) AND producto_id IS NOT NULL AND NOT COALESCE(revisado_${otro}, FALSE) GROUP BY producto_id`, [hermanas]);
    res.json(Object.fromEntries(r.rows.map(x => [x.producto_id, x.pendiente])));
  } catch (e) { res.status(500).json({ error: 'No se pudo calcular' }); }
});

// Historial de stock recibido (items ya revisados, con fecha y quien)
router.get('/reporte/recibido', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT oi.*, o.numero_factura, p.nombre AS proveedor_nombre
       FROM ordenes_ingreso_items oi
       JOIN ordenes_ingreso o ON oi.orden_id = o.id
       LEFT JOIN proveedores p ON o.proveedor_id = p.id
       WHERE oi.revisado_rg = TRUE OR oi.revisado_ush = TRUE
       ORDER BY GREATEST(COALESCE(oi.fecha_recepcion_rg, '1970-01-01'), COALESCE(oi.fecha_recepcion_ush, '1970-01-01')) DESC`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener stock recibido: ' + error.message });
  }
});

// Reporte de inconsistencias (para el jefe)
router.get('/reporte/inconsistencias', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT oi.*, o.numero_factura, o.fecha_factura, p.nombre AS proveedor_nombre
       FROM ordenes_ingreso_items oi
       JOIN ordenes_ingreso o ON oi.orden_id = o.id
       LEFT JOIN proveedores p ON o.proveedor_id = p.id
       WHERE (oi.revisado_rg = TRUE AND oi.recibido_rg <> oi.cantidad_rg)
          OR (oi.revisado_ush = TRUE AND oi.recibido_ush <> oi.cantidad_ush)
          OR oi.es_extra = TRUE
          OR (oi.nota_inconsistencia IS NOT NULL AND oi.nota_inconsistencia <> '')
       ORDER BY o.creado_en DESC`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener inconsistencias: ' + error.message });
  }
});

// Ventas donde se vendio sin stock suficiente (quedaria en negativo) y el vendedor justifico
router.get('/reporte/inconsistencias-stock', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM inconsistencias_stock ORDER BY creado_en DESC`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener inconsistencias de stock: ' + error.message });
  }
});

// Marcar orden como pagada
// ── Corregir órdenes ya creadas con la factura ─────────────────────────────────────────────
// Al cargar una factura se crea una orden por local: las dos tienen el mismo proveedor y número
// de factura ("hermanas"). Se corrigen juntas: costos de la factura y renglones que faltaron.
async function ordenesHermanas(db, ordenId) {
  const o = (await db.query('SELECT id, proveedor_id, numero_factura FROM ordenes_ingreso WHERE id = $1', [ordenId])).rows[0];
  if (!o) return null;
  if (!String(o.numero_factura || '').trim()) return { orden: o, ids: [o.id] };
  const r = await db.query('SELECT id FROM ordenes_ingreso WHERE proveedor_id IS NOT DISTINCT FROM $1 AND TRIM(numero_factura) = TRIM($2) ORDER BY id', [o.proveedor_id, o.numero_factura]);
  return { orden: o, ids: r.rows.map(x => x.id) };
}
const totalItems = (items) => Math.round(items.reduce((t, it) => t + (parseFloat(it.costo_unitario) || 0) * (parseInt(it.cantidad_total) || 0), 0) * 100) / 100;

// Paso 1: lee la factura y compara (no cambia nada)
router.post('/:id/factura-revisar', subirFactura.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Falta el archivo de la factura' });
    const h = await ordenesHermanas(pool, req.params.id);
    if (!h) return res.status(404).json({ error: 'Orden no encontrada' });
    const fac = await analizarFactura(req.file, h.orden.proveedor_id);
    const items = (await pool.query(`SELECT i.*, COALESCE(p.costo, 0) AS costo_producto FROM ordenes_ingreso_items i
      LEFT JOIN productos p ON p.id = i.producto_id WHERE i.orden_id = ANY($1) ORDER BY i.orden_id, i.id`, [h.ids])).rows;
    const porProd = new Map();
    items.forEach(it => { if (it.producto_id) { if (!porProd.has(it.producto_id)) porProd.set(it.producto_id, []); porProd.get(it.producto_id).push(it); } });
    const usados = new Set(), cambios = [], faltantes = [];
    for (const l of fac.items) {
      let deEse = l.producto_id_sugerido ? (porProd.get(l.producto_id_sugerido) || []).filter(it => !usados.has(it.id)) : [];
      // Sin vinculo por codigo: si uno de los parecidos por nombre esta en la orden, se usa pero marcado para revisar
      let porNombre = l.metodo === 'parecido';
      if (!deEse.length && !l.producto_id_sugerido) {
        const s = (l.sugerencias || []).find(x => (porProd.get(x.id) || []).some(it => !usados.has(it.id)));
        if (s) { deEse = porProd.get(s.id).filter(it => !usados.has(it.id)); porNombre = true; }
      }
      if (!deEse.length) {
        faltantes.push({ nombre_crudo: l.nombre_crudo, codigo_interno: l.codigo_interno, codigo_barras: l.codigo_barras, cantidad: l.cantidad, costo_unitario: l.costo_unitario,
          producto_id: l.producto_id_sugerido, producto_nombre: l.producto_nombre_sugerido, dudoso: l.dudoso, metodo: l.metodo, sugerencias: l.sugerencias || [] });
        continue;
      }
      const cantOrden = deEse.reduce((t, it) => t + (parseInt(it.cantidad_total) || 0), 0);
      deEse.forEach(it => {
        usados.add(it.id);
        cambios.push({ item_id: it.id, orden_id: it.orden_id, producto_id: it.producto_id, producto_nombre: it.producto_nombre, nombre_factura: l.nombre_crudo,
          cantidad: parseInt(it.cantidad_total) || 0, cantidad_factura: l.cantidad, cantidad_distinta: cantOrden !== l.cantidad,
          costo_actual: parseFloat(it.costo_unitario) || 0, costo_nuevo: l.costo_unitario, recibido: (it.recibido_rg || 0) + (it.recibido_ush || 0) > 0, dudoso: l.dudoso, por_nombre: porNombre });
      });
    }
    const sobrantes = items.filter(it => !usados.has(it.id)).map(it => ({ item_id: it.id, orden_id: it.orden_id, producto_nombre: it.producto_nombre, cantidad: parseInt(it.cantidad_total) || 0, costo: parseFloat(it.costo_unitario) || 0 }));
    const nuevoDe = new Map(cambios.map(c => [c.item_id, c.costo_nuevo]));
    const ordenes = (await pool.query(`SELECT o.id, o.estado, COALESCE(bool_or(i.cantidad_rg > 0), false) AS rg, COALESCE(bool_or(i.cantidad_ush > 0), false) AS ush
      FROM ordenes_ingreso o LEFT JOIN ordenes_ingreso_items i ON i.orden_id = o.id WHERE o.id = ANY($1) GROUP BY o.id ORDER BY o.id`, [h.ids])).rows;
    res.json({
      numero_factura: h.orden.numero_factura, ordenes, cambios, faltantes, sobrantes, total_factura: fac.total_factura, aviso: fac.aviso || null,
      total_actual: totalItems(items),
      total_nuevo: totalItems(items.map(it => nuevoDe.has(it.id) ? { ...it, costo_unitario: nuevoDe.get(it.id) } : it)),
      total_faltantes: Math.round(faltantes.reduce((t, f) => t + f.costo_unitario * f.cantidad, 0) * 100) / 100,
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('[factura-revisar]', error);
    res.status(500).json({ error: 'No se pudo leer la factura: ' + error.message });
  }
});

// Paso 2: aplica lo elegido. cambios: [{ item_id, costo }]; agregar: [{ orden_id, producto_id, cantidad_rg, cantidad_ush, costo, nombre_factura, codigo_factura }]
// El stock no se toca (salvo lo que se agrega, que queda "en camino"). Si un producto ya se recibió, su costo pasa al producto.
router.put('/:id/factura-aplicar', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const h = await ordenesHermanas(client, req.params.id);
    if (!h) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Orden no encontrada' }); }
    const cambios = Array.isArray(req.body.cambios) ? req.body.cambios : [], agregar = Array.isArray(req.body.agregar) ? req.body.agregar : [];
    let costos = 0, agregados = 0;
    for (const c of cambios) {
      const costo = Math.round((parseFloat(c.costo) || 0) * 100) / 100;
      if (!(costo > 0)) continue;
      const r = (await client.query('UPDATE ordenes_ingreso_items SET costo_unitario = $1 WHERE id = $2 AND orden_id = ANY($3) RETURNING producto_id, recibido_rg, recibido_ush', [costo, parseInt(c.item_id), h.ids])).rows[0];
      if (!r) continue;
      costos++;
      if (r.producto_id && (r.recibido_rg || 0) + (r.recibido_ush || 0) > 0) await client.query('UPDATE productos SET costo = $1 WHERE id = $2', [costo, r.producto_id]);
    }
    for (const a of agregar) {
      const ordenId = parseInt(a.orden_id), prodId = parseInt(a.producto_id), rg = Math.max(0, parseInt(a.cantidad_rg) || 0), ush = Math.max(0, parseInt(a.cantidad_ush) || 0);
      if (!h.ids.includes(ordenId) || !prodId || rg + ush <= 0) continue;
      const prod = (await client.query('SELECT id, nombre FROM productos WHERE id = $1', [prodId])).rows[0];
      if (!prod) continue;
      await client.query(`INSERT INTO ordenes_ingreso_items (orden_id, producto_id, producto_nombre, cantidad_total, cantidad_rg, cantidad_ush, costo_unitario, en_transito_ush)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [ordenId, prod.id, prod.nombre, rg + ush, rg, ush, Math.round((parseFloat(a.costo) || 0) * 100) / 100, ush]);
      await client.query('UPDATE productos SET stock_transito_rg = COALESCE(stock_transito_rg,0) + $1, stock_transito_ush = COALESCE(stock_transito_ush,0) + $2 WHERE id = $3', [rg, ush, prod.id]);
      // La orden vuelve a quedar "por recibir" para que el local cuente lo agregado
      await client.query("UPDATE ordenes_ingreso SET estado = 'pendiente' WHERE id = $1 AND estado = 'recibida'", [ordenId]);
      if (h.orden.proveedor_id && a.codigo_factura) {
        await client.query(`INSERT INTO proveedor_producto_alias (proveedor_id, nombre_factura, codigo_factura, producto_id) VALUES ($1, $2, $3, $4)
          ON CONFLICT (proveedor_id, codigo_factura) WHERE codigo_factura IS NOT NULL DO UPDATE SET producto_id = EXCLUDED.producto_id, nombre_factura = EXCLUDED.nombre_factura`,
          [h.orden.proveedor_id, a.nombre_factura || a.codigo_factura, String(a.codigo_factura), prod.id]);
      }
      agregados++;
    }
    await client.query(`UPDATE ordenes_ingreso o SET total = COALESCE((SELECT SUM(costo_unitario * cantidad_total) FROM ordenes_ingreso_items i WHERE i.orden_id = o.id), 0) WHERE o.id = ANY($1)`, [h.ids]);
    const tot = (await client.query('SELECT id, total FROM ordenes_ingreso WHERE id = ANY($1) ORDER BY id', [h.ids])).rows;
    await client.query('COMMIT');
    res.json({ ok: true, costos, agregados, ordenes: tot, total: Math.round(tot.reduce((t, o) => t + (parseFloat(o.total) || 0), 0) * 100) / 100 });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[factura-aplicar]', error);
    res.status(500).json({ error: 'No se pudo corregir la orden: ' + error.message });
  } finally {
    client.release();
  }
});

router.put('/:id/pagar', async (req, res) => {
  try {
    const { cuenta_pago_id, fecha_pago, forma_pago } = req.body;
    const result = await pool.query(
      `UPDATE ordenes_ingreso SET estado='pagada', cuenta_pago_id=$1, fecha_pago=$2, forma_pago=$3 WHERE id=$4 RETURNING *`,
      [cuenta_pago_id, fecha_pago || new Date().toISOString().split('T')[0], forma_pago, req.params.id]
    );
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error al marcar como pagada' });
  }
});

// Cuentas a pagar proximas a vencer
router.get('/alertas/vencimientos', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT o.*, p.nombre as proveedor_nombre
       FROM ordenes_ingreso o
       LEFT JOIN proveedores p ON o.proveedor_id = p.id
       WHERE o.estado IN ('pendiente','recibida')
       AND o.fecha_vencimiento <= NOW() + INTERVAL '7 days'
       ORDER BY o.fecha_vencimiento`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener vencimientos' });
  }
});

module.exports = router;