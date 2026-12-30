// Quien hace el pedido, segun la sesion (el token que firmo el servidor al iniciar sesion).
// Nunca se usa lo que manda el navegador en el cuerpo del pedido (usuario_id, usuario_rol,
// "puede_anular"...): eso se puede cambiar a mano y cualquiera podria hacerse pasar por el jefe.
const pool = require('../config/database');

const ROLES_TODO = new Set(['jefe']);

async function quien(req, db = pool) {
  if (req._quien) return req._quien;
  const u = req.usuario || {};
  let nombre = u.nombre || null, local_id = u.local_id || null, rol = u.rol || null, rol_id = null;
  if (u.id) {
    try {
      const r = (await db.query('SELECT nombre, rol, rol_id, local_id FROM usuarios WHERE id = $1', [u.id])).rows[0];
      if (r) { nombre = r.nombre; rol = r.rol || rol; rol_id = r.rol_id; local_id = r.local_id || local_id; }
    } catch (e) { /* sin tabla de usuarios: se usa lo del token */ }
  }
  // El duenio es rol 'jefe' o rol_id 1 (igual que en la pantalla)
  if (Number(rol_id) === 1 && !u.solo_lectura) rol = 'jefe';
  req._quien = { id: u.id || null, nombre, rol, local_id, solo_lectura: !!u.solo_lectura };
  return req._quien;
}

// ¿Tiene este permiso? El jefe puede todo; el resto, lo que el jefe le dio en Usuarios.
async function puede(req, permiso, db = pool) {
  const q = await quien(req, db);
  if (q.solo_lectura) return false;
  if (ROLES_TODO.has(q.rol)) return true;
  if (!q.id) return false;
  try {
    const r = await db.query('SELECT 1 FROM permisos_usuario WHERE usuario_id = $1 AND permiso = $2', [q.id, permiso]);
    return r.rows.length > 0;
  } catch (e) { return false; }
}

const esJefe = async (req, db = pool) => ROLES_TODO.has((await quien(req, db)).rol);

module.exports = { quien, puede, esJefe };
