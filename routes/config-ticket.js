const express = require('express');
const router = express.Router();
const pool = require('../config/database');

// Diseño de temporada (ej. navidad): tema, si se activa solo en sus fechas y su mensaje
let temaListo = false;
async function asegurarTema() {
  if (temaListo) return;
  await pool.query('ALTER TABLE config_ticket ADD COLUMN IF NOT EXISTS tema TEXT');
  await pool.query('ALTER TABLE config_ticket ADD COLUMN IF NOT EXISTS tema_auto BOOLEAN NOT NULL DEFAULT TRUE');
  await pool.query('ALTER TABLE config_ticket ADD COLUMN IF NOT EXISTS mensaje_tema TEXT');
  temaListo = true;
}
// Leer la config del ticket (siempre la fila id=1)
router.get('/', async (req, res) => {
  try {
    await asegurarTema().catch(() => {});
    const r = await pool.query('SELECT * FROM config_ticket WHERE id = 1');
    if (!r.rows.length) {
      return res.json({ mostrar_cliente: true, mostrar_numero: true, mostrar_fecha: true, mensaje_pie: 'Gracias por tu compra!', texto_extra: '', logo_ticket_url: null });
    }
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Guardar la config del ticket
router.put('/', async (req, res) => {
  try {
    const { mostrar_cliente, mostrar_numero, mostrar_fecha, mensaje_pie, texto_extra, logo_ticket_url, tema, tema_auto, mensaje_tema } = req.body;
    await asegurarTema();
    const r = await pool.query(
      `UPDATE config_ticket SET
        mostrar_cliente = $1, mostrar_numero = $2, mostrar_fecha = $3,
        mensaje_pie = $4, texto_extra = $5, logo_ticket_url = $6, tema = $7, tema_auto = $8, mensaje_tema = $9
       WHERE id = 1 RETURNING *`,
      [mostrar_cliente === true, mostrar_numero === true, mostrar_fecha === true, mensaje_pie || '', texto_extra || '', logo_ticket_url || null,
        tema === 'navidad' ? 'navidad' : null, tema_auto !== false, String(mensaje_tema || '').slice(0, 200) || null]
    );
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;